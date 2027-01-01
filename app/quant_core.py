"""纯金融计算核心模块。

零第三方依赖、确定性、不访问网络、不读写数据库。
所有函数均为纯函数；日期参数除特别说明外均为 datetime.date。
"""

import datetime
import math
import re
from typing import Sequence


def xirr(cashflows: list[tuple[datetime.date, float]]) -> float | None:
    """计算投资者现金流视角的扩展内部收益率（XIRR）。

    返回**小数口径**年化收益率（例如 0.03 表示 3%，不是百分数 3.0）。
    买入/投入记负数（资金流出），赎回/分红/期末市值估值记正数（资金流入）。
    时间权重为 ``(date - t0).days / 365.0``（t0 取最早现金流日期），求解
    ``sum(cf_i / (1 + r) ** t_i) == 0``。

    使用对数网格扫描 ``[-0.9999, 10.0]`` 寻找符号变化区间，再用二分法求根。
    以下情况返回 None：
    - 现金流为空，或缺少正/负现金流中的任一方向；
    - 所有现金流日期相同且正负金额不能相互抵消（若同天且正负对冲抵消则返回 0.0）；
    - 扫描区间内无符号变化、数值溢出导致无法求值或二分法不收敛。
    函数内部捕获溢出与除零异常，绝不抛出 OverflowError 或 ZeroDivisionError。
    """
    if not cashflows:
        return None

    has_pos = any(cf > 0.0 for _, cf in cashflows)
    has_neg = any(cf < 0.0 for _, cf in cashflows)
    if not (has_pos and has_neg):
        return None

    t0 = min(d for d, _ in cashflows)
    if all(d == t0 for d, _ in cashflows):
        total = sum(cf for _, cf in cashflows)
        scale = sum(abs(cf) for _, cf in cashflows)
        if abs(total) <= 1e-12 * max(scale, 1.0):
            return 0.0
        return None

    terms = [((d - t0).days / 365.0, float(cf)) for d, cf in cashflows]

    def npv(rate: float) -> float | None:
        base = 1.0 + rate
        if base <= 0.0:
            return None
        log_base = math.log(base)
        total = 0.0
        try:
            for t, cf in terms:
                total += cf * math.exp(-t * log_base)
        except (OverflowError, ZeroDivisionError, ValueError):
            return None
        if math.isnan(total) or math.isinf(total):
            return None
        return total

    # 在 1 + r 上按对数间距布点，靠近 -1 的区域额外加密。
    n_main = 500
    log_lo = math.log(1e-4)
    log_hi = math.log(11.0)
    bases = [
        math.exp(log_lo + (log_hi - log_lo) * i / (n_main - 1))
        for i in range(n_main)
    ]
    n_near = 200
    log_mid = math.log(1.0)
    bases.extend(
        math.exp(log_lo + (log_mid - log_lo) * i / (n_near - 1))
        for i in range(n_near)
    )
    bases.append(1.0)
    bases = sorted(set(bases))

    prev_r: float | None = None
    prev_val: float | None = None
    brackets: list[tuple[float, float, float, float]] = []

    for b in bases:
        r = b - 1.0
        val = npv(r)
        if val is None:
            continue
        if val == 0.0:
            return r
        if prev_val is not None and prev_r is not None:
            if (prev_val < 0.0 < val) or (val < 0.0 < prev_val):
                brackets.append((prev_r, r, prev_val, val))
        prev_r, prev_val = r, val

    for lo, hi, flo, fhi in brackets:
        for _ in range(200):
            mid = 0.5 * (lo + hi)
            fmid = npv(mid)
            if fmid is None:
                break
            if fmid == 0.0 or (hi - lo) <= 1e-12 * max(1.0, abs(mid)):
                return mid
            if (fmid < 0.0) == (flo < 0.0):
                lo, flo = mid, fmid
            else:
                hi, fhi = mid, fmid
        # 若该区间二分异常未收敛，继续尝试后续符号变化区间。
        continue

    return None


