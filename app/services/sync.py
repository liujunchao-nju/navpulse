from __future__ import annotations

import json
import re
import time
from datetime import date, datetime, timedelta, timezone

CST_TZ = timezone(timedelta(hours=8), name="Asia/Shanghai")


def _beijing_now_str() -> str:
    """GitHub Actions 默认容器为 UTC 时区，统一输出北京时间字符串，避免日期/时点偏差 8 小时。"""
    return datetime.now(CST_TZ).strftime("%Y-%m-%d %H:%M:%S")
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import CACHE_DIR, DEFAULT_FUND_CODES, DEFAULT_REPO_SECIDS, DEFAULT_TENANT_ID
from ..models import Instrument, MarketQuote, FetchLog
from ..providers import bocwm_wealth as boc
from ..providers import ccb_wealth as ccb
from ..providers import cmb_wealth as cmb
from ..providers import eastmoney_fund as em
from ..providers import fund_holdings as fh
from ..providers import icbc_wealth as icbc
from ..providers import tencent_quote as tq
from ..providers.http import ProviderError
from . import ledger as lg


def _log(db: Session, provider: str, action: str, status: str, t0: float, records: int = 0,
         source_as_of: str = "", message: str = "", instrument_id: int | None = None, tenant_id: int = DEFAULT_TENANT_ID) -> None:
    try:
        db.add(FetchLog(
            tenant_id=tenant_id, provider=provider, action=action, instrument_id=instrument_id,
            status=status, latency_ms=int((time.perf_counter() - t0) * 1000), records_count=records,
            source_as_of=str(source_as_of or "")[:40], message=str(message or "")[:490], created_at=datetime.now(),
        ))
        db.commit()
    except Exception:
        db.rollback()


