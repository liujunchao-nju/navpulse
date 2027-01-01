"""quant_core 单元测试：仅使用 Python 标准库 unittest。"""

import datetime
import math
import unittest
from datetime import date

from quant_core import (
    accrued_interest,
    add_trading_days,
    compound_annualized_pct,
    max_drawdown_pct,
    modified_dietz,
    month_zero_and_negative_days,
    replay_positions,
    simple_annualized_pct,
    wanshou_to_7d_annualized_pct,
    xirr,
)


class TestXirr(unittest.TestCase):
    def test_simple_positive_return_decimal_scale(self):
        res = xirr([(date(2026, 1, 1), -10000.0), (date(2026, 12, 31), 10300.0)])
        self.assertIsNotNone(res)
        expected = (10300.0 / 10000.0) ** (365.0 / 364) - 1.0
        self.assertTrue(math.isclose(res, expected, rel_tol=1e-9))
        self.assertAlmostEqual(res, 0.03, delta=0.001)
        self.assertLess(res, 1.0)  # 小数口径而非百分数口径

    def test_negative_return(self):
        res = xirr([(date(2025, 1, 1), -10000.0), (date(2026, 1, 1), 9000.0)])
        self.assertIsNotNone(res)
        self.assertTrue(math.isclose(res, -0.1, rel_tol=1e-9))

    def test_missing_sign_direction_returns_none(self):
        self.assertIsNone(xirr([]))
        self.assertIsNone(xirr([(date(2026, 1, 1), -1000.0)]))
        self.assertIsNone(
            xirr([(date(2026, 1, 1), -1000.0), (date(2026, 6, 1), -200.0), (date(2026, 7, 1), 0.0)])
        )
        self.assertIsNone(
            xirr([(date(2026, 1, 1), 1000.0), (date(2026, 6, 1), 200.0)])
        )

    def test_cross_year_and_multiple_interim_flows(self):
        cf = [
            (date(2024, 1, 1), -10000.0),
            (date(2024, 7, 1), -5000.0),
            (date(2025, 1, 1), 300.0),
            (date(2026, 1, 1), 18000.0),
        ]
        res = xirr(cf)
        self.assertIsNotNone(res)
        self.assertGreater(res, 0.0)
        t0 = min(d for d, _ in cf)
        npv_val = sum(c / ((1.0 + res) ** ((d - t0).days / 365.0)) for d, c in cf)
        self.assertAlmostEqual(npv_val, 0.0, delta=1e-5)

        # 跨年（含闰年天数）单笔期末估值精确口径
        c2 = [(date(2023, 1, 1), -10000.0), (date(2025, 1, 1), 11025.0)]
        r2 = xirr(c2)
        days = (date(2025, 1, 1) - date(2023, 1, 1)).days
        expected2 = (11025.0 / 10000.0) ** (365.0 / days) - 1.0
        self.assertIsNotNone(r2)
        self.assertTrue(math.isclose(r2, expected2, rel_tol=1e-9))

    def test_same_day_cashflows(self):
        self.assertEqual(xirr([(date(2026, 1, 1), -10000.0), (date(2026, 1, 1), 10000.0)]), 0.0)
        self.assertIsNone(xirr([(date(2026, 1, 1), -100.0), (date(2026, 1, 1), 50.0)]))
        self.assertIsNone(xirr([(date(2026, 1, 1), -100.0), (date(2026, 1, 1), -200.0)]))
        self.assertIsNone(xirr([(date(2026, 1, 1), 100.0), (date(2026, 1, 1), 200.0)]))

    def test_extreme_values_never_raise_overflow_or_zero_division(self):
        # 超长时间跨度在接近 -1 处会产生 exp 溢出，应安全跳过并返回 None 或有效根
        res = xirr([(date(1000, 1, 1), -1.0), (date(3000, 1, 1), 1.0)])
        self.assertTrue(res is None or (isinstance(res, float) and math.isfinite(res) and res > -1.0))
        # 极短周期超高倍数超出扫描上限时返回 None 且不抛异常
        res2 = xirr([(date(2026, 1, 1), -1e-300), (date(2026, 1, 2), 1e300)])
        self.assertTrue(res2 is None or (isinstance(res2, float) and math.isfinite(res2)))


