from __future__ import annotations

import re
from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import DEFAULT_TENANT_ID
from ..providers.tencent_quote import normalize_secid
from . import importer as imp, ledger as lg, sync as sy


def is_exchange_etf_code(code: str) -> bool:
    """6 位场内 ETF 代码：沪 50/51/52/56/58，深 15（159 等）。与场外联接基金区分。"""
    c = (code or "").strip()
    if not re.match(r"^\d{6}$", c):
        return False
    return c.startswith(("50", "51", "52", "56", "58", "15"))


def is_repo_code(code: str) -> bool:
    c = (code or "").strip()
    return bool(re.match(r"^\d{6}$", c)) and (c.startswith("204") or c.startswith("131"))


def candidate_from_search_item(item, q_clean: str) -> dict | None:
    """从候选列表挑选最佳匹配（精确代码相等优先于模糊同名第一只）。"""
    items = list(item) if isinstance(item, list) else ([item] if item else [])
    if is_exchange_etf_code(q_clean) or is_repo_code(q_clean) or q_clean.lower().startswith(("sh", "sz", "bj")):
        norm = normalize_secid(q_clean).upper()
        for it in items:
            if it.get("candidate_type") == "market" and (it.get("secid", "").upper() in (norm, q_clean.upper())):
                return it
    for it in items:
        fc = it.get("fund_code", "").upper()
        sc = it.get("share_code", "").upper()
        sec = it.get("secid", "").upper()
        qc = q_clean.upper()
        if fc == qc or sc == qc or sec == qc:
            return it
    return items[0] if items else None


def items_global_sort_preference(items):
    return items or []


def em_search_safe(kw: str, limit: int):
    from ..providers import eastmoney_fund as em
    return em.search_funds(kw, min(limit, 12))


def boc_search_safe(kw: str, limit: int):
    from ..providers import bocwm_wealth as boc
    try:
        return boc.search_catalog(kw, min(limit, 10))
    except Exception:
        return []


def _icbc_search_safe(kw: str, limit: int):
    from ..providers import icbc_wealth as icbc
    try:
        return icbc.search_products(kw, limit=min(limit, 8), only_icbc_manager=False)
    except Exception:
        return []


def _cmb_search_safe(kw: str, limit: int):
    from ..providers import cmb_wealth as cmb
    try:
        return cmb.search_products(kw, limit=min(limit, 10))
    except Exception:
        return []