def sync_funds_batch(db: Session, codes: list[str], pages: int = 1, watch: bool = True,
                     asset_type_hint: str | None = None, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    cleaned = list(dict.fromkeys(c.strip().zfill(6) for c in codes if c and c.strip().isdigit()))
    results = []
    name_map: dict[str, str] = {}
    batch_items: list[dict] = []
    try:
        batch_items, meta = em.fetch_fund_latest_batch(cleaned)
        name_map = {it["fund_code"]: it["name"] for it in batch_items}
    except Exception as exc:
        _log(db, "eastmoney", "FundValuationLast_batch", "error", time.perf_counter(), message=str(exc), tenant_id=tenant_id)

    batch_map = {it["fund_code"]: it for it in batch_items}
    for code in cleaned:
        t0 = time.perf_counter()
        try:
            merged_nav: dict[str, dict] = {}
            merged_inc: dict[str, dict] = {}
            meta_info = {}
            total_cnt = 0
            sy_type = ""
            is_inc_first = False
            for pg in range(1, max(1, int(pages or 1)) + 1):
                part = em.fetch_fund_lsjz(code, page_size=20, page=pg)
                meta_info = part.get("meta") or meta_info
                total_cnt = max(total_cnt, int(part.get("total") or 0))
                if not sy_type:
                    sy_type = part.get("sy_type") or ""
                    is_inc_first = bool(part.get("is_income"))
                for r in part.get("nav_rows") or []:
                    if r.get("date"):
                        merged_nav[r["date"]] = r
                for r in part.get("income_rows") or []:
                    if r.get("date"):
                        merged_inc[r["date"]] = r
                if len(part.get("nav_rows") or []) + len(part.get("income_rows") or []) == 0:
                    break
            data = {
                "sy_type": sy_type, "is_income": is_inc_first,
                "nav_rows": [merged_nav[k] for k in sorted(merged_nav.keys())],
                "income_rows": [merged_inc[k] for k in sorted(merged_inc.keys())],
                "meta": meta_info, "total": total_cnt,
            }
            is_inc = data["is_income"]
            at = "money_fund" if is_inc else "fund"
            if asset_type_hint in ("fund", "money_fund") and not is_inc:
                at = asset_type_hint
            info = batch_map.get(code) or {}
            name = name_map.get(code) or (info.get("name") if info else None)
            if not name or name == code:
                hits = em.search_funds(code, limit=3)
                name = next((h["name"] for h in hits if h["fund_code"] == code), code)
            unit_kind = "income" if is_inc else "nav"
            inst = lg.upsert_instrument(db, {
                "asset_type": at, "name": name, "fund_code": code, "share_code": code,
                "provider": "eastmoney", "unit_kind": unit_kind, "watchlisted": watch,
                "manager_org": "", "meta": {"sy_type": data["sy_type"]},
            }, tenant_id)
            n = lg.upsert_income_rows(db, inst.id, data["income_rows"], "eastmoney_lsjz", tenant_id) if is_inc else \
                lg.upsert_nav_rows(db, inst.id, data["nav_rows"], "eastmoney_lsjz", tenant_id)
            auto_n = lg.auto_confirm_pending_for_nav(db, inst.id, tenant_id)
            # 天天基金新版批量接口的盘中估算字段（有 GSZ 才存为 estimate，绝不当官方净值）
            est_saved = False
            est_warn = ""
            # 盘中估值只是附属参考：时间字段异常或上游估值缺失绝不允许拖累官方净值主流程
            if not is_inc and info.get("est_nav"):
                try:
                    et_str = str(info.get("est_time") or "").strip()
                    mdt = re.search(r"(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)", et_str)
                    if mdt:
                        t_part = mdt.group(2) if len(mdt.group(2)) == 8 else (mdt.group(2) + ":00")
                        qtime = datetime.fromisoformat(mdt.group(1) + "T" + t_part)
                    else:
                        mt_only = re.fullmatch(r"\s*(\d{2}:\d{2}(?::\d{2})?)\s*", et_str)
                        if mt_only:
                            tp = mt_only.group(1) if len(mt_only.group(1)) == 8 else mt_only.group(1) + ":00"
                            qtime = datetime.fromisoformat(date.today().isoformat() + "T" + tp)
                        else:
                            qtime = datetime.now()
                    db.add(MarketQuote(
                        tenant_id=tenant_id, instrument_id=inst.id, quote_time=qtime, kind="estimate",
                        price=float(info["est_nav"]), change_pct=info.get("est_change_pct"), source="tiantian_est",
                    ))
                    db.commit()
                    est_saved = True
                except Exception as est_exc:
                    db.rollback()
                    est_warn = f"盘中估值时间字段跳过：{str(est_exc)[:50]}"

            # 对非货币基金额外算一份透明重仓穿透估值（失败不影响净值主流程）
            own_est_note = ""
            if not is_inc and pages <= 2:
                try:
                    latest_nav = (data["nav_rows"] or [{}])[-1].get("unit_nav") if data.get("nav_rows") else None
                    oe = fh.compute_top10_estimate(code, latest_nav)
                    qtime = lg.dt(oe.get("quote_time")) or datetime.now()
                    if oe.get("est_nav"):
                        db.add(MarketQuote(
                            tenant_id=tenant_id, instrument_id=inst.id, quote_time=qtime, kind="estimate",
                            price=float(oe["est_nav"]), change_pct=oe["conservative_change_pct"], source="own_top10_est",
                        ))
                        db.commit()
                        inst_meta = lg.safe_json(inst.meta_json)
                        inst_meta["own_top10_estimate"] = {k: v for k, v in oe.items() if k != "holdings"}
                        inst_meta["top10_holdings"] = oe["holdings"]
                        inst_meta["top10_quarter"] = oe["quarter_label"]
                        inst.meta_json = json.dumps(inst_meta, ensure_ascii=False)
                        db.commit()
                        own_est_note = f"重仓覆盖率 {oe['priced_coverage_pct']}%"
                except Exception as exc:
                    own_est_note = f"重仓估值跳过：{str(exc)[:60]}"

            as_of = ""
            if data["income_rows"]:
                as_of = data["income_rows"][-1]["date"]
            elif data["nav_rows"]:
                as_of = data["nav_rows"][-1]["date"]
            _log(db, "eastmoney", "lsjz_sync", "ok", t0, n, as_of,
                 f"SYType={data['sy_type']}，自动确认 {auto_n} 笔" + (f"，{own_est_note}" if own_est_note else "") + (f"，{est_warn}" if est_warn else ""), inst.id, tenant_id)
            results.append({"code": code, "ok": True, "instrument_id": inst.id, "provider_key": inst.provider_key,
                            "name": inst.name, "asset_type": at, "unit_kind": unit_kind, "records": n, "as_of": as_of, "auto_confirmed": auto_n})
        except Exception as exc:
            db.rollback()  # 单品异常回滚 Session 失败态，避免污染后续品种（Codex #38）
            _log(db, "eastmoney", "lsjz_sync", "error", t0, 0, "", str(exc), None, tenant_id)
            results.append({"code": code, "ok": False, "error": str(exc)})
    ok_count = sum(1 for r in results if r["ok"])
    return {"ok": ok_count > 0 or not results, "succeeded": ok_count, "failed": len(results) - ok_count, "results": results}


def sync_quotes_batch(db: Session, secids: list[str], create_missing: bool = True,
                      asset_type: str | None = None, tenant_id: int = DEFAULT_TENANT_ID, watch: bool = True) -> dict:
    t0 = time.perf_counter()
    try:
        quotes, _ = tq.fetch_quotes(secids)
    except Exception as exc:
        _log(db, "tencent", "quotes", "error", t0, 0, "", str(exc), None, tenant_id)
        return {"ok": False, "error": str(exc), "quotes": []}

    saved = 0
    out_items = []
    for q in quotes:
        sec = q["secid"]
        inst = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.secid == sec))
        if inst is None and create_missing:
            at = asset_type or ("reverse_repo" if q["code"] in {s[2:] for s in DEFAULT_REPO_SECIDS} or "GC00" in q["name"] or "R-00" in q["name"] else ("etf" if q["code"].startswith(("5", "1")) else "stock"))
            inst = lg.upsert_instrument(db, {
                "asset_type": at, "name": q["name"], "secid": sec, "share_code": q["code"],
                "provider": "tencent", "unit_kind": "balance" if at == "reverse_repo" else "market", "watchlisted": bool(watch),
            }, tenant_id)
        if inst is not None:
            qdt = lg.dt(q.get("quote_time")) or datetime.now()
            dup = db.scalar(select(MarketQuote).where(
                MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id,
                MarketQuote.quote_time == qdt, MarketQuote.kind == "market",
            ).limit(1))
            if dup is None:
                db.add(MarketQuote(
                    tenant_id=tenant_id, instrument_id=inst.id, quote_time=qdt, kind="market",
                    price=q["price"], change_pct=q["change_pct"], source="tencent",
                ))
                saved += 1
        out_items.append(q)
    db.commit()

    # 场内 ETF/股票首次建档若缺少历史行情序列，自动回填近 120 个交易日前复权收盘价（供详情曲线与区间估值基准）
    for inst in list(db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.unit_kind == "market")).all()):
        existing_cnt = len(db.scalars(select(MarketQuote.id).where(MarketQuote.instrument_id == inst.id).limit(20)).all())
        if existing_cnt >= 20:
            continue
        try:
            kl = tq.fetch_kline_daily(inst.secid, days=120)
            exist_dates = {q.quote_time.date() for q in db.scalars(select(MarketQuote).where(MarketQuote.instrument_id == inst.id)).all()}
            added_k = 0
            for r in kl:
                d_obj = date.fromisoformat(r["date"])
                if d_obj in exist_dates:
                    continue
                qtime = datetime(d_obj.year, d_obj.month, d_obj.day, 15, 0, 0)
                db.add(MarketQuote(tenant_id=tenant_id, instrument_id=inst.id, quote_time=qtime, kind="market", price=r["close"], change_pct=None, source="tencent_kline"))
                exist_dates.add(d_obj)
                added_k += 1
            if added_k:
                db.commit()
        except Exception as kexc:
            db.rollback()
            _log(db, "tencent", "kline_backfill", "skipped", t0, 0, "", str(kexc)[:120], inst.id, tenant_id)
    max_qt = max((q.get("quote_time") or "" for q in quotes), default="")
    _log(db, "tencent", "quotes", "ok", t0, saved, max_qt, f"拉取 {len(quotes)} 个行情代码", None, tenant_id)
    return {"ok": True, "saved": saved, "quotes": out_items}


