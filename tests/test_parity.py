"""跨语言一致性测试：Python calc_pure 与前端 domain.js 在复杂样本与历史锚点下必须一致。"""
import json
import shutil
import subprocess
from datetime import date, timedelta
from pathlib import Path

import pytest

from app.services import calc_pure as cp

ROOT = Path(__file__).resolve().parent.parent


def _build_fixture():
    today = date(2026, 12, 31)
    prices_a, prices_b, prices_usd = {}, {}, {}
    for i in range(45):
        d = today - timedelta(days=44 - i)
        if d.weekday() < 5:
            prices_a[d.isoformat()] = round(1.0 + i * 0.0025 - (0.006 if i in (20, 21) else 0.0), 6)
            prices_b[d.isoformat()] = round(1.05 + i * 0.0008, 6)
            prices_usd[d.isoformat()] = round(1.02 + i * 0.0003, 6)
    inc_map = {}
    for i in range(25):
        d = today - timedelta(days=24 - i)
        w = 0.0 if i in (10, 18) else round(0.21 + ((i % 5) - 2) * 0.012, 4)
        inc_map[d.isoformat()] = {"wanshou": w, "yield7d_pct": round(1.62 + (i % 4) * 0.03, 4)}

    return {
        "anchor_date": "2026-12-31",
        "start_date": "2026-12-01",
        "now": "2027-01-01T11:00:00",
        "accounts": [{"id": 1, "name": "账户甲", "channel_org": "渠道A"}, {"id": 2, "name": "账户乙", "channel_org": "渠道B"}],
        "instruments": [
            {"id": "fund:A001", "asset_type": "fund", "unit_kind": "nav", "name": "甲基金", "share_code": "A001", "currency": "CNY", "manager_org": "甲机构", "channel_org": "渠道A", "price_map": prices_a, "income_map": {}},
            {"id": "fund:M001", "asset_type": "money_fund", "unit_kind": "income", "name": "乙货币", "share_code": "M001", "currency": "CNY", "manager_org": "乙机构", "channel_org": "渠道B", "price_map": {}, "income_map": inc_map},
            {"id": "bocwm:B001", "asset_type": "bank_wealth", "unit_kind": "nav", "name": "丙理财", "share_code": "B001", "currency": "CNY", "manager_org": "丙理财", "channel_org": "渠道A", "price_map": prices_b, "income_map": {}},
            {"id": "bocwm:USD1", "asset_type": "bank_wealth", "unit_kind": "nav", "name": "美元份额产品", "share_code": "USD1", "currency": "USD", "manager_org": "丙理财", "channel_org": "渠道B", "price_map": prices_usd, "income_map": {}},
        ],
        "transactions": [
            {"id": 1, "account_id": 1, "instrument_id": "fund:A001", "side": "BUY", "status": "confirmed", "order_date": "2026-11-26", "confirm_date": "2026-11-26", "amount": 5010.0, "shares": 5000.0, "nav": 1.0, "net_amount": 5010.0, "is_transfer": False},
            {"id": 2, "account_id": 1, "instrument_id": "fund:A001", "side": "SELL", "status": "confirmed", "order_date": "2026-12-15", "confirm_date": "2026-12-15", "shares": 1000.0, "nav": 1.08, "net_amount": 1075.0, "is_transfer": False},
            {"id": 3, "account_id": 1, "instrument_id": "fund:A001", "side": "DIVIDEND", "status": "confirmed", "order_date": "2026-12-20", "confirm_date": "2026-12-20", "shares": 0.0, "net_amount": 66.0, "amount": 66.0, "is_transfer": False},
            {"id": 4, "account_id": 2, "instrument_id": "fund:A001", "side": "BUY", "status": "confirmed", "order_date": "2026-12-22", "confirm_date": "2026-12-22", "shares": 800.0, "nav": 1.08, "net_amount": 864.0, "amount": 864.0, "is_transfer": True},
            {"id": 5, "account_id": 2, "instrument_id": "fund:A001", "side": "BUY", "status": "pending", "order_date": "2026-12-31", "confirm_date": None, "expected_confirm_date": "2027-01-02", "amount": 3000.0, "shares": None, "net_amount": 3000.0, "is_transfer": False},
            {"id": 6, "account_id": 1, "instrument_id": "bocwm:B001", "side": "BUY", "status": "confirmed", "order_date": "2026-11-30", "confirm_date": "2026-11-30", "shares": 20000.0, "nav": 1.05, "net_amount": 21000.0, "amount": 21000.0, "is_transfer": False},
            {"id": 7, "account_id": 1, "instrument_id": "bocwm:USD1", "side": "BUY", "status": "confirmed", "order_date": "2026-11-30", "confirm_date": "2026-11-30", "shares": 1000.0, "nav": 1.02, "net_amount": 1020.0, "amount": 1020.0, "is_transfer": False},
            # 余额型流水（BUY 存入 + SELL 取出 + DIVIDEND 收益入账）
            {"id": 8, "account_id": 2, "instrument_id": "fund:M001", "side": "BUY", "status": "confirmed", "order_date": "2026-12-05", "confirm_date": "2026-12-05", "amount": 8000.0, "shares": None, "nav": None, "net_amount": 8000.0, "is_transfer": False},
            {"id": 9, "account_id": 2, "instrument_id": "fund:M001", "side": "DIVIDEND", "status": "confirmed", "order_date": "2026-12-14", "confirm_date": "2026-12-14", "amount": 45.5, "shares": None, "nav": None, "net_amount": 45.5, "is_transfer": False},
        ],
        # 只放用户手工校准快照（带不同 account_id），自动流水生成的余额不应再落在这里
        "balances": [
            {"id": 1, "instrument_id": "fund:M001", "account_id": 1, "snapshot_date": "2026-11-28", "balance": 20000.0, "flow_amount": 20000.0},
            {"id": 2, "instrument_id": "fund:M001", "account_id": 1, "snapshot_date": "2026-12-08", "balance": 20040.0, "flow_amount": 0.0},
            {"id": 3, "instrument_id": "fund:M001", "account_id": 1, "snapshot_date": "2026-12-16", "balance": 23060.0, "flow_amount": 3000.0},
            {"id": 4, "instrument_id": "fund:M001", "account_id": 1, "snapshot_date": "2026-12-22", "balance": 23100.0, "flow_amount": 0.0},
        ],
        "quotas": [
            {"id": 1, "instrument_id": "bocwm:B001", "channel": "渠道A", "status": "available", "quota_amount": 50000.0, "captured_at": "2027-01-01T10:55:00", "ttl_minutes": 60},
            {"id": 2, "instrument_id": "bocwm:B001", "channel": "渠道B", "status": "available", "quota_amount": 50000.0, "captured_at": "2027-01-01T06:00:00", "ttl_minutes": 60},
        ],
        "rules": [
            {"id": 1, "name": "挂0规则", "enabled": True, "metric": "zero_days_7d", "operator": "gte", "threshold": 1, "instrument_id": "fund:M001"},
            {"id": 2, "name": "额度规则", "enabled": True, "metric": "quota_status_ok", "operator": "eq", "threshold": 0, "instrument_id": "bocwm:B001"},
        ],
    }