def unified_search(db: Session, q: str, limit: int = 14, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    kw = (q or "").strip()
    if not kw:
        return {"items": [], "hint": "输入产品名称、基金代码、工行/招行/建行份额代码即可（各源并发检索）"}

    parsed = None
    if len(kw) > 30 or "http" in kw:
        parsed = imp.parse_paste_text(kw)
        if parsed.get("fund_codes"):
            kw = parsed["fund_codes"][0]
        elif parsed.get("share_code_candidates"):
            kw = parsed["share_code_candidates"][0]

    # 代码跨行折行粘贴（如 "WFDY1D1A\n01"）自动去空白合并识别
    if any(ch.isspace() for ch in kw) and re.fullmatch(r"[A-Za-z0-9\s]+", kw) and len(re.sub(r"\s+", "", kw)) >= 5:
        kw = re.sub(r"\s+", "", kw)

    skip_fund = is_exchange_etf_code(kw) or is_repo_code(kw)
    is_pure_6digit = bool(re.fullmatch(r"\d{6}", kw))
    # 纯 6 位数字极大概率是基金/ETF/招行份额，不触发慢速工行远程双池检索（工行代码含字母）
    need_icbc = bool(re.search(r"[A-Za-z\u4e00-\u9fff]", kw))

    results_by_source: dict[str, object] = {}
    errors: list[str] = []

    # 多源并发只做网络请求（绝不跨线程共享 SQLAlchemy Session）
    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="np-search") as ex:
        futs = {}
        if not skip_fund and not kw.upper().startswith(("SH", "SZ", "HK")) and len(kw) <= 24:
            futs["fund"] = ex.submit(em_search_safe, kw, limit)
        futs["boc"] = ex.submit(boc_search_safe, kw, limit)
        futs["cmb"] = ex.submit(_cmb_search_safe, kw, limit)
        if need_icbc:
            futs["icbc"] = ex.submit(_icbc_search_safe, kw, limit)
        # CCB 本地缓存目录（毫秒级，无需联网）
        try:
            from . import ccb_catalog as cc
            results_by_source["ccb_local"] = cc.search_local_catalog(kw, limit=min(limit, 12))
        except Exception:
            results_by_source["ccb_local"] = []

        for name, fut in futs.items():
            try:
                results_by_source[name] = fut.result(timeout=14.0 if name == "icbc" else 9.0)
            except Exception as exc:
                errors.append(f"{name} 检索超时或暂不可用：{str(exc)[:60]}")
                results_by_source[name] = []

    items: list[dict] = []
    seen_keys: set[str] = set()

    # 1. 场内 ETF/逆回购优先首位
    if re.match(r"^(sh|sz|bj)?\d{6}$", kw.lower()) and (is_exchange_etf_code(kw) or is_repo_code(kw) or kw.lower().startswith(("sh", "sz", "bj"))):
        try:
            sec = normalize_secid(kw)
            key = f"tencent:{sec}"
            label = "国债逆回购" if is_repo_code(kw) else "场内证券/ETF"
            items.append({
                "candidate_type": "market", "provider": "tencent", "title": f"{label} {sec.upper()}",
                "subtitle": f"代码 {sec} · 从腾讯公开行情拉取最新名称、价格与历史走势",
                "code_label": sec, "secid": sec, "source_tag": "腾讯公开行情", "action_label": "添加并拉取行情",
            })
            seen_keys.add(key)
        except ValueError:
            pass

    for f in results_by_source.get("fund") or []:
        key = f"fund:{f['fund_code']}"
        if key in seen_keys:
            continue
        seen_keys.add(key)
        items.append({
            "candidate_type": "fund", "provider": "eastmoney", "title": f["name"],
            "subtitle": f"代码 {f['fund_code']} · {f.get('fund_type') or '公募基金'}", "code_label": f["fund_code"],
            "fund_code": f["fund_code"], "share_code": f["fund_code"],
            "source_tag": "天天基金/东财公开净值", "action_label": "添加并同步净值",
        })

    for b in results_by_source.get("boc") or []:
        key = f"bocwm:{b['share_code']}"
        if key in seen_keys or not b.get("share_code"):
            continue
        seen_keys.add(key)
        items.append({
            "candidate_type": "bank_wealth", "provider": "bocwm", "title": b["name"],
            "subtitle": f"份额代码 {b['share_code']} · 中银理财", "code_label": b["share_code"],
            "share_code": b["share_code"], "external_id": b.get("external_id", ""),
            "source_tag": "中银理财官网", "action_label": "添加并同步净值",
        })

    for c in results_by_source.get("cmb") or []:
        sc = c.get("share_code", "").strip()
        if not sc:
            continue
        key = f"cmb:{sc}"
        if key in seen_keys:
            continue
        seen_keys.add(key)
        risk = f" · {c['risk_level']}" if c.get("risk_level") else ""
        items.append({
            "candidate_type": "bank_wealth", "provider": "cmb", "title": c.get("name") or sc,
            "subtitle": f"份额代码 {sc} · {c.get('manager_org') or '招银理财'}{risk} · {c.get('style') or ''}".rstrip(" ·"),
            "code_label": sc, "share_code": sc, "reg_code": c.get("reg_code") or "", "risk_level": c.get("risk_level") or "",
            "source_tag": "招行公开查询平台", "action_label": "添加并同步净值",
        })

    for ic in results_by_source.get("icbc") or []:
        sc = ic.get("prod_id", "").strip()
        if not sc:
            continue
        key = f"icbc:{sc}"
        if key in seen_keys:
            continue
        seen_keys.add(key)
        matched_from = ic.get("matched_from") or ""
        mgr_short = ic.get("manager_short") or ic.get("manager_org") or "理财机构"
        chan_tag = "工银理财" if ic.get("enro_frid") == "GY" else f"{mgr_short} · 工行渠道代销"
        sub = f"份额代码 {sc} · {chan_tag}"
        if matched_from:
            sub += f"（已按你输入的 {matched_from} 自动匹配到份额代码 {sc}）"
        items.append({
            "candidate_type": "bank_wealth", "provider": "icbc", "title": ic.get("prod_name") or sc,
            "subtitle": sub, "code_label": sc, "share_code": sc, "sale_target": ic.get("sale_target"),
            "manager_org": ic.get("manager_org") or "", "matched_from": matched_from,
            "source_tag": "工商银行信息披露平台", "action_label": "添加并同步净值",
        })

    for cb in results_by_source.get("ccb_local") or []:
        sc = cb.get("product_code", "").strip()
        if not sc:
            continue
        key = f"ccb:{sc}"
        if key in seen_keys:
            continue
        seen_keys.add(key)
        items.append({
            "candidate_type": "bank_wealth", "provider": "ccb", "title": cb.get("name") or sc,
            "subtitle": f"建行代码 {sc} · {cb.get('manager_short') or '理财机构'}（建行在售/披露目录）",
            "code_label": sc, "share_code": sc, "manager_org": cb.get("manager_short") or "",
            "source_tag": "建设银行公开净值目录", "action_label": "添加并同步净值",
        })

    # 单次批量查询已入库信息（线程外串行，绝无并发 Session 问题）
    keys = [it.get("provider_key_hint") or _key_of(it) for it in items]
    exist_map = {}
    if keys:
        for inst in db.scalars(select(lg.Instrument).where(lg.Instrument.tenant_id == tenant_id, lg.Instrument.provider_key.in_(keys))).all():
            exist_map[inst.provider_key] = inst
    for it in items:
        k = _key_of(it)
        ex = exist_map.get(k)
        it["in_db"] = ex is not None
        it["db_id"] = ex.id if ex else None
        it["watchlisted"] = bool(ex.watchlisted) if ex else False
        if ex and ex.reg_code and not it.get("reg_code"):
            it["reg_code"] = ex.reg_code

    if not items:
        hint = "未直接搜到。若是建行产品，请粘贴建行产品代码（17 位如 JXFXZDCY30D070302）或在选品台进入“建设银行目录”按名称筛选；也可粘贴 App 分享文案或 CSV 导入净值。"
        return {"items": [], "hint": hint, "errors": errors, "paste_preview": parsed}

    return {"items": items[:max(limit, 12)], "paste_preview": parsed, "errors": errors,
            "hint": "同名 A/C 份额净值与费率不同，请按银行 App 持仓详情的完整份额代码核对。"}