def sync_repo_rates(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    cache_file = CACHE_DIR / "repo_rates.json"
    t0 = time.perf_counter()
    try:
        quotes, _ = tq.fetch_quotes(DEFAULT_REPO_SECIDS)
        items = []
        for q in quotes:
            m = re.search(r'(\d+)', q["name"])
            days = int(m.group(1)) if m else None
            items.append({
                "market": q["secid"][:2].upper(), "code": q["code"], "name": q["name"], "days": days,
                "rate": q["price"], "prev": q["prev_close"], "open": q["open"], "high": q["high"], "low": q["low"],
                "quote_time": q.get("quote_time"),
            })
        payload = {
            "as_of": _beijing_now_str(),
            "source": "腾讯证券公开行情（收盘后显示最近收盘）",
            "items": items,
        }
        cache_file.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        _log(db, "tencent", "repo_rates", "ok", t0, len(items), items[0]["quote_time"] if items else "", "", None, tenant_id)
        return payload
    except Exception as exc:
        _log(db, "tencent", "repo_rates", "error", t0, 0, "", str(exc), None, tenant_id)
        if cache_file.exists():
            old = json.loads(cache_file.read_text(encoding="utf-8"))
            old["stale_cache"] = True
            old["error"] = str(exc)
            return old
        raise


def _bocwm_name_from_cache(share_code: str) -> tuple[str, str, str]:
    cache_file = boc.CATALOG_CACHE
    if cache_file.exists():
        try:
            arr = json.loads(cache_file.read_text(encoding="utf-8"))
            for it in arr:
                if it.get("share_code", "").upper() == share_code.upper():
                    return it["name"], it["detail_url"], it.get("external_id", "")
        except Exception:
            pass
    return share_code, "", ""


def sync_bocwm_product(db: Session, share_code: str, pages: int = 1, name_hint: str = "",
                       channel_org: str = "", watch: bool = True, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    t0 = time.perf_counter()
    try:
        data = boc.fetch_nav_series(share_code, pages=pages)
    except Exception as exc:
        _log(db, "bocwm", "nav_series", "error", t0, 0, "", str(exc), None, tenant_id)
        raise
    cname, detail_url, ext_id = _bocwm_name_from_cache(data["product_code"])
    name = name_hint or (cname if cname != data["product_code"] else data["requested_code"])
    if not watch:
        # 查找是否已有同名/同代码资产避免每次改自选状态
        pass
    term_text = ""
    mg = re.search(r'(\d+)\s*天', name)
    if mg:
        term_text = f"{mg.group(1)}天"
    elif re.search(r'天天|日开|每日', name):
        term_text = "每日开放"
    # upsert_instrument 内部对 bocwm 生成唯一键 bocwm:{canonical_product_code}，幂等处理已存在记录，无冲突风险
    inst = lg.upsert_instrument(db, {
        "asset_type": "bank_wealth", "name": name, "manager_org": "中银理财有限责任公司",
        "channel_org": channel_org, "share_code": data["product_code"], "provider": "bocwm",
        "unit_kind": data["unit_kind"], "term_text": term_text, "external_id": ext_id, "currency": data.get("currency") or "CNY",
        "watchlisted": watch, "meta": {"detail_url": detail_url, "unit_kind": data["unit_kind"]},
    }, tenant_id)
    if data.get("reg_code") and not data.get("reg_codes_multi") and not inst.reg_code:
        inst.reg_code = data["reg_code"]
    inst.unit_kind = data["unit_kind"]
    db.commit()

    n = 0
    if data["unit_kind"] == "income":
        n = lg.upsert_income_rows(db, inst.id, data["income_rows"], "bocwm_official", tenant_id)
    else:
        n = lg.upsert_nav_rows(db, inst.id, data["nav_rows"], "bocwm_official", tenant_id)
    auto_n = lg.auto_confirm_pending_for_nav(db, inst.id, tenant_id)
    as_of = (data["income_rows"] or data["nav_rows"])[-1]["date"]
    _log(db, "bocwm", "nav_series", "ok", t0, n, as_of,
         f"{data['unit_kind']} 同步 {n} 条，自动确认 {auto_n} 笔", inst.id, tenant_id)
    return {
        "ok": True, "instrument_id": inst.id, "db_id": inst.id, "provider_key": inst.provider_key,
        "product_code": data["product_code"], "reg_code": inst.reg_code, "name": inst.name,
        "unit_kind": data["unit_kind"], "records": n, "as_of": as_of, "auto_confirmed": auto_n,
    }


def sync_bocwm_batch(db: Session, share_codes: list[str], pages: int = 1, tenant_id: int = DEFAULT_TENANT_ID, watch: bool = True) -> dict:
    out = []
    for sc in list(dict.fromkeys(s.strip() for s in share_codes if s and s.strip())):
        try:
            out.append(sync_bocwm_product(db, sc, pages=pages, tenant_id=tenant_id, watch=watch))
        except Exception as exc:
            db.rollback()  # 防止前一只失败留下的脏会话连累后一只
            _log(db, "bocwm", "nav_series", "error", time.perf_counter(), 0, "", str(exc), None, tenant_id)
            out.append({"ok": False, "code": sc, "error": str(exc)})
    ok = sum(1 for r in out if r.get("ok"))
    return {"ok": ok > 0 or not out, "succeeded": ok, "failed": len(out) - ok, "results": out}


def _term_from_name(name: str) -> str:
    mg = re.search(r'(\d+)\s*天', name or "")
    if mg:
        return f"{mg.group(1)}天"
    if re.search(r'天天|日开|每日', name or ""):
        return "每日开放"
    return ""


def sync_icbc_product(db: Session, share_code: str, pages: int = 2, channel_org: str = "工商银行",
                      name_hint: str = "", manager_org: str = "", watch: bool = True,
                      tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    t0 = time.perf_counter()
    raw_input_code = re.sub(r"\s+", "", share_code or "").upper()
    canonical_code = share_code.strip()
    resolved_manager = manager_org or ""
    resolved_name = name_hint or ""
    alias_list: list[str] = []
    try:
        matches = icbc.search_products(canonical_code, limit=5)
        exact = next((m for m in matches if m["prod_id"].upper() == canonical_code.upper()), None)
        picked = exact or (matches[0] if matches else None)
        if picked:
            canonical_code = picked["prod_id"]
            if not resolved_manager:
                resolved_manager = picked.get("manager_org") or ""
            if not resolved_name:
                resolved_name = picked.get("prod_name") or ""
        if canonical_code.upper() != raw_input_code and raw_input_code:
            alias_list.append(raw_input_code)
    except Exception:
        # 目录检索异常时仍按原代码尝试拉净值
        pass

    try:
        data = icbc.fetch_nav_series(canonical_code, pages=pages, manager_org=resolved_manager, name_hint=resolved_name)
    except Exception as exc:
        _log(db, "icbc", "nav_series", "error", t0, 0, "", str(exc), None, tenant_id)
        raise

    canonical_code_final = data["product_code"]
    if canonical_code_final.upper() != canonical_code.upper() and canonical_code not in alias_list:
        alias_list.append(canonical_code)
    name = resolved_name or (data.get("name") if data.get("name") != canonical_code_final else "") or canonical_code_final

    existing_same = db.scalar(select(lg.Instrument).where(
        lg.Instrument.tenant_id == tenant_id, lg.Instrument.provider == "icbc",
        lg.Instrument.share_code == canonical_code_final,
    ))
    prev_aliases = (lg.safe_json(existing_same.meta_json).get("search_aliases") or []) if existing_same else []
    merged_aliases = list(dict.fromkeys(list(prev_aliases) + [a for a in alias_list if a]))

    inst = lg.upsert_instrument(db, {
        "asset_type": "bank_wealth", "name": name, "manager_org": data.get("manager_org") or resolved_manager or "工银理财有限责任公司",
        "channel_org": channel_org or "工商银行", "share_code": canonical_code_final, "provider": "icbc",
        "unit_kind": data["unit_kind"], "term_text": _term_from_name(name), "external_id": "",
        "currency": data.get("currency") or "CNY", "watchlisted": watch,
        "meta": {"detail_url": data.get("detail_url"), "unit_kind": data["unit_kind"], "table_type": data.get("table_type"),
                 "income_disclosed": True, "search_aliases": merged_aliases},
    }, tenant_id)
    inst.unit_kind = data["unit_kind"]
    db.commit()
    n = lg.upsert_income_rows(db, inst.id, data["income_rows"], "icbc_official", tenant_id) if data["unit_kind"] == "income" else \
        lg.upsert_nav_rows(db, inst.id, data["nav_rows"], "icbc_official", tenant_id)
    auto_n = lg.auto_confirm_pending_for_nav(db, inst.id, tenant_id)
    rows = data["income_rows"] if data["unit_kind"] == "income" else data["nav_rows"]
    as_of = rows[-1]["date"] if rows else ""
    _log(db, "icbc", "nav_series", "ok", t0, n, as_of,
         f"工行门户 {data['unit_kind']}（tableType={data.get('table_type')}）同步 {n} 条，自动确认 {auto_n} 笔", inst.id, tenant_id)
    return {"ok": True, "instrument_id": inst.id, "db_id": inst.id, "provider_key": inst.provider_key,
            "product_code": data["product_code"], "reg_code": inst.reg_code or "", "name": inst.name,
            "manager_org": inst.manager_org, "unit_kind": data["unit_kind"], "records": n, "as_of": as_of, "auto_confirmed": auto_n,
            "display_alias": alias_list[0] if alias_list else ""}


def sync_icbc_batch(db: Session, share_codes: list[str], pages: int = 2, tenant_id: int = DEFAULT_TENANT_ID, watch: bool = True, channel_org: str = "工商银行") -> dict:
    out = []
    for sc in list(dict.fromkeys(s.strip() for s in share_codes if s and s.strip())):
        try:
            out.append(sync_icbc_product(db, sc, pages=pages, tenant_id=tenant_id, watch=watch, channel_org=channel_org))
        except Exception as exc:
            db.rollback()
            _log(db, "icbc", "nav_series", "error", time.perf_counter(), 0, "", str(exc), None, tenant_id)
            out.append({"ok": False, "code": sc, "error": str(exc)})
    ok = sum(1 for r in out if r.get("ok"))
    return {"ok": ok > 0 or not out, "succeeded": ok, "failed": len(out) - ok, "results": out}


def sync_cmb_product(db: Session, share_code: str, pages: int = 2, channel_org: str = "招商银行",
                     item_hint: dict | None = None, watch: bool = True, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    t0 = time.perf_counter()
    try:
        data = cmb.fetch_nav_series(share_code, pages=pages, item_hint=item_hint)
    except Exception as exc:
        _log(db, "cmb", "nav_series", "error", t0, 0, "", str(exc), None, tenant_id)
        raise
    inc_disclosed = data.get("income_disclosed", True)
    extra_m = data.get("extra_metrics") or {}
    note = ""
    if data["unit_kind"] == "income" and not inc_disclosed:
        note = "招行公开页未披露万份收益（--），按1.0净值锚定估值"
    elif (data.get("meta") or {}).get("income_placeholder_skipped") and data["unit_kind"] == "nav":
        note = "部分万份收益为占位0已剔除"
    inst = lg.upsert_instrument(db, {
        "asset_type": "bank_wealth", "name": data.get("name") or share_code,
        "manager_org": data.get("manager_org") or "招银理财有限责任公司",
        "channel_org": channel_org or "招商银行", "share_code": data["product_code"], "provider": "cmb",
        "unit_kind": data["unit_kind"], "term_text": data.get("term_text") or _term_from_name(data.get("name") or ""),
        "risk_level": data.get("risk_level") or "", "external_id": data["product_code"],
        "reg_code": data.get("reg_code") or "", "currency": data.get("currency") or "CNY", "watchlisted": watch,
        "meta": {
            "detail_url": data.get("detail_url"), "unit_kind": data["unit_kind"], "income_disclosed": inc_disclosed,
            "extra_metrics": extra_m, "full_name": data.get("full_name") or "",
            "income_placeholder_skipped": (data.get("meta") or {}).get("income_placeholder_skipped", 0),
        },
    }, tenant_id)
    inst.unit_kind = data["unit_kind"]
    if data.get("reg_code") and not inst.reg_code:
        inst.reg_code = data["reg_code"]
    db.commit()
    n = lg.upsert_income_rows(db, inst.id, data["income_rows"], "cmb_official", tenant_id) if data["unit_kind"] == "income" else \
        lg.upsert_nav_rows(db, inst.id, data["nav_rows"], "cmb_official", tenant_id)
    auto_n = lg.auto_confirm_pending_for_nav(db, inst.id, tenant_id)
    rows = data["income_rows"] if data["unit_kind"] == "income" else data["nav_rows"]
    as_of = rows[-1]["date"] if rows else ""
    _log(db, "cmb", "nav_series", "ok", t0, n, as_of,
         f"招行公开平台 {data['unit_kind']} 同步 {n} 条，自动确认 {auto_n} 笔" + (f"；{note}" if note else ""), inst.id, tenant_id)
    return {"ok": True, "instrument_id": inst.id, "db_id": inst.id, "provider_key": inst.provider_key,
            "product_code": data["product_code"], "reg_code": inst.reg_code or "", "name": inst.name,
            "manager_org": inst.manager_org, "unit_kind": data["unit_kind"], "income_disclosed": inc_disclosed,
            "note": note, "records": n, "as_of": as_of, "auto_confirmed": auto_n}


def sync_cmb_batch(db: Session, share_codes: list[str], pages: int = 2, tenant_id: int = DEFAULT_TENANT_ID, watch: bool = True, channel_org: str = "招商银行") -> dict:
    out = []
    for sc in list(dict.fromkeys(s.strip() for s in share_codes if s and s.strip())):
        try:
            out.append(sync_cmb_product(db, sc, pages=pages, tenant_id=tenant_id, watch=watch, channel_org=channel_org))
        except Exception as exc:
            db.rollback()
            _log(db, "cmb", "nav_series", "error", time.perf_counter(), 0, "", str(exc), None, tenant_id)
            out.append({"ok": False, "code": sc, "error": str(exc)})
    ok = sum(1 for r in out if r.get("ok"))
    return {"ok": ok > 0 or not out, "succeeded": ok, "failed": len(out) - ok, "results": out}


_CCB_MANAGER_FULL = {
    "建信理财": "建信理财有限责任公司", "中邮理财": "中邮理财有限责任公司", "招银理财": "招银理财有限责任公司",
    "信银理财": "信银理财有限责任公司", "光大理财": "光大理财有限责任公司", "兴银理财": "兴银理财有限责任公司",
    "民生理财": "民生理财有限责任公司", "浦银理财": "浦银理财有限责任公司", "平安理财": "平安理财有限责任公司",
    "工银理财": "工银理财有限责任公司", "中银理财": "中银理财有限责任公司", "农银理财": "农银理财有限责任公司",
    "交银理财": "交银理财有限责任公司", "贝莱德建信": "贝莱德建信理财有限责任公司",
}


def sync_ccb_product(db: Session, share_code: str, channel_org: str = "建设银行",
                     name_hint: str = "", item_hint: dict | None = None, watch: bool = True,
                     tenant_id: int = DEFAULT_TENANT_ID, pages: int = 1) -> dict:
    t0 = time.perf_counter()
    try:
        data = ccb.fetch_nav_series(share_code, item_hint=item_hint)
    except Exception as exc:
        _log(db, "ccb", "nav_series", "error", t0, 0, "", str(exc), None, tenant_id)
        raise
    short_m = data.get("manager_short") or data.get("manager_org") or ""
    mgr_full = _CCB_MANAGER_FULL.get(short_m, data.get("manager_org") or short_m)
    name = name_hint or data.get("name") or share_code
    inst = lg.upsert_instrument(db, {
        "asset_type": "bank_wealth", "name": name, "manager_org": mgr_full,
        "channel_org": channel_org or "建设银行", "share_code": data["product_code"], "provider": "ccb",
        "unit_kind": data["unit_kind"], "term_text": data.get("term_text") or _term_from_name(name),
        "external_id": data.get("market_id") or "", "currency": data.get("currency") or "CNY", "watchlisted": watch,
        "meta": {
            "detail_url": data.get("detail_url"), "unit_kind": data["unit_kind"], "manager_short": short_m,
            "sub_type": data.get("sub_type"), "market_id": data.get("market_id"), "agency_id": data.get("agency_id"),
            "income_disclosed": True,
        },
    }, tenant_id)
    inst.unit_kind = data["unit_kind"]
    db.commit()
    n = lg.upsert_income_rows(db, inst.id, data["income_rows"], "ccb_official", tenant_id) if data["unit_kind"] == "income" else \
        lg.upsert_nav_rows(db, inst.id, data["nav_rows"], "ccb_official", tenant_id)
    auto_n = lg.auto_confirm_pending_for_nav(db, inst.id, tenant_id)
    rows = data["income_rows"] if data["unit_kind"] == "income" else data["nav_rows"]
    as_of = rows[-1]["date"] if rows else ""
    _log(db, "ccb", "nav_series", "ok", t0, n, as_of,
         f"建行公开渠道 {data['unit_kind']}（SubTp={data.get('sub_type')}）同步 {n} 条，自动确认 {auto_n} 笔", inst.id, tenant_id)
    return {"ok": True, "instrument_id": inst.id, "db_id": inst.id, "provider_key": inst.provider_key,
            "product_code": data["product_code"], "reg_code": "", "name": inst.name, "manager_org": inst.manager_org,
            "unit_kind": data["unit_kind"], "records": n, "as_of": as_of, "auto_confirmed": auto_n,
            "currency": data.get("currency") or "CNY"}


def refresh_single_instrument(db: Session, inst_id_or_key, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    """通用单只刷新：按资产主档的 provider 自动路由到对应上游，不让用户关心数据源。"""
    q = select(Instrument).where(Instrument.tenant_id == tenant_id)
    if str(inst_id_or_key).isdigit():
        inst = db.scalar(q.where(Instrument.id == int(inst_id_or_key)))
    else:
        inst = db.scalar(q.where(Instrument.provider_key == str(inst_id_or_key)))
    if inst is None:
        raise ValueError("资产不存在")
    if inst.provider == "eastmoney" and inst.fund_code:
        r = sync_funds_batch(db, [inst.fund_code], pages=1, watch=inst.watchlisted, tenant_id=tenant_id)
        return {"provider": "eastmoney", "result": r["results"][0] if r["results"] else r}
    if inst.provider == "bocwm":
        return {"provider": "bocwm", "result": sync_bocwm_product(db, inst.share_code, pages=1, watch=inst.watchlisted, tenant_id=tenant_id)}
    if inst.provider == "icbc":
        return {"provider": "icbc", "result": sync_icbc_product(db, inst.share_code, pages=1, channel_org=inst.channel_org or "工商银行", manager_org=inst.manager_org or "", watch=inst.watchlisted, tenant_id=tenant_id)}
    if inst.provider == "cmb":
        return {"provider": "cmb", "result": sync_cmb_product(db, inst.share_code, pages=1, channel_org=inst.channel_org or "招商银行", watch=inst.watchlisted, tenant_id=tenant_id)}
    if inst.provider == "ccb":
        meta = lg.safe_json(inst.meta_json)
        hint = None
        if meta.get("market_id") and meta.get("agency_id"):
            hint = {"product_code": inst.share_code, "market_id": meta["market_id"], "agency_id": meta["agency_id"], "sub_type": meta.get("sub_type") or ""}
        return {"provider": "ccb", "result": sync_ccb_product(db, inst.share_code, channel_org=inst.channel_org or "建设银行", name_hint=inst.name, item_hint=hint, watch=inst.watchlisted, tenant_id=tenant_id)}
    if inst.provider == "tencent" and inst.secid:
        return {"provider": "tencent", "result": sync_quotes_batch(db, [inst.secid], create_missing=False, tenant_id=tenant_id)}
    raise ValueError(f"该资产（provider={inst.provider}）暂不支持一键自动抓源，可通过补录净值或 CSV 导入更新")


def refresh_watchlist(db: Session, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    insts = db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id)).all()
    active_ids = _held_ids(db, tenant_id)
    act = [i for i in insts if (i.watchlisted or i.id in active_ids)]
    fund_codes = [i.fund_code for i in act if i.fund_code and i.provider == "eastmoney"]
    boc_codes = [i.share_code for i in act if i.provider == "bocwm" and i.share_code]
    icbc_codes = [i.share_code for i in act if i.provider == "icbc" and i.share_code]
    cmb_codes = [i.share_code for i in act if i.provider == "cmb" and i.share_code]
    secids = [i.secid for i in act if i.secid and i.provider == "tencent"]
    r_funds = sync_funds_batch(db, fund_codes, pages=1, watch=False, tenant_id=tenant_id) if fund_codes else {"succeeded": 0, "failed": 0}
    r_boc = sync_bocwm_batch(db, boc_codes, pages=1, tenant_id=tenant_id, watch=False) if boc_codes else {"succeeded": 0, "failed": 0}
    r_icbc = sync_icbc_batch(db, icbc_codes, pages=1, tenant_id=tenant_id, watch=False) if icbc_codes else {"succeeded": 0, "failed": 0}
    r_cmb = sync_cmb_batch(db, cmb_codes, pages=1, tenant_id=tenant_id, watch=False) if cmb_codes else {"succeeded": 0, "failed": 0}
    ccb_codes = [i.share_code for i in act if i.provider == "ccb" and i.share_code]
    r_ccb = []
    for sc in ccb_codes[:30]:
        try:
            r_ccb.append(sync_ccb_product(db, sc, pages=1, tenant_id=tenant_id, watch=False))
        except Exception as exc:
            db.rollback()
            r_ccb.append({"ok": False, "code": sc, "error": str(exc)})
    r_quotes = sync_quotes_batch(db, secids, create_missing=False, tenant_id=tenant_id) if secids else {"ok": True, "saved": 0}
    return {"funds": r_funds, "bank_wealth": r_boc, "icbc": r_icbc, "cmb": r_cmb, "ccb": r_ccb, "quotes": r_quotes, "finished_at": _beijing_now_str()}


def _held_ids(db: Session, tenant_id: int) -> set[int]:
    from ..models import Transaction, BalanceSnapshot
    s1 = set(db.scalars(select(Transaction.instrument_id).where(Transaction.tenant_id == tenant_id)).all())
    s2 = set(db.scalars(select(BalanceSnapshot.instrument_id).where(BalanceSnapshot.tenant_id == tenant_id)).all())
    return s1 | s2


def build_public_snapshot(db: Session, include_catalog_limit: int = 0) -> tuple[dict, list | None]:
    """只导出公开行情/净值/万份收益与公开来源额度，绝不导出私人交易、余额或账户信息。"""
    from ..models import QuotaSnapshot
    from .calc_pure import compute_instrument_metrics
    from datetime import timedelta

    insts = db.scalars(select(Instrument).where(Instrument.tenant_id == DEFAULT_TENANT_ID)).all()
    now_dt = datetime.now()
    today = date.today()
    public_items = []
    for inst in insts:
        meta = lg.safe_json(inst.meta_json)
        if meta.get("demo_seed") or inst.provider not in ("eastmoney", "tencent", "bocwm", "icbc", "cmb", "ccb"):
            continue
        # 公开序列最多 120 条供前端画图
        if inst.unit_kind == "income":
            rows = db.scalars(select(lg.IncomePoint).where(
                lg.IncomePoint.tenant_id == DEFAULT_TENANT_ID, lg.IncomePoint.instrument_id == inst.id,
            ).order_by(lg.IncomePoint.income_date.desc()).limit(120)).all()
            inc_map = {r.income_date.isoformat(): {"wanshou": r.wanshou, "yield7d_pct": r.yield7d_pct} for r in reversed(rows)}
            pm = {}
        else:
            if inst.unit_kind == "market":
                qs = db.scalars(select(MarketQuote).where(
                    MarketQuote.tenant_id == DEFAULT_TENANT_ID, MarketQuote.instrument_id == inst.id,
                    MarketQuote.kind == "market",
                ).order_by(MarketQuote.quote_time.desc()).limit(480)).all()
                pm = {}
                for q in qs:
                    pm.setdefault(q.quote_time.date().isoformat(), q.price)
            else:
                pm = {}
            if not pm:
                rows = db.scalars(select(lg.NavPoint).where(
                    lg.NavPoint.tenant_id == DEFAULT_TENANT_ID, lg.NavPoint.instrument_id == inst.id,
                ).order_by(lg.NavPoint.nav_date.desc()).limit(120)).all()
                pm = {r.nav_date.isoformat(): r.unit_nav for r in reversed(rows)}
            inc_map = {}
        eq = db.scalars(select(MarketQuote).where(
            MarketQuote.tenant_id == DEFAULT_TENANT_ID, MarketQuote.instrument_id == inst.id,
            MarketQuote.kind == "estimate",
        ).order_by(MarketQuote.quote_time.desc()).limit(6)).all()
        est_list = [{"time": q.quote_time.isoformat(sep=" ", timespec="seconds"), "price": q.price, "change_pct": q.change_pct, "source": q.source} for q in reversed(eq)]
        m = compute_instrument_metrics({"unit_kind": inst.unit_kind, "asset_type": inst.asset_type, "income_map": inc_map, "price_map": pm}, today)
        # 精简前端画图序列：最后 90 个点数组而非全字典
        series = []
        if inc_map:
            series = [{"date": k, "wanshou": v["wanshou"], "yield7d_pct": v.get("yield7d_pct")} for k, v in sorted(inc_map.items())][-90:]
        elif pm:
            series = [{"date": k, "unit_nav": v} for k, v in sorted(pm.items())][-90:]
        d = lg.instrument_to_dict(inst)
        d["id"] = inst.provider_key
        d["uid"] = inst.provider_key
        d["metrics"] = m
        d["series"] = series
        d["recent_estimates"] = list(reversed(est_list))
        d["top10_holdings"] = meta.get("top10_holdings") or []
        d["top10_quarter"] = meta.get("top10_quarter")
        d["own_top10_estimate"] = meta.get("own_top10_estimate")
        d["income_disclosed"] = meta.get("income_disclosed", True)
        d["extra_metrics"] = meta.get("extra_metrics") or {}
        d["detail_url"] = meta.get("detail_url") or (f"https://fund.eastmoney.com/{inst.fund_code}.html" if inst.fund_code else "")
        d["search_aliases"] = meta.get("search_aliases") or []
        # 目录/选品列表轻量展示所需的近期万份收益摘要（仅 income 型附带最近 7 条序列给对比/抽屉，减少二次请求）
        if inst.unit_kind == "income" and inst.provider in ("icbc", "cmb", "ccb", "bocwm"):
            d["recent_income_tail"] = series[-7:]
        public_items.append(d)

    # 仅导出公开页面来源的额度快照（私人手动备注不带入公共仓库）
    pub_quotas = []
    for q in db.scalars(select(QuotaSnapshot).where(
        QuotaSnapshot.tenant_id == DEFAULT_TENANT_ID, QuotaSnapshot.source == "public_page",
    ).order_by(QuotaSnapshot.captured_at.desc()).limit(100)).all():
        qd = lg.quota_to_dict(q, now_dt)
        qd["instrument_id"] = next((i.provider_key for i in insts if i.id == q.instrument_id), "")
        pub_quotas.append(qd)

    # 数据源健康摘要（近 30 条日志）
    logs = db.scalars(select(FetchLog).order_by(FetchLog.created_at.desc()).limit(40)).all()
    provider_health = []
    seen_p = set()
    for l in logs:
        if l.provider not in seen_p:
            seen_p.add(l.provider)
            provider_health.append({
                "provider": l.provider, "status": l.status, "latency_ms": l.latency_ms,
                "records_count": l.records_count, "source_as_of": l.source_as_of,
                "checked_at": l.created_at.isoformat(sep=" ", timespec="seconds"), "message": l.message[:120],
            })

    payload = {
        "schema_version": 1,
        "mode": "snapshot",
        "product_name": "份额观测台 · NavPulse",
        "generated_at": _beijing_now_str(),
        "generated_tz": "Asia/Shanghai (UTC+8)",
        "notice": "公共快照仅含公开行情/净值/万份收益。你在本页录入的持仓与提醒规则只保存在当前浏览器 localStorage，不会上传到服务器。",
        "instruments": public_items,
        "public_quotas": pub_quotas,
        "provider_health": provider_health,
        "disclaimer": "数据来自公开披露与公开行情接口，可能存在披露滞后、估算误差或接口变动。仅供参考，不构成投资建议。",
    }
    catalog_payload = None
    if include_catalog_limit > 0:
        try:
            arr = boc.fetch_catalog(force=False)
            # 精简目录：[份额代码, 产品简称, 内部ID] 三元组大幅减小静态 JSON 体积
            catalog_payload = [[it["share_code"], it["name"], it["external_id"]] for it in arr[:include_catalog_limit]]
        except Exception:
            catalog_payload = None
    return payload, catalog_payload


def build_compare_bundles(db: Session, keys: list[str], tenant_id: int = DEFAULT_TENANT_ID) -> list[dict]:
    """为“换品对比”生成精简可比较产品包（与静态快照 instruments 字段形状一致）。"""
    from ..models import IncomePoint, NavPoint
    from .calc_pure import compute_instrument_metrics
    clean_keys = list(dict.fromkeys(k for k in keys if k))[:8]
    if not clean_keys:
        return []
    int_ids = [int(k) for k in clean_keys if str(k).isdigit()]
    cond = Instrument.provider_key.in_(clean_keys)
    if int_ids:
        cond = cond | Instrument.id.in_(int_ids)
    insts = db.scalars(select(Instrument).where(Instrument.tenant_id == tenant_id, cond)).all()
    out = []
    today = date.today()
    for inst in insts:
        meta = lg.safe_json(inst.meta_json)
        series = []
        pm = {}
        inc_map = {}
        if inst.unit_kind == "income":
            rows = db.scalars(select(IncomePoint).where(IncomePoint.tenant_id == tenant_id, IncomePoint.instrument_id == inst.id).order_by(IncomePoint.income_date.desc()).limit(120)).all()
            inc_map = {r.income_date.isoformat(): {"wanshou": r.wanshou, "yield7d_pct": r.yield7d_pct} for r in reversed(rows)}
            series = [{"date": k, "wanshou": v["wanshou"], "yield7d_pct": v.get("yield7d_pct")} for k, v in sorted(inc_map.items())][-90:]
        elif inst.unit_kind == "market":
            qs = db.scalars(select(MarketQuote).where(MarketQuote.tenant_id == tenant_id, MarketQuote.instrument_id == inst.id, MarketQuote.kind == "market").order_by(MarketQuote.quote_time.desc()).limit(480)).all()
            for q in qs:
                pm.setdefault(q.quote_time.date().isoformat(), q.price)
        if not inc_map and not pm and inst.unit_kind != "income":
            rows = db.scalars(select(NavPoint).where(NavPoint.tenant_id == tenant_id, NavPoint.instrument_id == inst.id).order_by(NavPoint.nav_date.desc()).limit(120)).all()
            pm = {r.nav_date.isoformat(): r.unit_nav for r in reversed(rows)}
        if pm:
            series = [{"date": k, "unit_nav": v} for k, v in sorted(pm.items())][-90:]
        m = compute_instrument_metrics({"unit_kind": inst.unit_kind, "asset_type": inst.asset_type, "income_map": inc_map, "price_map": pm}, today)
        d = lg.instrument_to_dict(inst)
        d["db_id"] = inst.id
        d["id"] = inst.provider_key
        d["ref"] = inst.provider_key
        d["metrics"] = m
        d["series"] = series
        d["income_disclosed"] = meta.get("income_disclosed", True)
        d["extra_metrics"] = meta.get("extra_metrics") or {}
        d["detail_url"] = meta.get("detail_url") or (f"https://fund.eastmoney.com/{inst.fund_code}.html" if inst.fund_code else "")
        d["search_aliases"] = meta.get("search_aliases") or []
        out.append(d)
    return out
