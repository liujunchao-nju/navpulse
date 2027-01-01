from __future__ import annotations

import re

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


def candidate_from_search_item(item: dict, q_clean: str) -> dict | None:
    """从候选列表挑选最佳匹配。纯函数便于单元测试。

    规则：
    1) 明确场内 ETF/逆回购/证券前缀代码优先选 market 候选，避免 510300 被同名基金抢走；
    2) 精确代码相等优先于模糊同名第一只。
    """
    if is_exchange_etf_code(q_clean) or is_repo_code(q_clean) or q_clean.lower().startswith(("sh", "sz", "bj")):
        norm = normalize_secid(q_clean).upper()
        for it in items_global_sort_preference(item):
            if it.get("candidate_type") == "market" and (it.get("secid", "").upper() in (norm, q_clean.upper())):
                return it
    for it in items_global_sort_preference(item):
        fc = it.get("fund_code", "").upper()
        sc = it.get("share_code", "").upper()
        sec = it.get("secid", "").upper()
        qc = q_clean.upper()
        if fc == qc or sc == qc or sec == qc or (sec and sec[2:] == qc and it.get("candidate_type") == "market" and not is_exchange_etf_code(q_clean)):
            return it
    return item[0] if isinstance(item, list) and item else None


def items_global_sort_preference(items):
    return items or []


