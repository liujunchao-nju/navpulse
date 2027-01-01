"""万份收益自动复利计息与昨日收益汇总（yesterday_summary）专项测试。"""
from datetime import date
from app.services import calc_pure as cp


def _case(with_snapshot=False):
    # anchor = 2026-12-31（周四），2026-12-30 买入确认 10,000 元（T+1 起息，12-30 当天不计息）
    income_map = {
        "2026-12-30": {"wanshou": 0.40, "yield7d_pct": 1.4},
        "2026-12-31": {"wanshou": 0.50, "yield7d_pct": 1.5},
    }
    bals = [{"id": 1, "instrument_id": "cmb:7007", "account_id": 1, "snapshot_date": "2026-12-31", "balance": 10003.0, "flow_amount": 0.0}] if with_snapshot else []
    return {
        "anchor_date": "2026-12-31",
        "start_date": "2026-12-01",
        "accounts": [{"id": 1, "name": "招行", "channel_org": "招商银行"}],
        "instruments": [{
            "id": "cmb:7007", "asset_type": "bank_wealth", "unit_kind": "income", "name": "招银朝招金7007",
            "currency": "CNY", "price_map": {}, "income_map": income_map,
        }],
        "transactions": [
            {"id": 1, "account_id": 1, "instrument_id": "cmb:7007", "side": "BUY", "status": "confirmed",
             "order_date": "2026-12-29", "confirm_date": "2026-12-30", "amount": 10000.0, "net_amount": 10000.0, "is_transfer": False},
        ],
        "balances": bals,
    }


def test_income_yesterday_gain_estimate_keeps_ledger_exact():
    res = cp.compute_portfolio(_case(False))
    p = res["positions"][0]
    # 账本市值严格等于录入的净本金 10,000（不偷偷滚息虚增对账），但昨日收益按万份收益自动估算为 0.50 元
    assert abs(p["market_value"] - 10000.0) < 1e-6
    assert abs(p["latest_gain"] - 0.50) < 1e-6
    assert p["latest_gain_date"] == "2026-12-31"
    assert abs(res["totals"]["reconcile_diff"]) < 1e-6

    ys = res["yesterday_summary"]
    assert ys["expected_date"] == "2026-12-30"  # anchor 2026-12-31 的前一天
    assert ys["total_count"] == 1 and ys["updated_count"] == 1 and ys["stale_count"] == 0
    assert abs(ys["yesterday_settled_gain"] - 0.50) < 1e-6


def test_manual_snapshot_keeps_balance_exact():
    res = cp.compute_portfolio(_case(True))
    p = res["positions"][0]
    assert abs(p["market_value"] - 10003.0) < 1e-6
    assert abs(res["totals"]["reconcile_diff"]) < 1e-6
    assert p["price_date"] == "2026-12-31"


def test_nav_position_yesterday_gain_from_nav_diff():
    data = {
        "anchor_date": "2026-12-31", "start_date": "2026-12-20",
        "accounts": [{"id": 1, "name": "工行", "channel_org": "工商银行"}],
        "instruments": [{
            "id": "icbc:23G2000E", "asset_type": "bank_wealth", "unit_kind": "nav", "name": "工银天天鑫添益",
            "currency": "CNY", "price_map": {"2026-12-29": 1.0600, "2026-12-30": 1.0608, "2026-12-31": 1.0618}, "income_map": {},
        }],
        "transactions": [
            {"id": 1, "account_id": 1, "instrument_id": "icbc:23G2000E", "side": "BUY", "status": "confirmed",
             "order_date": "2026-12-28", "confirm_date": "2026-12-28", "shares": 10000.0, "amount": 10600.0, "nav": 1.06, "net_amount": 10600.0},
        ],
        "balances": [],
    }
    res = cp.compute_portfolio(data)
    ys = res["yesterday_summary"]
    # (1.0618 - 1.0608) * 10000 = 10.0 元
    assert abs(ys["latest_gain_total"] - 10.0) < 1e-6
    assert ys["updated_count"] == 1  # val_date 2026-12-31 >= expected 2026-12-30