def modified_dietz(
    start_value: float,
    end_value: float,
    flows: list[tuple[int, float]],
    period_days: int,
    annualize: bool = False,
) -> float | None:
    """计算修正迪茨（Modified Dietz）区间收益率。

    返回**小数口径**收益率（如 0.05 表示 5%）。
    ``flows`` 为 ``(days_since_start, signed_flow)``，``days_since_start`` 会裁剪到
    ``0..period_days``；``signed_flow`` 正数表示资金流入组合（申购/投入），负数表示流出。
    权重 ``w_i = (period_days - day_i) / period_days``（期初当天为 1，期末当天为 0），
    公式为 ``R = (end_value - start_value - sum(flow)) / (start_value + sum(w_i * flow_i))``。

    当 ``period_days <= 0`` 或调整分母 ``<= 0`` 时返回 None。
    若 ``annualize=True`` 且 ``R > -1`` 且 ``period_days > 0``，返回复利年化（小数口径）
    ``(1 + R) ** (365.0 / period_days) - 1``；若此时 ``R <= -1`` 则返回 ``-1.0``。
    """
    if period_days <= 0:
        return None

    weighted_sum = 0.0
    flow_sum = 0.0
    for day, flow in flows:
        d_clipped = min(max(day, 0), period_days)
        weight = (period_days - d_clipped) / period_days
        weighted_sum += weight * flow
        flow_sum += flow

    denom = start_value + weighted_sum
    if denom <= 0.0:
        return None

    r = (end_value - start_value - flow_sum) / denom
    if annualize:
        if r > -1.0:
            return (1.0 + r) ** (365.0 / period_days) - 1.0
        return -1.0
    return r


def wanshou_to_7d_annualized_pct(wanshou_7: Sequence[float]) -> float:
    """由 7 日每万份收益计算七日年化收益率。

    输入恰好 7 个按时间升序排列的每万份收益（单位：元/万份）。
    返回**百分数数值**（如 ``1.85`` 表示 1.85%，不是 0.0185），公式为：
    ``((math.prod(1 + w / 10000.0 for w in wanshou_7)) ** (365.0 / 7) - 1) * 100.0``。

    长度不为 7 时抛 ValueError；若任一项导致底数 ``1 + w/10000.0`` 非正（或总乘积非正）
    则抛 ValueError。
    """
    if len(wanshou_7) != 7:
        raise ValueError(f"wanshou_7 must contain exactly 7 values, got {len(wanshou_7)}")

    factors = []
    for w in wanshou_7:
        base = 1.0 + w / 10000.0
        if base <= 0.0 or math.isnan(base):
            raise ValueError(f"non-positive factor from wanshou value: {w}")
        factors.append(base)

    prod = math.prod(factors)
    if prod <= 0.0:
        raise ValueError("non-positive product of daily factors")

    return (prod ** (365.0 / 7.0) - 1.0) * 100.0


def simple_annualized_pct(
    start_nav: float,
    end_nav: float,
    days: int,
    basis: int = 365,
) -> float | None:
    """计算简单年化收益率。

    返回**百分数数值**（如 ``2.5`` 表示 2.5%），公式为：
    ``(end_nav - start_nav) / start_nav / days * basis * 100.0``。
    当 ``start_nav <= 0``、``days <= 0`` 或 ``basis <= 0`` 时返回 None。
    """
    if start_nav <= 0.0 or days <= 0 or basis <= 0:
        return None
    return (end_nav - start_nav) / start_nav / days * basis * 100.0


def compound_annualized_pct(
    start_nav: float,
    end_nav: float,
    days: int,
    basis: int = 365,
) -> float | None:
    """计算复利年化收益率。

    返回**百分数数值**（如 ``5.0`` 表示 5%），公式为：
    ``((end_nav / start_nav) ** (basis / days) - 1) * 100.0``。
    当 ``start_nav <= 0``、``end_nav <= 0``、``days <= 0``、``basis <= 0`` 或比值非正时返回 None。
    """
    if start_nav <= 0.0 or end_nav <= 0.0 or days <= 0 or basis <= 0:
        return None
    ratio = end_nav / start_nav
    if ratio <= 0.0:
        return None
    return (ratio ** (basis / days) - 1.0) * 100.0