def unified_search(db: Session, q: str, limit: int = 12, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    kw = (q or "").strip()
    if not kw:
        return {"items": [], "hint": "输入产品名称、6 位基金代码或份额代码即可"}

    parsed = None
    if len(kw) > 30 or "http" in kw:
        parsed = imp.parse_paste_text(kw)
        if parsed.get("fund_codes"):
            kw = parsed["fund_codes"][0]
        elif parsed.get("share_code_candidates"):
            kw = parsed["share_code_candidates"][0]

    items: list[dict] = []
    seen_keys: set[str] = set()
    errors: list[str] = []

    # 场内 ETF/逆回购/明确 sh/sz 代码：优先在首位给出场内行情候选
    if re.match(r"^(sh|sz|bj)?\d{6}$", kw.lower()) and (is_exchange_etf_code(kw) or is_repo_code(kw) or kw.lower().startswith(("sh", "sz", "bj"))):
        try:
            sec = normalize_secid(kw)
            key = f"tencent:{sec}"
            existing = db.scalar(select(lg.Instrument).where(lg.Instrument.tenant_id == tenant_id, lg.Instrument.provider_key == key))
            label = "国债逆回购" if is_repo_code(kw) else "场内证券/ETF"
            items.append({
                "candidate_type": "market",
                "title": f"{label} {sec.upper()}",
                "subtitle": f"代码 {sec} · 从腾讯公开行情拉取最新名称、价格与历史走势",
                "code_label": sec, "secid": sec, "in_db": existing is not None,
                "db_id": existing.id if existing else None,
                "source_tag": "腾讯公开行情",
                "action_label": "添加并拉取行情",
            })
            seen_keys.add(key)
        except ValueError:
            pass

    # 基金侧（若已明确是场内 ETF/逆回购代码，跳过场外基金同名干扰）
    skip_fund = is_exchange_etf_code(kw) or is_repo_code(kw)
    if not skip_fund and not kw.upper().startswith(("SH", "SZ", "HK")) and len(kw) <= 20:
        try:
            for f in em_search_safe(kw, limit):
                key = f"fund:{f['fund_code']}"
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                existing = db.scalar(select(lg.Instrument).where(lg.Instrument.tenant_id == tenant_id, lg.Instrument.provider_key == key))
                items.append({
                    "candidate_type": "fund",
                    "title": f["name"],
                    "subtitle": f"代码 {f['fund_code']} · {f.get('fund_type') or '公募基金'}",
                    "code_label": f["fund_code"],
                    "fund_code": f["fund_code"],
                    "share_code": f["fund_code"],
                    "in_db": existing is not None,
                    "db_id": existing.id if existing else None,
                    "watchlisted": existing.watchlisted if existing else False,
                    "source_tag": "天天基金/东财公开净值",
                    "action_label": "添加并同步净值",
                })
                if len(items) >= limit:
                    break
        except Exception as exc:
            errors.append(f"基金源搜索异常：{str(exc)[:80]}")

    # 中银理财份额目录
    try:
        boc_arr = boc_search_safe(kw, limit)
        for b in boc_arr:
            key = f"bocwm:{b['share_code']}"
            if key in seen_keys:
                continue
            seen_keys.add(key)
            existing = db.scalar(select(lg.Instrument).where(lg.Instrument.tenant_id == tenant_id, lg.Instrument.provider_key == key))
            items.append({
                "candidate_type": "bank_wealth",
                "title": b["name"],
                "subtitle": f"份额代码 {b['share_code']} · 中银理财有限责任公司",
                "code_label": b["share_code"],
                "share_code": b["share_code"],
                "external_id": b["external_id"],
                "in_db": existing is not None,
                "db_id": existing.id if existing else None,
                "reg_code": existing.reg_code if existing else "",
                "watchlisted": existing.watchlisted if existing else False,
                "source_tag": "中银理财官网公开净值",
                "action_label": "添加并同步净值",
            })
            if len(items) >= limit + 6:
                break
    except Exception as exc:
        errors.append(f"银行理财目录暂不可用：{str(exc)[:80]}")

    if not items:
        hint = "未直接搜到。若是银行 App 里的产品，请粘贴完整分享文案/链接试试；或输入管理人官网的份额代码（如 LXTT54A）；非日更产品也可在“工具与数据”用 CSV 导入净值。"
        if parsed and parsed.get("share_code_candidates"):
            hint = f"文案里识别到疑似代码 {', '.join(parsed['share_code_candidates'][:4])}，但它可能属于未接入机构；可用 CSV 导入历史净值或在本地后端配置对应机构适配器。"
        return {"items": [], "hint": hint, "errors": errors, "paste_preview": parsed}

    return {"items": items[:max(limit, 8)], "paste_preview": parsed, "hint": "同名 A/C 份额净值与费率不同，请按银行 App 持仓详情的完整份额代码核对。"}


def em_search_safe(kw: str, limit: int):
    from ..providers import eastmoney_fund as em
    return em.search_funds(kw, min(limit, 12))


def boc_search_safe(kw: str, limit: int):
    from ..providers import bocwm_wealth as boc
    try:
        return boc.search_catalog(kw, min(limit, 10))
    except Exception:
        return []


def quick_add(db: Session, q: str, channel_org: str = "", watchlisted: bool = True, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    q_clean = q.strip()
    # 明确场内 ETF / 逆回购直接走行情通道，零歧义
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

    s = unified_search(db, q_clean, limit=8, tenant_id=tenant_id)
    items = s.get("items") or []
    if not items:
        pp = s.get("paste_preview") or {}
        if pp.get("fund_codes"):
            r = sy.sync_funds_batch(db, [pp["fund_codes"][0]], pages=1, watch=watchlisted, tenant_id=tenant_id)
            if r["results"] and r["results"][0].get("ok"):
                return {"ok": True, "added": r["results"][0], "message": "已从粘贴文案识别基金代码并完成首次同步"}
        return {"ok": False, "reason": s.get("hint"), "paste_preview": s.get("paste_preview"), "next_action": "manual_csv"}

    q_upper = q_clean.upper()
    chosen = next((
        it for it in items
        if it.get("fund_code", "").upper() == q_upper or it.get("share_code", "").upper() == q_upper or it.get("secid", "").upper() == q_upper
    ), items[0])

    ct = chosen["candidate_type"]
    try:
        if ct == "fund":
            r = sy.sync_funds_batch(db, [chosen["fund_code"]], pages=1, watch=watchlisted, tenant_id=tenant_id)
            first = (r.get("results") or [{}])[0]
            if first.get("ok"):
                return {"ok": True, "added": first, "message": f"已添加「{first.get('name')}」并同步至 {first.get('as_of')}（系统自动判定净值/万份收益口径）"}
            return {"ok": False, "reason": first.get("error") or "净值源暂未返回数据", "next_action": "retry_or_csv"}
        if ct == "bank_wealth":
            r = sy.sync_bocwm_product(db, chosen["share_code"], pages=1, channel_org=channel_org, watch=watchlisted, tenant_id=tenant_id)
            return {"ok": True, "added": r, "message": f"已添加「{r.get('name')}」并同步至 {r.get('as_of')}"}
        if ct == "market":
            r = sy.sync_quotes_batch(db, [chosen["secid"]], create_missing=True, tenant_id=tenant_id)
            qs = r.get("quotes") or []
            nm = qs[0]["name"] if qs else chosen["secid"]
            return {"ok": True, "added": {"provider_key": f"tencent:{chosen['secid']}", "name": nm}, "message": f"已添加「{nm}」并拉取行情", "quotes": qs}
    except Exception as exc:
        return {"ok": False, "reason": str(exc), "next_action": "manual_csv"}
    return {"ok": False, "reason": "未找到合适的处理分支", "next_action": "manual_csv"}
