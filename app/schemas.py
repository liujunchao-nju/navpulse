from __future__ import annotations

from datetime import date, datetime
from typing import Literal, Optional

from pydantic import BaseModel, Field


class AccountIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    channel_org: str = Field(default="默认渠道", max_length=80)
    account_type: str = Field(default="mixed", max_length=32)
    currency: str = Field(default="CNY", max_length=8)
    note: str = Field(default="", max_length=255)


class InstrumentIn(BaseModel):
    asset_type: str = Field(default="fund", max_length=32)
    name: str = Field(min_length=1, max_length=200)
    manager_org: str = Field(default="", max_length=100)
    channel_org: str = Field(default="", max_length=100)
    share_code: str = Field(default="", max_length=40)
    fund_code: str = Field(default="", max_length=12)
    reg_code: str = Field(default="", max_length=20)
    secid: str = Field(default="", max_length=24)
    external_id: str = Field(default="", max_length=40)
    provider: str = Field(default="manual", max_length=32)
    unit_kind: str = Field(default="nav", max_length=16)
    term_text: str = Field(default="", max_length=60)
    confirm_t: int = Field(default=1, ge=0, le=10)
    risk_level: str = Field(default="", max_length=40)
    watchlisted: bool = False
    meta: dict = Field(default_factory=dict)


class TransactionIn(BaseModel):
    account_id: Optional[int] = None  # 可传渠道名 channel_org 由系统自动找/建账户，降低操作顺序卡点
    channel_org: Optional[str] = Field(default=None, max_length=80)
    instrument_id: int
    side: Literal["BUY", "SELL", "DIVIDEND"]
    order_date: date
    confirm_date: Optional[date] = None
    amount: Optional[float] = Field(default=None, ge=0)
    shares: Optional[float] = Field(default=None, ge=0)
    nav: Optional[float] = Field(default=None, gt=0)
    fee: float = Field(default=0.0, ge=0)
    note: str = Field(default="", max_length=255)
    external_ref: str = Field(default="", max_length=80)
    after_cutoff: bool = False  # 是否晚于渠道当日申购截止时间（如 15:00），用于预计确认日推算
    is_transfer: bool = False  # 内部划转：计入份额移动但不计外部现金流


class ConfirmIn(BaseModel):
    confirm_date: date
    nav: Optional[float] = Field(default=None, gt=0)
    shares: Optional[float] = Field(default=None, gt=0)
    amount: Optional[float] = Field(default=None, gt=0)
    fee: Optional[float] = Field(default=None, ge=0)


class BalanceSnapshotIn(BaseModel):
    instrument_id: int
    snapshot_date: date
    balance: float = Field(ge=0)
    flow_amount: float = 0.0
    note: str = Field(default="", max_length=255)
    account_id: Optional[int] = None


class QuotaSnapshotIn(BaseModel):
    instrument_id: int
    channel: str = Field(min_length=1, max_length=80)
    status: Literal["ample", "available", "limited", "sold_out", "closed", "unknown"]
    quota_amount: Optional[float] = Field(default=None, ge=0)
    raw_text: str = Field(default="", max_length=500)
    threshold_amount: Optional[float] = Field(default=None, ge=0)
    source: str = Field(default="manual", max_length=32)
    ttl_minutes: int = Field(default=60, ge=1, le=43200)
    note: str = Field(default="", max_length=255)
    captured_at: Optional[datetime] = None


class AlertRuleIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    enabled: bool = True
    scope: str = Field(default="instrument", max_length=24)
    instrument_id: Optional[int] = None
    channel: str = Field(default="", max_length=80)
    metric: str = Field(max_length=48)
    operator: str = Field(default="gte", max_length=8)
    threshold: Optional[float] = None
    cooldown_minutes: int = Field(default=360, ge=1, le=10080)
    note: str = Field(default="", max_length=255)


class PasteParseIn(BaseModel):
    text: str = Field(min_length=1, max_length=10000)
    channel: str = Field(default="", max_length=80)


class CsvImportIn(BaseModel):
    csv_text: str = Field(min_length=1, max_length=2_000_000)
    account_id: Optional[int] = None  # 空则自动创建/复用“CSV 导入账户”，首次导入零门槛


class QuotaPullIn(BaseModel):
    instrument_id: int
    url: Optional[str] = Field(default=None, max_length=500)
    channel: str = Field(default="", max_length=80)
