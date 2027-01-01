from __future__ import annotations

import csv
import hashlib
import io
import re
from datetime import date

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..config import DEFAULT_TENANT_ID
from ..models import Account, Instrument
from . import ledger as lg

RISK_TEXT_MAP = {"低风险": "R1", "中低风险": "R2", "中风险": "R3", "中高风险": "R4", "高风险": "R5"}


def parse_paste_text(text: str, default_channel: str = "") -> dict:
    urls = re.findall(r'https?://[^\s，。；、“”"\'）)<>]+', text)
    reg_codes = list(dict.fromkeys(re.findall(r'(?<![A-Z0-9])[CZ]\d{13}(?!\d)', text.upper())))

    clean_for_6 = re.sub(r'[CZ]\d{13}', ' ', text, flags=re.I)
    clean_for_6 = re.sub(r'\d{4}[-/年]\d{1,2}[-/月]\d{1,2}', ' ', clean_for_6)
    six_codes = []
    for m in re.finditer(r'(?<!\d)(\d{6})(?!\d)', clean_for_6):
        code = m.group(1)
        if re.match(r'^(000|001|002|003|004|005|006|007|008|009|010|011|012|013|014|015|016|017|018|019|050|070|110|160|163|165|166|519|960)', code) or "基金" in clean_for_6[max(0, m.start() - 8):m.end() + 4]:
            six_codes.append(code)
    six_codes = list(dict.fromkeys(six_codes))

    raw_tokens = re.findall(r'(?<![A-Za-z0-9])([A-Z0-9]{5,24})(?![A-Za-z0-9])', text.upper())
    share_cands = []
    for c in raw_tokens:
        if (c.startswith(("19", "20")) and len(c) == 8) or re.match(r'^[CZ]\d{13}$', c):
            continue
        if sum(ch.isalpha() for ch in c) >= 2 and any(ch.isdigit() for ch in c):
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
        term_text = f"{num * 30}天" if unit in ("个月", "月") else f"{num}天"
    elif re.search(r'每日开放|天天开放|日申|按日开放', text):
        term_text = "每日开放"

    pct_hints = []
    for m in re.finditer(r'(\d+\.\d{1,4})\s*%', text):
        val = float(m.group(1))
        if 0 <= val <= 20:
            pct_hints.append(val)
        if len(pct_hints) >= 5:
            break

    quota_suggestion = None
    if re.search(r'额度|售罄|限额|限购|剩余可购', text):
        amount_val = None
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
            "channel": default_channel or "当前查看渠道（请核对）", "status": q_status, "quota_amount": amount_val,
            "raw_text": text.strip()[:300], "note": "由粘贴文案自动提取，请确认渠道与数值后保存",
        }

    name_hint = ""
    mq = re.search(r'[“"]([^”"\n]{4,80})[”"]', text)
    if mq and not mq.group(1).startswith("http"):
        name_hint = mq.group(1).strip()
    else:
        for line in text.splitlines():
            line = line.strip()
            if 6 <= len(line) <= 80 and any(k in line for k in ("理财", "稳富", "添利", "基金", "持有", "债券")) and not line.startswith("http"):
                name_hint = re.sub(r'\s+', ' ', line)[:80]
                break

    detected_kinds = []
    if six_codes:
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
        "name_hint": name_hint, "urls": urls[:5], "fund_codes": six_codes[:6], "reg_codes": reg_codes[:5],
        "share_code_candidates": share_cands, "confirm_t": confirm_t, "risk_level": risk, "term_text": term_text,
        "pct_hints": pct_hints, "quota_suggestion": quota_suggestion,
        "detected_summary": "、".join(detected_kinds) if detected_kinds else "未识别出标准代码，可改用手动净值档案或 CSV 导入",
        "requires_confirmation": True,
        "hint": "文案/链接解析只作为候选提示，尤其是份额代码与 A/C 份额，请与银行 App 持仓详情核对后再确认入库。",
    }


def _col(row: dict, *names: str):
    for n in names:
        if n in row and row[n] not in (None, ""):
            return str(row[n]).strip()
    return None


def _num(s: str | None):
    if s is None or s == "":
        return None
    return float(s.replace(",", ""))


SIDE_MAP = {
    "BUY": "BUY", "买入": "BUY", "申购": "BUY", "buy": "BUY",
    "SELL": "SELL", "卖出": "SELL", "赎回": "SELL", "sell": "SELL",
    "DIVIDEND": "DIVIDEND", "分红": "DIVIDEND", "现金分红": "DIVIDEND", "收益入账": "DIVIDEND",
}


def csv_template() -> str:
    return (
        "﻿代码,产品名称,资产类型,方向,申请日,确认日,金额,份额,净值,手续费,备注\n"
        "000198,天弘余额宝货币,money_fund,买入,2026-12-20,2026-12-20,10000,,,0,活期本金存入示例\n"
        "110022,易方达消费行业股票A,fund,申购,2026-12-20,2026-12-21,5000,,3.1200,7.5,金额申购示例\n"
    )


