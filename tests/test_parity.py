"""跨语言一致性测试：Python calc_pure 与前端 domain.js 必须给出同一账本结果。"""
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
    prices_a = {}
    for i in range(40):
        d = today - timedelta(days=39 - i)
        if d.weekday() < 5:
            prices_a[d.isoformat()] = round(1.0 + i * 0.0025 - (0.006 if i in (20, 21) else 0.0), 6)
    prices_b = {}
    for i in range(40):
        d = today - timedelta(days=39 - i)
        if d.weekday() < 5:
            prices_b[d.isoformat()] = round(1.05 + i * 0.0008, 6)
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
            {"id": "fund:A001", "asset_type": "fund", "unit_kind": "nav", "name": "甲基金", "share_code": "A001", "fund_code": "A001", "manager_org": "甲机构", "channel_org": "渠道A", "price_map": prices_a, "income_map": {}},
            {"id": "fund:M001", "asset_type": "money_fund", "unit_kind": "income", "name": "乙货币", "share_code": "M001", "fund_code": "M001", "manager_org": "乙机构", "channel_org": "渠道B", "price_map": {}, "income_map": inc_map},
            {"id": "bocwm:B001", "asset_type": "bank_wealth", "unit_kind": "nav", "name": "丙理财", "share_code": "B001", "manager_org": "丙理财", "channel_org": "渠道A", "price_map": prices_b, "income_map": {}},
        ],
        "transactions": [
            {"id": 1, "account_id": 1, "instrument_id": "fund:A001", "side": "BUY", "status": "confirmed", "order_date": "2026-11-26", "confirm_date": "2026-11-26", "shares": 5000.0, "nav": 1.0, "net_amount": 5010.0, "is_transfer": False},
            {"id": 2, "account_id": 1, "instrument_id": "fund:A001", "side": "SELL", "status": "confirmed", "order_date": "2026-12-15", "confirm_date": "2026-12-15", "shares": 1000.0, "nav": 1.08, "net_amount": 1075.0, "is_transfer": False},
            {"id": 3, "account_id": 1, "instrument_id": "fund:A001", "side": "DIVIDEND", "status": "confirmed", "order_date": "2026-12-20", "confirm_date": "2026-12-20", "shares": 0.0, "net_amount": 66.0, "is_transfer": False},
            {"id": 4, "account_id": 2, "instrument_id": "fund:A001", "side": "BUY", "status": "confirmed", "order_date": "2026-12-22", "confirm_date": "2026-12-22", "shares": 800.0, "nav": 1.08, "net_amount": 864.0, "is_transfer": True},
            {"id": 5, "account_id": 2, "instrument_id": "fund:A001", "side": "BUY", "status": "pending", "order_date": "2026-12-31", "confirm_date": None, "expected_confirm_date": "2027-01-02", "amount": 3000.0, "shares": None, "net_amount": 3000.0, "is_transfer": False},
            {"id": 6, "account_id": 1, "instrument_id": "bocwm:B001", "side": "BUY", "status": "confirmed", "order_date": "2026-11-30", "confirm_date": "2026-11-30", "shares": 20000.0, "nav": 1.05, "net_amount": 21000.0, "is_transfer": False},
        ],
        "balances": [
            {"instrument_id": "fund:M001", "account_id": 1, "snapshot_date": "2026-11-28", "balance": 20000.0, "flow_amount": 20000.0},
            {"instrument_id": "fund:M001", "account_id": 1, "snapshot_date": "2026-12-08", "balance": 20040.0, "flow_amount": 0.0},
            {"instrument_id": "fund:M001", "account_id": 1, "snapshot_date": "2026-12-16", "balance": 23060.0, "flow_amount": 3000.0},
        ],
        "quotas": [
            {"id": 1, "instrument_id": "bocwm:B001", "channel": "渠道A", "status": "available", "quota_amount": 50000.0, "captured_at": "2027-01-01T10:55:00", "ttl_minutes": 60},
            {"id": 2, "instrument_id": "bocwm:B001", "channel": "渠道B", "status": "available", "quota_amount": 50000.0, "captured_at": "2027-01-01T06:00:00", "ttl_minutes": 60},
        ],
        "rules": [
            {"id": 1, "name": "挂0规则", "enabled": True, "metric": "zero_days_7d", "operator": "gte", "threshold": 1, "instrument_id": "fund:M001"},
            {"id": 2, "name": "额度规则", "enabled": True, "metric": "quota_status_ok", "operator": "eq", "threshold": 1, "instrument_id": "bocwm:B001"},
        ],
    }


NODE_RUNNER = r"""
const fs = require('fs');
const Domain = require(process.argv[2]);
const data = JSON.parse(fs.readFileSync(process.argv[3], 'utf-8'));
const pres = Domain.computePortfolio(data);
const metrics = {};
data.instruments.forEach(i => { metrics[i.id] = Domain.computeInstrumentMetrics(i, data.anchor_date); });
const rules = Domain.evaluateRules(data, pres, data.now);
console.log(JSON.stringify({ pres, metrics, rules }));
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
        js = json.loads(proc.stdout)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    py_pres = cp.compute_portfolio(fixture)
    py_metrics = {i["id"]: cp.compute_instrument_metrics(i, date(2026, 12, 31)) for i in fixture["instruments"]}
    py_rules = cp.evaluate_rules(fixture, py_pres)

    # 组合层 totals 核心值逐项对比（容许分位四舍五入误差 0.03）
    for k in ("confirmed_market_value", "in_transit", "total_assets", "cost_total", "float_pnl", "realized_pnl", "dividend_income", "total_pnl", "net_invested", "period_gain"):
        assert abs(py_pres["totals"][k] - js["pres"]["totals"][k]) < 0.03, f"totals.{k} 不一致: py={py_pres['totals'][k]} js={js['pres']['totals'][k]}"
    for k in ("period_dietz_pct", "period_xirr_pct"):
        pv, jv = py_pres["totals"][k], js["pres"]["totals"][k]
        assert (pv is None and jv is None) or abs(pv - jv) < 0.03, f"{k} 不一致: {pv} vs {jv}"
    assert abs(py_pres["totals"]["reconcile_diff"]) < 0.01

    py_pos = {p["key"]: p for p in py_pres["positions"]}
    js_pos = {p["key"]: p for p in js["pres"]["positions"]}
    assert set(py_pos.keys()) == set(js_pos.keys())
    for key, pp in py_pos.items():
        jp = js_pos[key]
        for f in ("shares", "market_value", "cost_total", "float_pnl", "realized_pnl", "dividend_income", "total_pnl"):
            assert abs(pp[f] - jp[f]) < 0.03, f"position {key}.{f}: {pp[f]} vs {jp[f]}"

    for iid in py_metrics:
        for mk in ("wanshou", "yield7d_pct", "avg7_wanshou", "calc_yield7d_compound_pct", "wanshou_avg7_chg_pct", "drawdown_60d_pct", "zero_days_7d", "zero_days_month"):
            pv, jv = py_metrics[iid].get(mk), js["metrics"][iid].get(mk)
            if pv is None or jv is None:
                assert pv is jv or (pv is None and jv is None), f"metrics {iid}.{mk} None 不一致: {pv} vs {jv}"
            elif isinstance(pv, (int, float)):
                assert abs(pv - jv) < 0.02, f"metrics {iid}.{mk}: {pv} vs {jv}"

    # 两条规则：只有新鲜渠道的额度触发 + 挂0规则触发（Python rule instrument_id 需为 provider_key）
    assert len(py_rules) == len(js["rules"]) == 2, f"rules 数量不一致 py={py_rules} js={js['rules']}"