def accrued_interest(
    principal: float,
    annual_rate_pct: float,
    days: int,
    basis: int = 360,
    compound: bool = False,
) -> float:
    """计算定期存款/逆回购等利息金额（单位与 principal 相同，非百分数）。

    默认按单利 ``principal * (annual_rate_pct / 100.0) * days / basis`` 计算。
    当 ``compound=True`` 时按日复利 ``principal * ((1 + r / basis) ** days - 1)`` 计算，
    其中 ``r = annual_rate_pct / 100.0`` 为小数年利率，``basis`` 为一年的计息/复利期数基准
    （如 360 表示按 360 期年化基准折算日利率）。

    ``days < 0``、``principal < 0`` 或 ``basis <= 0`` 时抛 ValueError。
    """
    if days < 0:
        raise ValueError(f"days must be >= 0, got {days}")
    if principal < 0:
        raise ValueError(f"principal must be >= 0, got {principal}")
    if basis <= 0:
        raise ValueError(f"basis must be > 0, got {basis}")

    r = annual_rate_pct / 100.0
    if compound:
        return principal * ((1.0 + r / basis) ** days - 1.0)
    return principal * r * days / basis


def max_drawdown_pct(points: Sequence[tuple[datetime.date, float]]) -> float:
    """计算净值序列的最大回撤。

    先按日期升序排序（并跳过 None、NaN 及非正净值），基于剩余净值序列计算最大回撤。
    返回**非正百分数数值**（如 ``-2.35`` 表示最大回撤 2.35%）。
    空序列、全部值被过滤或无回撤时返回 ``0.0``。
    """
    valid = sorted(
        (
            (d, v)
            for d, v in points
            if v is not None and not math.isnan(v) and v > 0.0
        ),
        key=lambda item: item[0],
    )
    if not valid:
        return 0.0

    peak = valid[0][1]
    max_dd = 0.0
    for _, v in valid:
        if v > peak:
            peak = v
        else:
            dd = (v - peak) / peak
            if dd < max_dd:
                max_dd = dd

    if max_dd == 0.0:
        return 0.0
    return max_dd * 100.0


def month_zero_and_negative_days(
    points: Sequence[tuple[datetime.date, float]],
    month: str,
    value_key_is_return: bool = True,
) -> tuple[int, int]:
    """统计指定自然月内“挂 0”天数与负收益天数。

    ``month`` 必须严格为 ``'YYYY-MM'`` 格式（如 ``'2026-01'``），否则抛 ValueError。
    当 ``value_key_is_return=True`` 时，``value`` 表示当日万份收益或日收益值；无论该标志为何，
    本函数均直接按以下阈值对数值计数（仅统计落在该自然年月的记录）：
    - 挂 0 天数：``abs(value) < 1e-12``；
    - 负收益天数：``value < -1e-12``（严格小于阈值，且不计入挂 0 天数）。

    返回 ``(zero_days, negative_days)``，为天数整数而非百分数。
    """
    if not isinstance(month, str) or re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month) is None:
        raise ValueError(f"month must be in 'YYYY-MM' format, got {month!r}")

    year = int(month[:4])
    mon = int(month[5:7])

    zero_days = 0
    negative_days = 0
    for d, value in points:
        if d.year == year and d.month == mon:
            if abs(value) < 1e-12:
                zero_days += 1
            elif value < -1e-12:
                negative_days += 1

    return zero_days, negative_days


def add_trading_days(
    start: datetime.date,
    n: int,
    holidays: set[datetime.date] | None = None,
) -> datetime.date:
    """推算距 ``start`` 为 ``n`` 个交易日的日期。

    交易日指周一至周五且不在 ``holidays`` 集合中的日期。
    - ``n > 0`` 向后推 ``n`` 个交易日；``n < 0`` 向前推 ``abs(n)`` 个交易日（对称跳过非交易日）。
    - ``n == 0`` 时直接返回 ``start`` 原值：即使 ``start`` 本身是非交易日（周末或节假日）
      也按原值返回，不做顺延或提前调整。

    返回 datetime.date。
    """
    holiday_set = holidays if holidays is not None else set()
    if n == 0:
        return start

    step = 1 if n > 0 else -1
    remaining = abs(n)
    current = start
    while remaining > 0:
        current = current + datetime.timedelta(days=step)
        if current.weekday() < 5 and current not in holiday_set:
            remaining -= 1
    return current


