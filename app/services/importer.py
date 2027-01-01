from __future__ import annotations

import csv
import hashlib
import io
import re
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import DEFAULT_TENANT_ID
from . import ledger as lg


RISK_TEXT_MAP = {
    "低风险": "R1", "中低风险": "R2", "中风险": "R3", "中高风险": "R4", "高风险": "R5",
}


def parse_paste_text(text: str, default_channel: str = "") -> dict:
    """解析银行 App 分享链接/文案或手动粘贴文本，只生成候选建议，不直接静默入库。"""
    urls = re.findall(r'https?://[^\s，。；、“”"\'）)<>]+', text)
    reg_codes = list(dict.fromkeys(re.findall(r'(?<![A-Z0-9])[CZ]\d{13}(?!\d)', text.upper())))

    # 6 位基金代码：排除日期和登记编码内部的数字段
    clean_for_6 = re.sub(r'[CZ]\d{13}', ' ', text, flags=re.I)
    clean_for_6 = re.sub(r'\d{4}[-/年]\d{1,2}[-/月]\d{1,2}', ' ', clean_for_6)
    six_codes = []
    for m in re.finditer(r'(?<!\d)(\d{6})(?!\d)', clean_for_6):
        code = m.group(1)
        if code.startswith(("000", "001", "002", "003", "004", "005", "006", "007", "008", "009", "010", "011", "012", "013", "014", "015", "016", "017", "018", "019", "050", "070", "110", "160", "163", "165", "166", "519", "960")):
            six_codes.append(code)
        elif "基金" in clean_for_6[max(0, m.start() - 8):m.end() + 4]:
            six_codes.append(code)
    six_codes = list(dict.fromkeys(six_codes))

    # 份额代码：兼容字母数字多段穿插（如 WFGPJAY7DCYQA、9TTL024T、LXTT54A），排除登记编码与日期
    raw_tokens = re.findall(r'(?<![A-Za-z0-9])([A-Z0-9]{5,24})(?![A-Za-z0-9])', text.upper())
    share_cands = []
    for c in raw_tokens:
        if c.startswith(("19", "20")) and len(c) == 8:
            continue
        if re.match(r'^[CZ]\d{13}$', c):
            continue
        letters_n = sum(ch.isalpha() for ch in c)
        if letters_n >= 2 and any(ch.isdigit() for ch in c):
            share_cands.append(c)
    share_cands = list(dict.fromkeys(share_cands))[:8]

    confirm_t = None
    mt = re.search(r'T\s*\+\s*([12])', text, re.I)
    if mt:
        confirm_t = int(mt.group(1))

    risk = ""
    mr = re.search(r'\bR([1-5])\b', text, re.I)
    if mr:
        risk = f"R{mr.group(1)}"
    else:
        for k, v in RISK_TEXT_MAP.items():
            if k in text:
                risk = v
                break

    term_text = ""
    mg = re.search(r'(?:最短持有|持有期|封闭期|期限|周期)\s*[:：]?\s*(\d+)\s*(天|个月|月)', text)
    if mg:
        num, unit = int(mg.group(1)), mg.group(2)
        term_text = f"{num * 30 if unit in ('个月', '月') else num}天" if unit in ("个月", "月") else f"{num}天"
    elif re.search(r'每日开放|天天开放|日申|按日开放', text):
        term_text = "每日开放"

    pct_hints = []
    for m in re.finditer(r'(\d+\.\d{1,4})\s*%', text):
        val = float(m.group(1))
        if 0 <= val <= 20:
            pct_hints.append(val)
        if len(pct_hints) >= 5:
            break

    # 额度文案识别
    quota_suggestion = None
    qtext = text
    if re.search(r'额度|售罄|限额|限购|剩余可购', text):
        amount_val = None
        # 优先找“额度”附近的金额
        am = re.search(r'(?:额度|剩余|可购)[^\d]{0,8}(\d[\d,]*(?:\.\d+)?)\s*(万|元)', text)
        if am:
            amount_val = float(am.group(1).replace(",", "")) * (10000.0 if am.group(2) == "万" else 1.0)
        if re.search(r'已售罄|售罄|无额度|额度已用完', text):
            q_status = "sold_out"
        elif re.search(r'暂停申购|暂停购买|停止申购', text):
            q_status = "closed"
        elif re.search(r'限购|限额|额度紧张|仅剩', text):
            q_status = "limited"
        elif re.search(r'有额度|额度充足|可购买|正常申购', text) or amount_val is not None:
            q_status = "available"
        else:
            q_status = "unknown"
        quota_suggestion = {
            "channel": default_channel or "当前查看渠道（请核对）",
            "status": q_status,
            "quota_amount": amount_val,
            "raw_text": text.strip()[:300],
            "note": "由粘贴文案自动提取，请确认渠道与数值后保存",
        }

    # 提取产品名称候选（引号内或“产品名称”后内容，或中银/招银等常见前缀行）
    name_hint = ""
    mq = re.search(r'[“"]([^”"\n]{4,80})[”"]', text)
    if mq and not mq.group(1).startswith("http"):
        name_hint = mq.group(1).strip()
    else:
        for line in text.splitlines():
            line = line.strip()
            if len(line) >= 6 and any(k in line for k in ("理财", "稳富", "添利", "基金", "持有", "债券")) and not line.startswith("http"):
                if len(line) <= 80:
                    name_hint = re.sub(r'\s+', ' ', line)[:80]
                    break

    detected_kinds = []
    if fund_code_first := six_codes[:1]:
        detected_kinds.append("公募基金/货基代码")
    if reg_codes:
        detected_kinds.append("产品登记编码")
    if share_cands:
        detected_kinds.append("疑似份额代码")
    if confirm_t:
        detected_kinds.append(f"确认时效 T+{confirm_t}")
    if risk:
        detected_kinds.append(f"风险等级 {risk}")
    if quota_suggestion:
        detected_kinds.append("渠道额度信息")

    return {
        "name_hint": name_hint,
        "urls": urls[:5],
        "fund_codes": six_codes[:6],
        "reg_codes": reg_codes[:5],
        "share_code_candidates": share_cands,
        "confirm_t": confirm_t,
        "risk_level": risk,
        "term_text": term_text,
        "pct_hints": pct_hints,
        "quota_suggestion": quota_suggestion,
        "detected_summary": "、".join(detected_kinds) if detected_kinds else "未识别出标准代码，可改用手动净值档案或 CSV 导入",
        "requires_confirmation": True,
        "hint": "文案/链接解析只作为候选提示，尤其是份额代码与 A/C 份额，请与银行 App 持仓详情核对后再确认入库。",
    }