NODE_RUNNER = r"""
const fs = require('fs');
const Domain = require(process.argv[2]);
const baseData = JSON.parse(fs.readFileSync(process.argv[3], 'utf-8'));
function runFor(anchor, start) {
  const data = JSON.parse(JSON.stringify(baseData));
  data.anchor_date = anchor; data.start_date = start;
  const pres = Domain.computePortfolio(data);
  const metrics = {};
  data.instruments.forEach(i => { metrics[i.id] = Domain.computeInstrumentMetrics(i, data.anchor_date); });
  const rules = Domain.evaluateRules(data, pres, data.now);
  return { pres, metrics, rules };
}
console.log(JSON.stringify({
  full: runFor(baseData.anchor_date, baseData.start_date),
  mid: runFor('2026-12-12', '2026-12-01')
}));
"""


def test_python_js_domain_parity():
    import tempfile
    node = shutil.which("node")
    if not node:
        pytest.skip("Node 不可用，跳过跨语言一致性测试")
    fixture = _build_fixture()
    tmpdir = Path(tempfile.mkdtemp(prefix="navpulse_parity_"))
    try:
        (tmpdir / "in.json").write_text(json.dumps(fixture, ensure_ascii=False), encoding="utf-8")
        (tmpdir / "run.js").write_text(NODE_RUNNER, encoding="utf-8")
        proc = subprocess.run([node, str(tmpdir / "run.js"), str(ROOT / "frontend" / "js" / "domain.js"), str(tmpdir / "in.json")], capture_output=True, text=True, encoding="utf-8", timeout=30)
        assert proc.returncode == 0, f"Node 执行失败: {proc.stderr}"
        js_out = json.loads(proc.stdout)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    for label, anchor, start in (("full", "2026-12-31", "2026-12-01"), ("mid_hist_anchor", "2026-12-12", "2026-12-01")):
        js = js_out["full" if label == "full" else "mid"]
        data = json.loads(json.dumps(fixture))
        data["anchor_date"] = anchor
        data["start_date"] = start
        py_pres = cp.compute_portfolio(data)

        for k in ("confirmed_market_value", "in_transit", "total_assets", "cost_total", "float_pnl", "realized_pnl", "dividend_income", "total_pnl", "net_invested", "period_gain", "period_external_flow"):
            assert abs(py_pres["totals"][k] - js["pres"]["totals"][k]) < 0.04, f"[{label}] totals.{k} 不一致: py={py_pres['totals'][k]} js={js['pres']['totals'][k]}"
        for k in ("period_dietz_pct", "period_xirr_pct"):
            pv, jv = py_pres["totals"][k], js["pres"]["totals"][k]
            assert (pv is None and jv is None) or abs(pv - jv) < 0.05, f"[{label}] {k} 不一致: {pv} vs {jv}"
        assert abs(py_pres["totals"]["reconcile_diff"]) < 0.02, f"[{label}] py reconcile_diff {py_pres['totals']['reconcile_diff']}"
        assert abs(js["pres"]["totals"]["reconcile_diff"]) < 0.02, f"[{label}] js reconcile_diff {js['pres']['totals']['reconcile_diff']}"

        # 美元不与人民币混算，other_currencies 单列对比
        py_other = {x["currency"]: x["market_value"] for x in py_pres["totals"].get("other_currencies", [])}
        js_other = {x["currency"]: x["market_value"] for x in js["pres"]["totals"].get("other_currencies", [])}
        assert set(py_other) == set(js_other), f"[{label}] other_currencies 币种不一致 {py_other} vs {js_other}"
        for ccy in py_other:
            assert abs(py_other[ccy] - js_other[ccy]) < 0.04

        py_pos = {p["key"]: p for p in py_pres["positions"]}
        js_pos = {p["key"]: p for p in js["pres"]["positions"]}
        assert set(py_pos.keys()) == set(js_pos.keys()), f"[{label}] 持仓分组不一致"
        for key, pp in py_pos.items():
            jp = js_pos[key]
            for f in ("shares", "market_value", "cost_total", "float_pnl", "realized_pnl", "period_gain", "period_external_flow", "latest_gain"):
                assert abs(pp[f] - jp[f]) < 0.04, f"[{label}] position {key}.{f}: {pp[f]} vs {jp[f]}"
            for f in ("xirr_pct", "period_xirr_pct"):
                assert (pp[f] is None and jp[f] is None) or abs(pp[f] - jp[f]) < 0.06, f"[{label}] {key}.{f}: {pp[f]} vs {jp[f]}"
            # 两边自身的每日展示收益之和都与区间收益对齐
            assert abs(sum(s["gain"] for s in pp["series"]) - round(pp["period_gain"], 2)) < 0.02, f"[{label}] py {key} 日收益求和不对齐"
            assert abs(sum(s["gain"] for s in jp["series"]) - round(jp["period_gain"], 2)) < 0.02, f"[{label}] js {key} 日收益求和不对齐"
            assert len(pp["series"]) == len(jp["series"]), f"[{label}] {key} series 长度不一致"

        pys = py_pres["yesterday_summary"]
        jss = js["pres"]["yesterday_summary"]
        assert pys["expected_date"] == jss["expected_date"]
        assert pys["updated_count"] == jss["updated_count"] and pys["stale_count"] == jss["stale_count"] and pys["total_count"] == jss["total_count"]
        assert abs(pys["yesterday_settled_gain"] - jss["yesterday_settled_gain"]) < 0.04, f"[{label}] yesterday_settled_gain 不一致"
        assert abs(pys["latest_gain_total"] - jss["latest_gain_total"]) < 0.04
        assert [(x["key"], x["val_date"], x["is_updated_to_yesterday"]) for x in pys["items"]] == [(x["key"], x["val_date"], x["is_updated_to_yesterday"]) for x in jss["items"]]

        py_rules = cp.evaluate_rules(data, py_pres)
        assert len(py_rules) == len(js["rules"]), f"[{label}] rules 数量不一致 py={len(py_rules)} js={len(js['rules'])}"
