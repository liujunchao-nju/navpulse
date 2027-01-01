"""针对审计发现的 Python 层根因问题的永久回归测试：限速截断、连接池复用、lsjz 翻页锁死 20 点"""
import time

from app.providers import http as hp
from app.providers import eastmoney_fund as em
from app.services import sync as sy
from app.services import ledger as lg
from app.models import Transaction, Instrument, NavPoint, IncomePoint
from app.db import SessionLocal


def test_rate_limiter_never_truncates_sleep_over_5s(monkeypatch):
    """即使前序任务积压导致等待超过 5 秒，也必须睡满预约间隔，严禁 min(sleep_s, 5) 截断。"""
    limiter = hp.RateLimiter()
    slept = []
    now_box = [1000.0]

    monkeypatch.setattr(time, "monotonic", lambda: now_box[0])

    def fake_sleep(sec):
        slept.append(sec)
        now_box[0] += sec

    monkeypatch.setattr(time, "sleep", fake_sleep)
    # 模拟其他线程已预定了 12 秒后的未来时间槽：本次排队需睡 12s（旧版 min(12,5) 会提前 7 秒放行）
    limiter._next_ok["test.local"] = now_box[0] + 12.0
    limiter.wait("test.local", 3.0)
    assert slept == [12.0], f"排队 12s 必须完整睡 12s 不能在第 5s 提前放行，实际 sleep={slept}"


def test_http_pooled_client_reused():
    """连接池复用：同参数两次取 client 必须是同一个实例（避免每次重建 TCP/旧 TLS 握手）。"""
    hp._CLIENT_POOL.clear()
    c1 = hp._pooled_client(allow_redirects=True, legacy_tls=False)
    c2 = hp._pooled_client(allow_redirects=True, legacy_tls=False)
    assert c1 is c2 and not c1.is_closed
    c1.close()


def test_sync_funds_batch_fetches_multiple_pages_with_page_param(monkeypatch):
    """回归“20 点曲线锁死”：pages=3 时必须依次请求 page=1,2,3 并按日期合并成 60 个点。"""
    db = SessionLocal()
    # 清理测试专用标的残留
    for inst in db.query(Instrument).filter(Instrument.provider_key == "fund:999001").all():
        db.query(NavPoint).filter(NavPoint.instrument_id == inst.id).delete(synchronize_session=False)
        db.delete(inst)
    db.commit()

    calls = []

    def fake_lsjz(code, page_size=20, page=1):
        calls.append((code, page))
        rows = []
        for i in range(20):
            day_idx = (page - 1) * 20 + i + 1
            # 构造合法递增日期（不同页不重叠）
            d = f"2026-{1 + (day_idx // 28):02d}-{1 + (day_idx % 28):02d}"
            rows.append({"date": d, "unit_nav": 1.0 + day_idx * 0.0001, "acc_nav": 1.0, "change_pct": 0.1})
        return {
            "sy_type": "单位净值", "is_income": False,
            "nav_rows": rows, "income_rows": [], "meta": {}, "total": 60,
        }

    monkeypatch.setattr(em, "fetch_fund_lsjz", fake_lsjz)
    monkeypatch.setattr(em, "fetch_fund_latest_batch", lambda codes: ([{"fund_code": "999001", "name": "测试分页基金", "nav": 1.0, "nav_date": "2026-03-04"}], {}))
    monkeypatch.setattr(lg, "auto_confirm_pending_for_nav", lambda db, inst_id, tenant_id=1: 0)

    try:
        r = sy.sync_funds_batch(db, ["999001"], pages=3, watch=True)
        assert r["succeeded"] == 1, r
        assert [p for _, p in calls] == [1, 2, 3], f"应依次拉取 page=1,2,3，实际 calls={calls}"
        inst = db.query(Instrument).filter(Instrument.provider_key == "fund:999001").one()
        cnt = db.query(NavPoint).filter(NavPoint.instrument_id == inst.id).count()
        assert cnt == 60, f"3 页×20 条应合并为 60 个净值点，实际 {cnt}"
    finally:
        inst = db.query(Instrument).filter(Instrument.provider_key == "fund:999001").first()
        if inst:
            db.query(NavPoint).filter(NavPoint.instrument_id == inst.id).delete(synchronize_session=False)
            db.query(Transaction).filter(Transaction.instrument_id == inst.id).delete(synchronize_session=False)
            db.delete(inst)
        db.commit()
        db.close()