def _col(row: dict, *names: str):
    for n in names:
        if n in row and row[n] not in (None, ""):
            return str(row[n]).strip()
    return None


SIDE_MAP = {
    "BUY": "BUY", "买入": "BUY", "申购": "BUY", "buy": "BUY",
    "SELL": "SELL", "卖出": "SELL", "赎回": "SELL", "sell": "SELL",
    "DIVIDEND": "DIVIDEND", "分红": "DIVIDEND", "现金分红": "DIVIDEND",
}


def csv_template() -> str:
    return (
        "﻿代码,产品名称,资产类型,方向,申请日,确认日,金额,份额,净值,手续费,备注\n"
        "000198,天弘余额宝货币,money_fund,买入,2026-12-20,2026-12-20,10000,,,0,活期本金存入示例\n"
        "110022,易方达消费行业股票A,fund,申购,2026-12-20,2026-12-21,5000,,3.1200,7.5,金额申购示例\n"
    )


def import_csv_transactions(db: Session, csv_text: str, account_id: int, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    text = csv_text.lstrip("﻿")
    reader = csv.DictReader(io.StringIO(text))
    imported, skipped, errors = 0, 0, []
    for idx, row in enumerate(reader, start=2):
        try:
            if not row or not any(v for v in row.values() if v):
                continue
            code = (_col(row, "代码", "基金代码", "产品代码", "份额代码", "code", "fund_code", "share_code") or "").strip()
            name = (_col(row, "产品名称", "名称", "name", "产品") or code).strip()
            at_raw = (_col(row, "资产类型", "类型", "asset_type") or "").strip().lower()
            side_raw = (_col(row, "方向", "交易类型", "side") or "买入").strip()
            side = SIDE_MAP.get(side_raw) or SIDE_MAP.get(side_raw.upper())
            if not side:
                raise ValueError(f"无法识别方向 {side_raw!r}（支持 买入/申购/卖出/赎回/分红）")
            odate_s = _col(row, "申请日", "成交日期", "发起日", "order_date")
            if not odate_s:
                raise ValueError("缺少申请日/成交日期")
            order_date = date.fromisoformat(odate_s[:10])
            cdate_s = _col(row, "确认日", "确认归属日", "confirm_date")
            amount_s = _col(row, "金额", "交易金额", "申购金额", "amount")
            shares_s = _col(row, "份额", "确认份额", "shares")
            nav_s = _col(row, "净值", "确认净值", "nav")
            fee_s = _col(row, "手续费", "费用", "fee")
            note = _col(row, "备注", "note") or ""

            is_money = code.isdigit() and len(code) == 6 and ("货币" in name or "货币" in at_raw or at_raw in ("money_fund", "cash", "活期"))
            at = at_raw if at_raw in lg.ASSET_LABELS else ("money_fund" if is_money else ("bank_wealth" if not code.isdigit() else "fund"))
            uk = "income" if at == "money_fund" or at_raw in ("活期", "cash") else "nav"

            inst_data = {
                "asset_type": at, "name": name, "provider": "manual",
                "unit_kind": uk, "watchlisted": False,
            }
            if code.isdigit() and len(code) == 6 and at in ("fund", "money_fund"):
                inst_data.update({"fund_code": code, "share_code": code, "provider": "eastmoney"})
            elif code:
                inst_data["share_code"] = code
            else:
                raise ValueError("缺少产品代码")
            inst = lg.upsert_instrument(db, inst_data, tenant_id)

            # 幂等键：同一账户同一行内容重复导入不重复记账
            row_key = f"{account_id}|{code}|{side}|{order_date}|{cdate_s}|{amount_s}|{shares_s}|{nav_s}"
            ext_ref = "csv:" + hashlib.sha1(row_key.encode("utf-8")).hexdigest()[:20]
            res = lg.add_transaction(db, {
                "account_id": account_id, "instrument_id": inst.id, "side": side,
                "order_date": order_date.isoformat(),
                "confirm_date": (date.fromisoformat(cdate_s[:10]).isoformat() if cdate_s else None),
                "amount": float(amount_s) if amount_s else None,
                "shares": float(shares_s) if shares_s else None,
                "nav": float(nav_s) if nav_s else None,
                "fee": float(fee_s) if fee_s else 0.0,
                "note": note, "external_ref": ext_ref,
            }, tenant_id)
            if res.get("deduplicated"):
                skipped += 1
            else:
                imported += 1
        except Exception as exc:
            errors.append({"row": idx, "reason": str(exc)[:200]})
    return {"imported": imported, "skipped_duplicates": skipped, "errors": errors, "ok": len(errors) == 0}