class TestModifiedDietz(unittest.TestCase):
    def test_no_flows(self):
        r = modified_dietz(10000.0, 10500.0, [], 30)
        self.assertIsNotNone(r)
        self.assertTrue(math.isclose(r, 0.05, rel_tol=1e-12))

    def test_mid_period_subscription_and_redemption_weights(self):
        start, end, days = 10000.0, 12300.0, 100
        flows = [(25, 2000.0), (80, -1000.0)]  # 申购与赎回混合
        # w = 0.75 与 0.20；sum(flow) = 1000；denom = 10000 + 1500 - 200 = 11300
        expected = (12300.0 - 10000.0 - 1000.0) / 11300.0
        r = modified_dietz(start, end, flows, days)
        self.assertIsNotNone(r)
        self.assertTrue(math.isclose(r, expected, rel_tol=1e-12))

    def test_weight_boundaries_and_day_clipping(self):
        start, days = 10000.0, 30
        # 期初当天权重为 1（分母 11000），期末当天权重为 0（分母 10000）；分子均为 11200-10000-1000=200
        r_start = modified_dietz(start, 11200.0, [(0, 1000.0)], days)
        r_end = modified_dietz(start, 11200.0, [(days, 1000.0)], days)
        self.assertTrue(math.isclose(r_start, 200.0 / 11000.0, rel_tol=1e-12))
        self.assertTrue(math.isclose(r_end, 200.0 / 10000.0, rel_tol=1e-12))
        self.assertGreater(r_end, r_start)

        # 越界天数裁剪到 [0, period_days]
        r_clip = modified_dietz(start, 11800.0, [(-10, 1000.0), (days + 99, 500.0)], days)
        r_bound = modified_dietz(start, 11800.0, [(0, 1000.0), (days, 500.0)], days)
        self.assertTrue(math.isclose(r_clip, r_bound, rel_tol=1e-12))

    def test_nonpositive_period_and_denominator_return_none(self):
        self.assertIsNone(modified_dietz(1000.0, 1100.0, [], 0))
        self.assertIsNone(modified_dietz(1000.0, 1100.0, [], -10))
        self.assertIsNone(modified_dietz(1000.0, 1100.0, [(0, -1000.0)], 30))
        self.assertIsNone(modified_dietz(1000.0, 1100.0, [(0, -2000.0)], 30))

    def test_annualize_true_and_loss_beyond_100_pct(self):
        # 30 天收益 1%，复利年化口径为小数
        r_ann = modified_dietz(10000.0, 10100.0, [], 30, annualize=True)
        self.assertIsNotNone(r_ann)
        self.assertTrue(math.isclose(r_ann, 1.01 ** (365.0 / 30) - 1.0, rel_tol=1e-12))

        # end_value 为负导致 R <= -1，annualize=True 返回 -1.0，False 返回原始 R
        flows = [(0, -500.0)]
        self.assertTrue(math.isclose(modified_dietz(1000.0, -100.0, flows, 100), -1.2, rel_tol=1e-12))
        self.assertEqual(modified_dietz(1000.0, -100.0, flows, 100, annualize=True), -1.0)


class TestWanshou7d(unittest.TestCase):
    def test_compound_formula(self):
        ws = [0.8, 0.85, 0.9, 0.88, 0.92, 0.87, 0.91]
        res = wanshou_to_7d_annualized_pct(ws)
        expected = (math.prod(1.0 + w / 10000.0 for w in ws) ** (365.0 / 7.0) - 1.0) * 100.0
        self.assertTrue(math.isclose(res, expected, rel_tol=1e-12))
        self.assertGreater(res, 2.0)
        self.assertLess(res, 5.0)  # 百分数数值（如约 3.2 而非 0.032）

    def test_all_zero_and_constant_wanshou(self):
        self.assertEqual(wanshou_to_7d_annualized_pct([0.0] * 7), 0.0)
        w = 1.2345
        expected = ((1.0 + w / 10000.0) ** 365.0 - 1.0) * 100.0
        self.assertTrue(math.isclose(wanshou_to_7d_annualized_pct([w] * 7), expected, rel_tol=1e-12))

    def test_invalid_length_and_nonpositive_base_raise_value_error(self):
        for bad in ([0.5] * 6, [0.5] * 8, []):
            with self.assertRaises(ValueError):
                wanshou_to_7d_annualized_pct(bad)
        for bad_w in (-10000.0, -10001.0):
            with self.assertRaises(ValueError):
                wanshou_to_7d_annualized_pct([0.5, 0.5, bad_w, 0.5, 0.5, 0.5, 0.5])


