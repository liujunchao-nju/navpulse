"""公募基金全市场目录与分类排行（天天基金公开页面数据，仅低频只读）。

- 全量目录：fundcode_search.js（约 2 万+ 只基金，仅提取 代码/简称/类型）
- 分类排行：rankhandler.aspx（货币/债券/股票/混合/指数/QDII），列顺序已用真实历史净值反推核实：
  非货币型：0 代码,1 简称,2 拼音,3 日期,4 单位净值,5 累计净值,6 日%,7 近1周%,8 近1月%,9 近3月%,
            10 近6月%,11 近1年%,12 近2年%,13 近3年%,14 今年来%,15 成立来%,16 成立日期,19 费率(如"0.15%")
  货币型：0 代码,1 简称,2 拼音,3 日期,4 万份收益,5 七日年化%,6 近1周?,7 近1月?,8 近3月?,9 近6月?,
          10 近1年?,11 近2年?,12 近3年?,13 今年来?,14 成立来?,15 成立日期；货币型只对外承诺
          万份收益/七日年化/成立日期 三个已确认字段，其余区间不猜测标签。
"""
from __future__ import annotations

import json
import re
from typing import Any

from .http import ProviderError, request_text

CATALOG_URL = "https://fund.eastmoney.com/js/fundcode_search.js"
RANK_URL = "https://fund.eastmoney.com/data/rankhandler.aspx"

# 排行板块代码（ft 参数）
RANK_BOARDS: dict[str, str] = {
    "hb": "货币型",
    "zq": "债券型",
    "gp": "股票型",
    "hh": "混合型",
    "zs": "指数型",
    "qdii": "QDII",
}

_REFERER = "https://fund.eastmoney.com/data/fundranking.html"


def _num(x: Any) -> float | None:
    s = str(x or "").strip().rstrip("%")
    if not s:
        return None
    try:
        v = float(s)
        return v if v == v else None
    except ValueError:
        return None


def parse_fund_catalog_js(text: str) -> list[list[str]]:
    """解析 fundcode_search.js -> [[code, name, type], ...]（去重保序）。"""
    if not text:
        raise ProviderError("基金目录脚本为空")
    start = text.find("[")
    end = text.rfind("]")
    if start < 0 or end <= start:
        raise ProviderError("基金目录脚本格式异常（未找到数组）")
    try:
        raw = json.loads(text[start:end + 1])
    except Exception as exc:
        raise ProviderError(f"基金目录 JSON 解析失败：{exc}") from exc
    seen: set[str] = set()
    out: list[list[str]] = []
    for row in raw:
        if not isinstance(row, list) or len(row) < 4:
            continue
        code = str(row[0] or "").strip()
        name = str(row[2] or "").strip()
        ftype = str(row[3] or "").strip()
        if not code or not name or code in seen:
            continue
        seen.add(code)
        out.append([code, name, ftype])
    return out


def fetch_fund_catalog() -> list[list[str]]:
    """抓取并解析全市场公募基金目录（约 2 万只，约 3.6MB）。"""
    text, _ = request_text(
        "GET", CATALOG_URL, headers={"Referer": "https://fund.eastmoney.com/"}, expect_json=False,
    )
    return parse_fund_catalog_js(text)


def parse_rank_text(text: str, board: str = "zq") -> dict:
    """解析 rankhandler.aspx 返回的 JS 变量文本为规范行列表。"""
    m = re.search(r"datas\s*:\s*\[(.*?)\]\s*,\s*allRecords", text or "", re.S)
    if not m:
        raise ProviderError("基金排行接口返回格式异常（未找到 datas）")
    rows_raw = re.findall(r'"([^"]*)"', m.group(1))
    all_rec_m = re.search(r"allRecords\s*:\s*(\d+)", text or "")
    is_money = board == "hb"
    items: list[dict] = []
    for rs in rows_raw:
        c = rs.split(",")
        if len(c) < 12:
            continue
        code, name, date_s = c[0].strip(), c[1].strip(), c[3].strip()
        if not re.fullmatch(r"\d{6}", code) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_s or ""):
            continue
        if is_money:
            items.append({
                "code": code, "name": name, "date": date_s,
                "wanshou": _num(c[4]), "yield7d_pct": _num(c[5]),
                "since_date": c[15].strip() if len(c) > 15 and re.fullmatch(r"\d{4}-\d{2}-\d{2}", c[15].strip()) else "",
            })
        else:
            items.append({
                "code": code, "name": name, "date": date_s,
                "unit_nav": _num(c[4]), "acc_nav": _num(c[5]),
                "r_day": _num(c[6]), "r_1w": _num(c[7]), "r_1m": _num(c[8]), "r_3m": _num(c[9]),
                "r_6m": _num(c[10]), "r_1y": _num(c[11]), "r_2y": _num(c[12]), "r_3y": _num(c[13]),
                "r_ytd": _num(c[14]), "r_since": _num(c[15]),
                "since_date": c[16].strip() if len(c) > 16 and re.fullmatch(r"\d{4}-\d{2}-\d{2}", c[16].strip()) else "",
                "fee": c[19].strip() if len(c) > 19 else "",
            })
    return {"board": board, "board_label": RANK_BOARDS.get(board, board), "total": int(all_rec_m.group(1)) if all_rec_m else len(items), "items": items}


def fetch_rank_board(board: str = "zq", pn: int = 40, sort_by: str = "1nzf") -> dict:
    """抓取某分类排行前 pn 条（sc=1nzf 按近1年收益降序为天天基金默认口径）。"""
    board = board if board in RANK_BOARDS else "zq"
    dt = "hb" if board == "hb" else "kf"
    params = {
        "op": "ph", "dt": dt, "ft": board, "rs": "", "gs": "0", "sc": sort_by, "st": "desc",
        "sd": "", "ed": "", "qdii": "", "tabSubtype": ",,,,", "pi": 1, "pn": max(1, min(int(pn), 100)), "dx": "1",
    }
    text, _ = request_text("GET", RANK_URL, params=params, headers={"Referer": _REFERER}, expect_json=False)
    return parse_rank_text(text, board)


def build_rank_snapshot(pn: int = 40) -> dict:
    """抓取六大板块排行，供公开快照使用；单板块失败不拖垮其他板块。"""
    boards: list[dict] = []
    errors: list[str] = []
    for b in ("hb", "zq", "gp", "hh", "zs", "qdii"):
        try:
            r = fetch_rank_board(b, pn=pn)
            boards.append({"board": b, "label": r["board_label"], "total": r["total"], "items": r["items"]})
        except Exception as exc:
            errors.append(f"{b}: {str(exc)[:80]}")
    return {"boards": boards, "errors": errors}