def import_csv_transactions(db: Session, csv_text: str, account_id: int | None, tenant_id: int = DEFAULT_TENANT_ID) -> dict:
    # 账户自动兜底：未建账户的新用户也能一键导入
    acc = db.scalar(select(Account).where(Account.id == int(account_id), Account.tenant_id == tenant_id)) if account_id else None
    if acc is None:
        acc = db.scalar(select(Account).where(Account.tenant_id == tenant_id, Account.channel_org == "CSV 导入").order_by(Account.id))
        if acc is None:
            acc = Account(tenant_id=tenant_id, name="CSV 导入账户", channel_org="CSV 导入", account_type="mixed")
            db.add(acc)
            db.commit()
            db.refresh(acc)

    text = csv_text.lstrip("﻿")
    reader = csv.DictReader(io.StringIO(text))
    imported, skipped, errors = 0, 0, []
    sig_counts: dict[str, int] = {}  # 同文件内相同业务签名的第 k 次出现：保留真实同日同额交易，重导同一文件又能去重

    for idx, row in enumerate(reader, start=2):
        try:
            if not row or not any(v for v in row.values() if v and str(v).strip()):
                continue
            code = (_col(row, "代码", "基金代码", "产品代码", "份额代码", "code", "fund_code", "share_code") or "").strip()
            name = (_col(row, "产品名称", "名称", "name", "产品") or code).strip()
            at_raw = (_col(row, "资产类型", "类型", "asset_type") or "").strip().lower()
            side_raw = (_col(row, "方向", "交易类型", "side") or "买入").strip()
            side = SIDE_MAP.get(side_raw) or SIDE_MAP.get(side_raw.upper())
            if not side:
                raise ValueError(f"无法识别方向 {side_raw!r}（支持 买入/申购/卖出/赎回/分红 或 BUY/SELL/DIVIDEND）")
            odate_s = _col(row, "申请日", "成交日期", "发起日", "order_date")
            if not odate_s:
                raise ValueError("缺少申请日/成交日期")
            order_date = date.fromisoformat(odate_s[:10])
            cdate_s = _col(row, "确认日", "确认归属日", "confirm_date")
            amount = _num(_col(row, "金额", "交易金额", "申购金额", "amount"))
            shares = _num(_col(row, "份额", "确认份额", "shares"))
            nav = _num(_col(row, "净值", "确认净值", "nav"))
            fee = _num(_col(row, "手续费", "费用", "fee")) or 0.0
            note = _col(row, "备注", "note") or ""

            # 先查已有资产：严禁用弱信息 CSV 把已有货币基金 income 口径改成 fund/nav（Codex #14）
            existing_inst = None
            if code.isdigit() and len(code) == 6:
                existing_inst = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.fund_code == code).order_by(Instrument.id))
            if existing_inst is None and code:
                existing_inst = db.scalar(select(Instrument).where(Instrument.tenant_id == tenant_id, Instrument.share_code == code).order_by(Instrument.id))

            if existing_inst is not None:
                inst = existing_inst
                # 若 CSV 明确给了非空 asset_type 且与现有口径冲突，拒绝自动覆盖并说明原因
                if at_raw in lg.ASSET_LABELS and at_raw != inst.asset_type:
                    if (at_raw == "fund" and inst.unit_kind == "income") or (at_raw == "money_fund" and inst.unit_kind == "nav"):
                        raise ValueError(f"代码 {code} 已是 {inst.asset_type}（{inst.unit_kind}）口径产品，CSV 的 asset_type={at_raw} 会改变记账口径，已跳过保护原账本")
            else:
                is_money = at_raw in ("money_fund", "cash", "活期", "demand_deposit") or ("货币" in name and code.isdigit()) or ("余额宝" in name and not code)
                is_bal = is_money or at_raw in ("fixed_deposit", "demand_deposit", "定期", "balance")
                if at_raw in lg.ASSET_LABELS:
                    at = at_raw
                elif is_money:
                    at = "money_fund"
                elif code.isdigit() and len(code) == 6:
                    at = "fund"
                else:
                    at = "bank_wealth"
                uk = "income" if is_money or at == "money_fund" else ("balance" if at in ("fixed_deposit", "demand_deposit") else "nav")
                inst_data = {"asset_type": at, "name": name, "provider": "manual", "unit_kind": uk, "watchlisted": False}
                if code.isdigit() and len(code) == 6 and at in ("fund", "money_fund"):
                    inst_data.update({"fund_code": code, "share_code": code, "provider": "eastmoney"})
                elif code:
                    inst_data["share_code"] = code
                else:
                    raise ValueError("缺少产品代码")
                inst = lg.upsert_instrument(db, inst_data, tenant_id, preserve_existing_kind=True)

            # 幂等键：文件内签名出现序号区分同日同额真实多笔，重复导入同一文件仍能全部命中去重
            sig_base = f"{acc.id}|{inst.provider_key}|{side}|{order_date}|{cdate_s or ''}|{amount}|{shares}|{round(nav, 6) if nav else ''}|{fee}"
            sig_hash = hashlib.sha1(sig_base.encode("utf-8")).hexdigest()[:18]
            occ = sig_counts.get(sig_hash, 0)
            sig_counts[sig_hash] = occ + 1
            ext_ref = f"csv:{sig_hash}:{occ}"

            res = lg.add_transaction(db, {
                "account_id": acc.id, "instrument_id": inst.id, "side": side,
                "order_date": order_date.isoformat(),
                "confirm_date": (date.fromisoformat(cdate_s[:10]).isoformat() if cdate_s else None),
                "amount": amount, "shares": shares, "nav": nav, "fee": fee, "note": note, "external_ref": ext_ref,
            }, tenant_id)
            if res.get("deduplicated"):
                skipped += 1
            else:
                imported += 1
        except Exception as exc:
            db.rollback()  # 单行失败回滚本行会话状态，保证后续行继续正常导入（Codex #38）
            errors.append({"row": idx, "reason": str(exc)[:200]})
    return {"imported": imported, "skipped_duplicates": skipped, "errors": errors, "ok": len(errors) == 0, "account_id": acc.id}