class TestSimpleAnnualizedPct(unittest.TestCase):
    def test_normal_and_custom_basis(self):
        res = simple_annualized_pct(1.0, 1.02, 180)
        self.assertTrue(math.isclose(res, 0.02 / 180 * 365 * 100.0, rel_tol=1e-12))
        res360 = simple_annualized_pct(1.0, 1.02, 180, basis=360)
        self.assertTrue(math.isclose(res360, 0.02 / 180 * 360 * 100.0, rel_tol=1e-12))
        neg = simple_annualized_pct(1.0, 0.98, 365)
        self.assertTrue(math.isclose(neg, -2.0, rel_tol=1e-12))  # 百分数数值

    def test_nonpositive_params_return_none(self):
        self.assertIsNone(simple_annualized_pct(0.0, 1.02, 180))
        self.assertIsNone(simple_annualized_pct(-1.0, 1.02, 180))
        self.assertIsNone(simple_annualized_pct(1.0, 1.02, 0))
        self.assertIsNone(simple_annualized_pct(1.0, 1.02, -5))
        self.assertIsNone(simple_annualized_pct(1.0, 1.02, 180, basis=0))
        self.assertIsNone(simple_annualized_pct(1.0, 1.02, 180, basis=-365))


class TestCompoundAnnualizedPct(unittest.TestCase):
    def test_normal_and_custom_basis(self):
        self.assertTrue(math.isclose(compound_annualized_pct(1.0, 1.1, 365), 10.0, rel_tol=1e-12))
        self.assertTrue(math.isclose(compound_annualized_pct(1.0, 2.0, 365), 100.0, rel_tol=1e-12))
        expected = (1.05 ** (360.0 / 180) - 1.0) * 100.0
        self.assertTrue(
            math.isclose(compound_annualized_pct(1.0, 1.05, 180, basis=360), expected, rel_tol=1e-12)
        )

    def test_nonpositive_params_or_ratio_return_none(self):
        self.assertIsNone(compound_annualized_pct(0.0, 1.1, 365))
        self.assertIsNone(compound_annualized_pct(-1.0, 1.1, 365))
        self.assertIsNone(compound_annualized_pct(1.0, 0.0, 365))
        self.assertIsNone(compound_annualized_pct(1.0, -2.0, 365))
        self.assertIsNone(compound_annualized_pct(1.0, 1.1, 0))
        self.assertIsNone(compound_annualized_pct(1.0, 1.1, -30))
        self.assertIsNone(compound_annualized_pct(1.0, 1.1, 365, basis=0))


class TestAccruedInterest(unittest.TestCase):
    def test_simple_interest_360_vs_365(self):
        i360 = accrued_interest(100000.0, 3.65, 30, basis=360)
        i365 = accrued_interest(100000.0, 3.65, 30, basis=365)
        self.assertTrue(math.isclose(i360, 100000.0 * 0.0365 * 30 / 360, rel_tol=1e-12))
        self.assertTrue(math.isclose(i365, 100000.0 * 0.0365 * 30 / 365, rel_tol=1e-12))
        self.assertGreater(i360, i365)
        self.assertEqual(accrued_interest(100000.0, 3.65, 0), 0.0)
        self.assertEqual(accrued_interest(0.0, 3.65, 30), 0.0)

    def test_daily_compound_interest(self):
        res = accrued_interest(10000.0, 3.6, 10, basis=360, compound=True)
        expected = 10000.0 * ((1.0 + 0.036 / 360) ** 10 - 1.0)
        self.assertTrue(math.isclose(res, expected, rel_tol=1e-12))
        simple = accrued_interest(10000.0, 3.6, 10, basis=360, compound=False)
        self.assertGreater(res, simple)
        self.assertEqual(accrued_interest(10000.0, 3.6, 0, compound=True), 0.0)

    def test_invalid_params_raise_value_error(self):
        with self.assertRaises(ValueError):
            accrued_interest(1000.0, 3.0, -1)
        with self.assertRaises(ValueError):
            accrued_interest(-0.01, 3.0, 10)
        with self.assertRaises(ValueError):
            accrued_interest(1000.0, 3.0, 10, basis=0)
        with self.assertRaises(ValueError):
            accrued_interest(1000.0, 3.0, 10, basis=-360, compound=True)


