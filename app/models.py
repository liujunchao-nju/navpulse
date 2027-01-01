from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import (
    Boolean, Date, DateTime, Float, ForeignKey, Index, Integer, String, Text, UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from .db import Base


class TenantScoped:
    tenant_id: Mapped[int] = mapped_column(Integer, default=1, index=True, nullable=False)


class Account(Base, TenantScoped):
    __tablename__ = "accounts"
    __table_args__ = (UniqueConstraint("tenant_id", "name", name="uq_account_tenant_name"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    channel_org: Mapped[str] = mapped_column(String(80), default="默认渠道")
    account_type: Mapped[str] = mapped_column(String(32), default="mixed")  # bank_wealth/fund/cash/broker/mixed
    currency: Mapped[str] = mapped_column(String(8), default="CNY")
    note: Mapped[str] = mapped_column(String(255), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)


class Instrument(Base, TenantScoped):
    """统一资产/产品主档。份额/销售代码与登记编码分离。"""
    __tablename__ = "instruments"
    __table_args__ = (
        UniqueConstraint("tenant_id", "provider_key", name="uq_instrument_tenant_key"),
        Index("ix_instrument_asset_type", "tenant_id", "asset_type"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    provider_key: Mapped[str] = mapped_column(String(120), nullable=False)  # 唯一映射键，如 fund:000198 / bocwm:LXTT54A / tencent:sh510300
    asset_type: Mapped[str] = mapped_column(String(32), nullable=False)
    # bank_wealth | money_fund | fund | etf | stock | reverse_repo | fixed_deposit | demand_deposit | custom_nav
    name: Mapped[str] = mapped_column(String(200), nullable=False)
    manager_org: Mapped[str] = mapped_column(String(100), default="")
    channel_org: Mapped[str] = mapped_column(String(100), default="")
    share_code: Mapped[str] = mapped_column(String(40), default="", index=True)   # 份额代码/销售代码
    fund_code: Mapped[str] = mapped_column(String(12), default="", index=True)    # 6 位公募基金代码
    reg_code: Mapped[str] = mapped_column(String(20), default="", index=True)     # C/Z+13位 登记编码
    secid: Mapped[str] = mapped_column(String(24), default="", index=True)        # sh510300 / sz131810 等行情代码
    external_id: Mapped[str] = mapped_column(String(40), default="")              # 官网详情内部 ID
    provider: Mapped[str] = mapped_column(String(32), default="manual")           # bocwm/eastmoney/tencent/manual

    unit_kind: Mapped[str] = mapped_column(String(16), default="nav")  # nav | income | market | balance
    term_text: Mapped[str] = mapped_column(String(60), default="")
    confirm_t: Mapped[int] = mapped_column(Integer, default=1)
    risk_level: Mapped[str] = mapped_column(String(40), default="")
    currency: Mapped[str] = mapped_column(String(8), default="CNY")
    watchlisted: Mapped[bool] = mapped_column(Boolean, default=False)
    meta_json: Mapped[str] = mapped_column(Text, default="{}")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now, onupdate=datetime.now)


class NavPoint(Base, TenantScoped):
    """官方/确认单位净值序列：绝不写入万份收益或盘中估值。"""
    __tablename__ = "nav_points"
    __table_args__ = (
        UniqueConstraint("tenant_id", "instrument_id", "nav_date", name="uq_nav_tenant_inst_date"),
        Index("ix_nav_inst_date", "instrument_id", "nav_date"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    instrument_id: Mapped[int] = mapped_column(ForeignKey("instruments.id", ondelete="CASCADE"), nullable=False)
    nav_date: Mapped[date] = mapped_column(Date, nullable=False)
    unit_nav: Mapped[float] = mapped_column(Float, nullable=False)
    acc_nav: Mapped[float | None] = mapped_column(Float, nullable=True)
    change_pct: Mapped[float | None] = mapped_column(Float, nullable=True)
    source: Mapped[str] = mapped_column(String(40), default="manual")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)


class IncomePoint(Base, TenantScoped):
    """万份收益与七日年化序列：与单位净值物理隔离。"""
    __tablename__ = "income_points"
    __table_args__ = (
        UniqueConstraint("tenant_id", "instrument_id", "income_date", name="uq_income_tenant_inst_date"),
        Index("ix_income_inst_date", "instrument_id", "income_date"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    instrument_id: Mapped[int] = mapped_column(ForeignKey("instruments.id", ondelete="CASCADE"), nullable=False)
    income_date: Mapped[date] = mapped_column(Date, nullable=False)
    wanshou: Mapped[float] = mapped_column(Float, nullable=False)
    yield7d_pct: Mapped[float | None] = mapped_column(Float, nullable=True)  # 百分数口径，1.0162 表示 1.0162%
    source: Mapped[str] = mapped_column(String(40), default="manual")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)


class MarketQuote(Base, TenantScoped):
    """场内行情或盘中估算快照，kind 明确区分 market / estimate。"""
    __tablename__ = "market_quotes"
    __table_args__ = (Index("ix_quote_inst_time", "instrument_id", "quote_time"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    instrument_id: Mapped[int] = mapped_column(ForeignKey("instruments.id", ondelete="CASCADE"), nullable=False)
    quote_time: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    kind: Mapped[str] = mapped_column(String(16), default="market")  # market | estimate
    price: Mapped[float] = mapped_column(Float, nullable=False)
    change_pct: Mapped[float | None] = mapped_column(Float, nullable=True)
    source: Mapped[str] = mapped_column(String(40), default="tencent")


class BalanceSnapshot(Base, TenantScoped):
    """用户显式录入的手工余额快照（锚点校准），按账户隔离。余额型交易自动产生的余额不重复落表，统一由流水重放得出。"""
    __tablename__ = "balance_snapshots"
    __table_args__ = (
        UniqueConstraint("tenant_id", "instrument_id", "account_id", "snapshot_date", name="uq_bal_tenant_inst_acct_date"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    instrument_id: Mapped[int] = mapped_column(ForeignKey("instruments.id", ondelete="CASCADE"), nullable=False)
    account_id: Mapped[int] = mapped_column(Integer, default=0, nullable=False, index=True)  # 0 表示未指定账户
    snapshot_date: Mapped[date] = mapped_column(Date, nullable=False)
    balance: Mapped[float] = mapped_column(Float, nullable=False)
    flow_amount: Mapped[float] = mapped_column(Float, default=0.0)
    note: Mapped[str] = mapped_column(String(255), default="")


class QuotaSnapshot(Base, TenantScoped):
    """渠道购买额度快照：必须绑定代销渠道、采集时间与 TTL，绝不跨渠道混用。"""
    __tablename__ = "quota_snapshots"
    __table_args__ = (Index("ix_quota_inst_channel_time", "instrument_id", "channel", "captured_at"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    instrument_id: Mapped[int] = mapped_column(ForeignKey("instruments.id", ondelete="CASCADE"), nullable=False)
    channel: Mapped[str] = mapped_column(String(80), nullable=False)
    status: Mapped[str] = mapped_column(String(24), nullable=False)  # ample | available | limited | sold_out | closed | unknown
    quota_amount: Mapped[float | None] = mapped_column(Float, nullable=True)  # 仅明确金额才写；文案“额度充足”保持 None
    raw_text: Mapped[str] = mapped_column(String(500), default="")
    threshold_amount: Mapped[float | None] = mapped_column(Float, nullable=True)
    captured_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)
    source: Mapped[str] = mapped_column(String(32), default="manual")  # public_page | manual | collector | import
    ttl_minutes: Mapped[int] = mapped_column(Integer, default=60)
    note: Mapped[str] = mapped_column(String(255), default="")


class Transaction(Base, TenantScoped):
    """份额类资产流水与申赎确认状态机。"""
    __tablename__ = "transactions"
    __table_args__ = (
        Index("ix_tx_tenant_inst_status", "tenant_id", "instrument_id", "status"),
        UniqueConstraint("tenant_id", "external_ref", name="uq_tx_tenant_extref"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    account_id: Mapped[int] = mapped_column(ForeignKey("accounts.id"), nullable=False)
    instrument_id: Mapped[int] = mapped_column(ForeignKey("instruments.id"), nullable=False)
    side: Mapped[str] = mapped_column(String(16), nullable=False)  # BUY | SELL | DIVIDEND
    status: Mapped[str] = mapped_column(String(16), default="confirmed")  # pending | confirmed | cancelled

    order_date: Mapped[date] = mapped_column(Date, nullable=False)
    confirm_date: Mapped[date | None] = mapped_column(Date, nullable=True)
    expected_confirm_date: Mapped[date] = mapped_column(Date, nullable=False)

    amount: Mapped[float | None] = mapped_column(Float, nullable=True)  # 申购金额或赎回参考金额（元）
    shares: Mapped[float | None] = mapped_column(Float, nullable=True)  # 确认份额
    nav: Mapped[float | None] = mapped_column(Float, nullable=True)     # 确认净值
    fee: Mapped[float] = mapped_column(Float, default=0.0)
    net_amount: Mapped[float] = mapped_column(Float, default=0.0)       # BUY 总支出(含费) / SELL 实收 / DIVIDEND 现金分红
    note: Mapped[str] = mapped_column(String(255), default="")
    external_ref: Mapped[str] = mapped_column(String(80), default="", nullable=False)  # 全局唯一幂等键（自动生成 uuid 或导入哈希）
    is_transfer: Mapped[bool] = mapped_column(Boolean, default=False)  # 内部划转：不计外部申赎现金流（防假盈亏）
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)


class AlertRule(Base, TenantScoped):
    __tablename__ = "alert_rules"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    scope: Mapped[str] = mapped_column(String(24), default="instrument")  # instrument | quota | portfolio
    instrument_id: Mapped[int | None] = mapped_column(ForeignKey("instruments.id", ondelete="CASCADE"), nullable=True)
    channel: Mapped[str] = mapped_column(String(80), default="")  # quota 规则指定渠道（空则任一渠道）
    metric: Mapped[str] = mapped_column(String(48), nullable=False)
    # nav_change_pct / wanshou / yield7d_pct / zero_days_7d / drawdown_60d_pct / nav_stale_days /
    # quota_status_ok / quota_amount_gte / holding_pnl_pct / maturity_days
    operator: Mapped[str] = mapped_column(String(8), default="gte")  # gt | gte | lt | lte | eq
    threshold: Mapped[float | None] = mapped_column(Float, nullable=True)
    cooldown_minutes: Mapped[int] = mapped_column(Integer, default=360)
    last_triggered_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    note: Mapped[str] = mapped_column(String(255), default="")


class AlertEvent(Base, TenantScoped):
    __tablename__ = "alert_events"
    __table_args__ = (Index("ix_event_tenant_time", "tenant_id", "triggered_at"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    rule_id: Mapped[int | None] = mapped_column(ForeignKey("alert_rules.id", ondelete="SET NULL"), nullable=True)
    severity: Mapped[str] = mapped_column(String(16), default="info")  # info | warning | critical
    category: Mapped[str] = mapped_column(String(24), default="price")  # price/income/risk/data_health/quota/maturity
    title: Mapped[str] = mapped_column(String(200), nullable=False)
    message: Mapped[str] = mapped_column(String(1000), nullable=False)
    dedup_key: Mapped[str] = mapped_column(String(160), default="")
    triggered_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)
    delivered: Mapped[bool] = mapped_column(Boolean, default=False)
    delivery_note: Mapped[str] = mapped_column(String(255), default="")
    ack: Mapped[bool] = mapped_column(Boolean, default=False)


class FetchLog(Base, TenantScoped):
    __tablename__ = "fetch_logs"
    __table_args__ = (Index("ix_fetch_tenant_time", "tenant_id", "created_at"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    provider: Mapped[str] = mapped_column(String(40), nullable=False)
    action: Mapped[str] = mapped_column(String(80), nullable=False)
    instrument_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    status: Mapped[str] = mapped_column(String(16), nullable=False)  # ok | error | skipped
    latency_ms: Mapped[int] = mapped_column(Integer, default=0)
    records_count: Mapped[int] = mapped_column(Integer, default=0)
    source_as_of: Mapped[str] = mapped_column(String(40), default="")  # 净值归属日或行情时点
    message: Mapped[str] = mapped_column(String(500), default="")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)


class AppSetting(Base):
    __tablename__ = "app_settings"
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[str] = mapped_column(Text, default="")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.now)


class Holiday(Base):
    __tablename__ = "holidays"
    holiday_date: Mapped[date] = mapped_column(Date, primary_key=True)
    label: Mapped[str] = mapped_column(String(60), default="自定义节假日")