def _key_of(it: dict) -> str:
    ct = it.get("candidate_type")
    if ct == "fund":
        return f"fund:{it.get('fund_code')}"
    if ct == "market":
        return f"tencent:{it.get('secid')}"
    prov = it.get("provider") or ("bocwm" if it.get("external_id") else "manual")
    return f"{prov}:{it.get('share_code')}"


def quick_add(db: Session, q: str, channel_org: str = "", watchlisted: bool = True, tenant_id: int = DEFAULT_TENANT_ID,
              preferred_provider_key: str = "") -> dict:
    q_clean = (q or "").strip()
    # 0. 用户在下拉候选里明确选中的项：按 provider_key 精确直通，不跑二次模糊搜索
    pkey_hint = (preferred_provider_key or "").strip()
    if pkey_hint and ":" in pkey_hint:
        prov_part, code_part = pkey_hint.split(":", 1)
        try:
            if prov_part == "fund":
                r = sy.sync_funds_batch(db, [code_part], pages=1, watch=watchlisted, tenant_id=tenant_id)
                first = (r.get("results") or [{}])[0]
                if first.get("ok"):
                    return {"ok": True, "added": first, "message": f"已添加「{first.get('name')}」并同步至 {first.get('as_of')}"}
            if prov_part == "bocwm":
                r = sy.sync_bocwm_product(db, code_part, pages=1, channel_org=channel_org, watch=watchlisted, tenant_id=tenant_id)
                return {"ok": True, "added": r, "message": f"已添加「{r.get('name')}」并同步至 {r.get('as_of')}"}
            if prov_part == "icbc":
                r = sy.sync_icbc_product(db, code_part, pages=1, channel_org=channel_org or "工商银行", watch=watchlisted, tenant_id=tenant_id)
                extra = f"（已按你输入的 {r['display_alias']} 匹配份额代码 {r.get('product_code')}）" if r.get("display_alias") else ""
                return {"ok": True, "added": r, "message": f"已添加「{r.get('name')}」{extra}，管理人 {r.get('manager_org')}，净值同步至 {r.get('as_of')}"}
            if prov_part == "cmb":
                r = sy.sync_cmb_product(db, code_part, pages=1, channel_org=channel_org or "招商银行", watch=watchlisted, tenant_id=tenant_id)
                return {"ok": True, "added": r, "message": f"已添加「{r.get('name')}」并同步至 {r.get('as_of')}"}
            if prov_part == "ccb":
                r = sy.sync_ccb_product(db, code_part, channel_org=channel_org or "建设银行", watch=watchlisted, tenant_id=tenant_id)
                return {"ok": True, "added": r, "message": f"已添加建行渠道产品「{r.get('name')}」并同步至 {r.get('as_of')}"}
        except Exception as exc:
            db.rollback()
            return {"ok": False, "reason": f"按选中份额同步暂未成功：{str(exc)[:100]}", "next_action": "manual_csv"}

    if not q_clean:
        return {"ok": False, "reason": "请输入代码或产品名称", "next_action": "input"}

    # 1. 优先匹配本地已存在资产（秒回，直接刷新该资产对应数据源，不被模糊搜索抢走）
    local_hit = db.scalar(select(lg.Instrument).where(
        lg.Instrument.tenant_id == tenant_id,
        (lg.Instrument.share_code == q_clean.upper()) | (lg.Instrument.fund_code == q_clean) | (lg.Instrument.provider_key == q_clean),
    ).limit(1))
    if local_hit is not None and not q_clean.startswith("demo:"):
        # 纯 6 位数字且本地命中的是份额代码相同但基金码不同的边界交给下面精确代码匹配判断
        if local_hit.fund_code == q_clean or local_hit.share_code.upper() == q_clean.upper() or local_hit.provider_key == q_clean:
            try:
                rr = sy.refresh_single_instrument(db, local_hit.id, tenant_id)
                res0 = rr.get("result") or {}
                nm = local_hit.name
                as_of = res0.get("as_of") or ""
                return {"ok": True, "added": {"provider_key": local_hit.provider_key, "name": nm, "as_of": as_of, "unit_kind": local_hit.unit_kind},
                        "message": f"「{nm}」已在库中，已同步最新数据至 {as_of or '最新时点'}"}
            except Exception as exc:
                db.rollback()
                return {"ok": True, "added": {"provider_key": local_hit.provider_key, "name": local_hit.name}, "message": f"「{local_hit.name}」已在库中（本次自动刷新暂未成功：{str(exc)[:60]}）"}

    # 2. 明确场内 ETF / 逆回购直接走行情通道
    if is_exchange_etf_code(q_clean) or is_repo_code(q_clean) or q_clean.lower().startswith(("sh", "sz")):
        try:
            sec = normalize_secid(q_clean)
            is_repo = is_repo_code(q_clean)
            at = "reverse_repo" if is_repo else ("etf" if is_exchange_etf_code(q_clean) else None)
            r = sy.sync_quotes_batch(db, [sec], create_missing=True, asset_type=at, tenant_id=tenant_id, watch=watchlisted)
            qs = r.get("quotes") or []
            nm = qs[0]["name"] if qs else sec
            return {"ok": bool(r.get("ok")), "added": {"provider_key": f"tencent:{sec}", "name": nm}, "message": f"已添加场内标的「{nm}」并拉取行情"}
        except Exception as exc:
            return {"ok": False, "reason": str(exc), "next_action": "manual_csv"}

    s = unified_search(db, q_clean, limit=12, tenant_id=tenant_id)
    items = s.get("items") or []
    if not items:
        pp = s.get("paste_preview") or {}
        if pp.get("fund_codes"):
            r = sy.sync_funds_batch(db, [pp["fund_codes"][0]], pages=1, watch=watchlisted, tenant_id=tenant_id)
            if r["results"] and r["results"][0].get("ok"):
                return {"ok": True, "added": r["results"][0], "message": "已从粘贴文案识别基金代码并完成首次同步"}
        # 兜底：若检索接口超时/未收录，但输入本身像工行（含代销）份额代码，直接尝试工行净值接口按代码拉取
        from ..providers import icbc_wealth as _icbc_prov
        q_compact = re.sub(r"\s+", "", q_clean).upper()
        if _icbc_prov.looks_like_icbc_share_code(q_compact):
            try:
                r = sy.sync_icbc_product(db, q_compact, pages=1, channel_org=channel_org or "工商银行", watch=watchlisted, tenant_id=tenant_id)
                return {"ok": True, "added": r, "message": f"已通过工行公开净值接口直接添加「{r.get('name')}」并同步至 {r.get('as_of')}"}
            except Exception as exc:
                db.rollback()
                return {"ok": False, "reason": f"暂未在公开净值渠道查到「{q_clean}」（{str(exc)[:70]}）。可核对是否为 App 拼接展示码，或使用截图识别/手动补录。", "paste_preview": s.get("paste_preview"), "next_action": "manual_csv"}
        return {"ok": False, "reason": s.get("hint"), "paste_preview": s.get("paste_preview"), "next_action": "manual_csv"}

    q_upper = q_clean.upper()
    chosen = next((
        it for it in items
        if it.get("fund_code", "").upper() == q_upper or it.get("share_code", "").upper() == q_upper or it.get("secid", "").upper() == q_upper
    ), items[0])

    prov = chosen.get("provider") or ("eastmoney" if chosen["candidate_type"] == "fund" else "bocwm")
    try:
        if chosen["candidate_type"] == "fund" or prov == "eastmoney":
            r = sy.sync_funds_batch(db, [chosen["fund_code"]], pages=1, watch=watchlisted, tenant_id=tenant_id)
            first = (r.get("results") or [{}])[0]
            if first.get("ok"):
                return {"ok": True, "added": first, "message": f"已添加「{first.get('name')}」并同步至 {first.get('as_of')}（自动判定净值/万份收益口径）"}
            return {"ok": False, "reason": first.get("error") or "净值源暂未返回数据", "next_action": "retry_or_csv"}
        if prov == "bocwm":
            r = sy.sync_bocwm_product(db, chosen["share_code"], pages=1, channel_org=channel_org, watch=watchlisted, tenant_id=tenant_id)
            return {"ok": True, "added": r, "message": f"已添加「{r.get('name')}」并同步至 {r.get('as_of')}"}
        if prov == "icbc":
            r = sy.sync_icbc_product(db, chosen["share_code"], pages=1, channel_org=channel_org or "工商银行",
                                     name_hint=chosen.get("title") or "", manager_org=chosen.get("manager_org") or "",
                                     watch=watchlisted, tenant_id=tenant_id)
            extra = f"（已按你输入的代码匹配份额代码 {r.get('product_code')}）" if r.get("display_alias") else ""
            return {"ok": True, "added": r, "message": f"已添加「{r.get('name')}」{extra}，管理人 {r.get('manager_org')}，净值同步至 {r.get('as_of')}"}
        if prov == "cmb":
            r = sy.sync_cmb_product(db, chosen["share_code"], pages=1, channel_org=channel_org or "招商银行",
                                    watch=watchlisted, tenant_id=tenant_id)
            return {"ok": True, "added": r, "message": f"已添加「{r.get('name')}」并同步至 {r.get('as_of')}" + (f"（{r['note']}）" if r.get("note") else "")}
        if prov == "ccb":
            r = sy.sync_ccb_product(db, chosen["share_code"], channel_org=channel_org or "建设银行",
                                    name_hint=chosen.get("title") or "", watch=watchlisted, tenant_id=tenant_id)
            return {"ok": True, "added": r, "message": f"已添加建行渠道产品「{r.get('name')}」并同步至 {r.get('as_of')}"}
        if chosen["candidate_type"] == "market":
            r = sy.sync_quotes_batch(db, [chosen["secid"]], create_missing=True, tenant_id=tenant_id)
            qs = r.get("quotes") or []
            nm = qs[0]["name"] if qs else chosen["secid"]
            return {"ok": True, "added": {"provider_key": f"tencent:{chosen['secid']}", "name": nm}, "message": f"已添加「{nm}」并拉取行情"}
    except Exception as exc:
        db.rollback()
        return {"ok": False, "reason": str(exc), "next_action": "manual_csv"}
    return {"ok": False, "reason": "未找到合适的处理分支", "next_action": "manual_csv"}