class TestMaxDrawdownPct(unittest.TestCase):
    def test_drawdown_unsorted_input_returns_nonpositive_pct(self):
        points = [
            (date(2026, 1, 4), 1.1),
            (date(2026, 1, 1), 1.0),
            (date(2026, 1, 5), 1.0),
            (date(2026, 1, 2), 1.2),
            (date(2026, 1, 3), 0.9),  # 相对峰值 1.2 回撤 -25%
        ]
        dd = max_drawdown_pct(points)
        self.assertTrue(math.isclose(dd, -25.0, rel_tol=1e-12))
        self.assertLessEqual(dd, 0.0)

    def test_no_drawdown_empty_and_single(self):
        self.assertEqual(max_drawdown_pct([]), 0.0)
        self.assertEqual(max_drawdown_pct([(date(2026, 1, 1), 1.0)]), 0.0)
        up = [(date(2026, 1, 1), 1.0), (date(2026, 1, 2), 1.01), (date(2026, 1, 3), 1.05)]
        self.assertEqual(max_drawdown_pct(up), 0.0)

    def test_skips_none_nan_and_nonpositive_nav(self):
        points = [
            (date(2026, 1, 1), 2.0),
            (date(2026, 1, 2), 0.0),   # 非正净值跳过，不应产生 -100% 回撤
            (date(2026, 1, 3), -5.0),  # 负值跳过
            (date(2026, 1, 4), float("nan")),
            (date(2026, 1, 5), None),
            (date(2026, 1, 6), 1.5),   # 相对 2.0 回撤 -25%
        ]
        self.assertTrue(math.isclose(max_drawdown_pct(points), -25.0, rel_tol=1e-12))
        only_bad = [(date(2026, 1, 1), 0.0), (date(2026, 1, 2), float("nan")), (date(2026, 1, 3), None)]
        self.assertEqual(max_drawdown_pct(only_bad), 0.0)


class TestMonthZeroAndNegativeDays(unittest.TestCase):
    def test_counts_zero_and_negative_with_threshold(self):
        points = [
            (date(2026, 3, 1), 0.0),        # 挂0
            (date(2026, 3, 2), 1e-13),      # 挂0
            (date(2026, 3, 3), -1e-13),     # 挂0（绝对值 < 1e-12）
            (date(2026, 3, 4), -5e-13),     # 挂0且不计入负收益
            (date(2026, 3, 5), -0.0123),    # 负收益
            (date(2026, 3, 6), -2.0),       # 负收益
            (date(2026, 3, 7), 0.5),        # 正收益忽略
            (date(2026, 3, 8), 1.2),        # 正收益忽略
        ]
        self.assertEqual(month_zero_and_negative_days(points, "2026-03"), (4, 2))
        self.assertEqual(
            month_zero_and_negative_days(points, "2026-03", value_key_is_return=False), (4, 2)
        )

    def test_cross_month_filter_and_leap_february(self):
        points = [
            (date(2026, 1, 31), 0.0),
            (date(2026, 2, 1), 0.0),
            (date(2024, 2, 29), 0.0),
            (date(2024, 2, 28), -1.5),
            (date(2024, 3, 1), 0.0),
            (date(2024, 3, 2), -3.0),
        ]
        self.assertEqual(month_zero_and_negative_days(points, "2026-02"), (1, 0))
        self.assertEqual(month_zero_and_negative_days(points, "2024-02"), (1, 1))
        self.assertEqual(month_zero_and_negative_days(points, "2024-03"), (1, 1))

    def test_invalid_month_format_raises_value_error(self):
        for bad in ("2026-13", "2026-00", "2026-1", "26-01", "2026/01", "2026-01-01", "abcd-ef", ""):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    month_zero_and_negative_days([], bad)


class TestAddTradingDays(unittest.TestCase):
    def test_n_zero_returns_start_even_on_nontrading_day(self):
        sat = date(2026, 1, 3)  # 周六
        hol = {date(2026, 1, 5)}  # 周一节假日
        self.assertEqual(add_trading_days(sat, 0, hol), sat)
        self.assertEqual(add_trading_days(date(2026, 1, 5), 0, hol), date(2026, 1, 5))
        self.assertEqual(add_trading_days(date(2026, 1, 6), 0), date(2026, 1, 6))

    def test_forward_across_weekend_and_holiday(self):
        fri = date(2026, 1, 2)  # 周五
        self.assertEqual(add_trading_days(fri, 1), date(2026, 1, 5))  # 下周一
        self.assertEqual(add_trading_days(fri, 3), date(2026, 1, 7))  # 下周三

        hol = {date(2026, 1, 5), date(2026, 1, 6)}  # 周一、周二休市
        self.assertEqual(add_trading_days(fri, 1, hol), date(2026, 1, 7))  # 周三

    def test_backward_across_weekend_and_holiday(self):
        mon = date(2026, 1, 5)  # 周一
        self.assertEqual(add_trading_days(mon, -1), date(2026, 1, 2))  # 上周五

        tue = date(2026, 1, 6)  # 周二
        hol = {date(2026, 1, 5)}
        self.assertEqual(add_trading_days(tue, -1, hol), date(2026, 1, 2))  # 跳过周一节假日到上周五
        self.assertEqual(add_trading_days(tue, -2, hol), date(2026, 1, 1))  # 周四

    def test_symmetry_roundtrip_for_trading_day(self):
        start = date(2025, 12, 29)
        hol = {date(2026, 1, 1), date(2026, 1, 2), date(2026, 1, 19)}
        forward = add_trading_days(start, 10, hol)
        self.assertEqual(add_trading_days(forward, -10, hol), start)
        # holidays=None 与空集合等价
        self.assertEqual(add_trading_days(start, 5, None), add_trading_days(start, 5, set()))