def replay_positions(trades: list[dict]) -> dict:
    """按已确认成交流水重放多资产持仓、移动加权成本、实现盈亏与现金分红。

    每条流水字典字段：
    - ``id``：任意可唯一标识的值（排序时使用 ``str(id)``）；
    - ``asset_id``：资产标识（str 或 int，原样作为返回字典键）；
    - ``side``：``'BUY'``、``'SELL'`` 或 ``'DIVIDEND'``；
    - ``confirm_date``：``datetime.date`` 或 ``'YYYY-MM-DD'`` 字符串；
    - ``shares``：已确认份额（DIVIDEND 现金分红可传 0）；
    - ``net_amount``：BUY 为含费总支出，SELL 为扣费后实际到账金额，DIVIDEND 为现金分红金额。

    口径说明：
    - 若存在 ``status`` 字段且不等于 ``'confirmed'``（如 ``'pending'``、``'cancelled'``）则忽略；
      不存在 ``status`` 字段时视为已确认处理。
    - 按 ``(confirm_date, str(id))`` 排序后逐资产重放。
    - BUY：增加份额与总成本 ``cost_total``。
    - SELL：采用移动加权平均成本法，卖出前平均成本 ``avg_cost = cost_total / shares``，
      ``realized_pnl += net_amount - avg_cost * shares_sold``，剩余成本同比例减少。
      剩余份额绝对残差不超过 1e-9 时清零份额与对应极小成本残差；卖出份额超过当前持仓
      1e-6 以上时抛 ValueError，超出量在 1e-6 容差以内时按清仓处理。
    - DIVIDEND：不改变份额与成本，金额计入 ``dividend_income`` **单列**，
      现金分红作为收益单列统计，**不自动冲减持仓成本**。

    返回 ``{asset_id: {"shares": float, "cost_total": float, "avg_cost": float,
    "realized_pnl": float, "dividend_income": float}}``，金额与份额均为原始数值单位
    （非百分数）。仅包含份额 ``> 1e-9`` 或 ``realized_pnl`` / ``dividend_income`` 非零的资产。
    """
    entries = []
    for t in trades:
        if "status" in t and t["status"] != "confirmed":
            continue
        cd = t["confirm_date"]
        if isinstance(cd, str):
            cd = datetime.date.fromisoformat(cd)
        entries.append((cd, str(t["id"]), t))

    entries.sort(key=lambda item: (item[0], item[1]))

    state: dict = {}
    for _, _, t in entries:
        asset_id = t["asset_id"]
        side = t["side"]
        shares = float(t["shares"])
        net_amount = float(t["net_amount"])

        st = state.setdefault(
            asset_id,
            {"shares": 0.0, "cost_total": 0.0, "realized_pnl": 0.0, "dividend_income": 0.0},
        )

        if side == "BUY":
            st["shares"] += shares
            st["cost_total"] += net_amount
        elif side == "SELL":
            cur_shares = st["shares"]
            if shares - cur_shares > 1e-6:
                raise ValueError(
                    f"SELL shares {shares} exceed current holding {cur_shares} "
                    f"for asset {asset_id!r}"
                )
            avg_cost = st["cost_total"] / cur_shares if cur_shares > 0.0 else 0.0
            st["realized_pnl"] += net_amount - avg_cost * shares
            st["shares"] = cur_shares - shares
            st["cost_total"] -= avg_cost * shares
            if st["shares"] <= 1e-9:
                st["shares"] = 0.0
                st["cost_total"] = 0.0
        elif side == "DIVIDEND":
            st["dividend_income"] += net_amount
        else:
            raise ValueError(f"unsupported trade side: {side!r}")

    result: dict = {}
    for asset_id, st in state.items():
        sh = st["shares"]
        rp = st["realized_pnl"]
        div = st["dividend_income"]
        if sh > 1e-9 or rp != 0.0 or div != 0.0:
            ct = st["cost_total"]
            avg_cost = ct / sh if sh > 0.0 else 0.0
            result[asset_id] = {
                "shares": sh,
                "cost_total": ct,
                "avg_cost": avg_cost,
                "realized_pnl": rp,
                "dividend_income": div,
            }
    return result