class TestReplayPositions(unittest.TestCase):
    def test_multi_asset_and_partial_sell_weighted_cost(self):
        trades = [
            {"id": "a1", "asset_id": "A", "side": "BUY", "confirm_date": date(2026, 1, 1), "shares": 100.0, "net_amount": 1100.0},
            {"id": "b1", "asset_id": 101, "side": "BUY", "confirm_date": date(2026, 1, 1), "shares": 200.0, "net_amount": 500.0},
            {"id": "a2", "asset_id": "A", "side": "BUY", "confirm_date": date(2026, 1, 2), "shares": 100.0, "net_amount": 1300.0},
            {"id": "a3", "asset_id": "A", "side": "SELL", "confirm_date": date(2026, 1, 3), "shares": 80.0, "net_amount": 1100.0},
            {"id": "b2", "asset_id": 101, "side": "SELL", "confirm_date": date(2026, 1, 4), "shares": 50.0, "net_amount": 160.0},
        ]
        pos = replay_positions(trades)
        self.assertEqual(set(pos.keys()), {"A", 101})

        pa = pos["A"]
        self.assertTrue(math.isclose(pa["shares"], 120.0, rel_tol=1e-9))
        self.assertTrue(math.isclose(pa["cost_total"], 1440.0, rel_tol=1e-9))
        self.assertTrue(math.isclose(pa["avg_cost"], 12.0, rel_tol=1e-9))
        self.assertTrue(math.isclose(pa["realized_pnl"], 140.0, rel_tol=1e-9))
        self.assertEqual(pa["dividend_income"], 0.0)

        pb = pos[101]
        self.assertTrue(math.isclose(pb["shares"], 150.0, rel_tol=1e-9))
        self.assertTrue(math.isclose(pb["avg_cost"], 2.5, rel_tol=1e-9))
        self.assertTrue(math.isclose(pb["realized_pnl"], 160.0 - 2.5 * 50.0, rel_tol=1e-9))

    def test_full_liquidation_and_float_residual_cleanup(self):
        # 0.1 + 0.2 = 0.30000000000000004，卖出 0.3 后极小残差被清零
        trades = [
            {"id": 1, "asset_id": "F", "side": "BUY", "confirm_date": "2026-01-01", "shares": 0.1, "net_amount": 1.0},
            {"id": 2, "asset_id": "F", "side": "BUY", "confirm_date": "2026-01-02", "shares": 0.2, "net_amount": 2.0},
            {"id": 3, "asset_id": "F", "side": "SELL", "confirm_date": "2026-01-03", "shares": 0.3, "net_amount": 3.5},
        ]
        pos = replay_positions(trades)
        self.assertIn("F", pos)  # realized_pnl 非零所以仍保留
        self.assertEqual(pos["F"]["shares"], 0.0)
        self.assertEqual(pos["F"]["cost_total"], 0.0)
        self.assertEqual(pos["F"]["avg_cost"], 0.0)
        self.assertAlmostEqual(pos["F"]["realized_pnl"], 0.5, delta=1e-9)

        # 清仓后份额与实现盈亏均为 0 的资产不出现在结果中
        clean_zero = [
            {"id": 1, "asset_id": "Z", "side": "BUY", "confirm_date": "2026-01-01", "shares": 10.0, "net_amount": 100.0},
            {"id": 2, "asset_id": "Z", "side": "SELL", "confirm_date": "2026-01-02", "shares": 10.0, "net_amount": 100.0},
        ]
        self.assertEqual(replay_positions(clean_zero), {})

    def test_oversell_raises_value_error_and_tolerance_liquidation(self):
        base = [{"id": 1, "asset_id": "S", "side": "BUY", "confirm_date": "2026-01-01", "shares": 100.0, "net_amount": 1000.0}]
        with self.assertRaises(ValueError):
            replay_positions(base + [
                {"id": 2, "asset_id": "S", "side": "SELL", "confirm_date": "2026-01-02", "shares": 100.0005, "net_amount": 1000.0}
            ])
        # 超出量在 1e-6 容差以内按清仓处理
        pos = replay_positions(base + [
            {"id": 2, "asset_id": "S", "side": "SELL", "confirm_date": "2026-01-02", "shares": 100.0 + 5e-7, "net_amount": 1050.0}
        ])
        self.assertEqual(pos["S"]["shares"], 0.0)
        self.assertEqual(pos["S"]["cost_total"], 0.0)
        self.assertAlmostEqual(pos["S"]["realized_pnl"], 50.0, delta=1e-5)

    def test_pending_cancelled_ignored_and_str_date_sorting(self):
        trades = [
            {"id": "3", "asset_id": "P", "side": "BUY", "confirm_date": "2026-01-05", "shares": 50.0, "net_amount": 600.0, "status": "pending"},
            {"id": "4", "asset_id": "P", "side": "SELL", "confirm_date": "2026-01-06", "shares": 200.0, "net_amount": 2000.0, "status": "cancelled"},
            {"id": "2", "asset_id": "P", "side": "BUY", "confirm_date": "2026-01-01", "shares": 100.0, "net_amount": 1000.0, "status": "confirmed"},
            {"id": "5", "asset_id": "P", "side": "BUY", "confirm_date": date(2026, 1, 3), "shares": 100.0, "net_amount": 1200.0},  # 无 status 视为确认
        ]
        pos = replay_positions(trades)
        # 仅 1/1 与 1/3 两笔 BUY 生效，共 200 份、成本 2200，均价 11
        self.assertEqual(len(pos), 1)
        self.assertTrue(math.isclose(pos["P"]["shares"], 200.0, rel_tol=1e-12))
        self.assertTrue(math.isclose(pos["P"]["cost_total"], 2200.0, rel_tol=1e-12))
        self.assertTrue(math.isclose(pos["P"]["avg_cost"], 11.0, rel_tol=1e-12))

    def test_sort_key_uses_string_id(self):
        # 同一 confirm_date 按 str(id) 排序：'10' 排在 '2' 之前。
        # 若 SELL(id=10) 先于 BUY(id=2) 执行，当前持仓 100 份不够卖 120 份，应抛 ValueError。
        trades = [
            {"id": "init", "asset_id": "K", "side": "BUY", "confirm_date": "2026-01-01", "shares": 100.0, "net_amount": 1000.0},
            {"id": 2, "asset_id": "K", "side": "BUY", "confirm_date": "2026-01-02", "shares": 50.0, "net_amount": 500.0},
            {"id": 10, "asset_id": "K", "side": "SELL", "confirm_date": date(2026, 1, 2), "shares": 120.0, "net_amount": 1300.0},
        ]
        with self.assertRaises(ValueError):
            replay_positions(trades)

    def test_dividend_listed_separately_not_reducing_cost(self):
        trades = [
            {"id": 1, "asset_id": "D", "side": "BUY", "confirm_date": "2026-01-01", "shares": 100.0, "net_amount": 1000.0},
            {"id": 2, "asset_id": "D", "side": "DIVIDEND", "confirm_date": "2026-01-10", "shares": 0.0, "net_amount": 50.0},
            {"id": 3, "asset_id": "ONLY_DIV", "side": "DIVIDEND", "confirm_date": "2026-01-11", "shares": 0.0, "net_amount": 20.0},
        ]
        pos = replay_positions(trades)
        pd = pos["D"]
        self.assertEqual(pd["shares"], 100.0)
        self.assertEqual(pd["cost_total"], 1000.0)  # 分红不冲减成本
        self.assertEqual(pd["avg_cost"], 10.0)
        self.assertEqual(pd["realized_pnl"], 0.0)
        self.assertEqual(pd["dividend_income"], 50.0)

        # 仅分红、份额为 0 的资产因 dividend_income 非零也保留在结果中
        self.assertIn("ONLY_DIV", pos)
        self.assertEqual(pos["ONLY_DIV"]["shares"], 0.0)
        self.assertEqual(pos["ONLY_DIV"]["cost_total"], 0.0)
        self.assertEqual(pos["ONLY_DIV"]["dividend_income"], 20.0)


if __name__ == "__main__":
    unittest.main()
