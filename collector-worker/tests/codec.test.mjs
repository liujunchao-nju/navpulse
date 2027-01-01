import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bucketOf, encodeCrossSectionItem, mergeCurvePoints, unpackCurve, dayNum, isoFromDayNum,
} from '../src/lib/codec.js';

// Independent reference copy of SHARDS.md section 4 formula
function refBucketOf(key) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h % 256;
}

test('bucketOf FNV-1a 0..255 matches SHARDS.md exact formula', () => {
  const keys = ['fund:000001', 'icbc:120034GH', 'ccb:JXJXZDCY7D0529065', 'cmb:100608A', 'bocwm:LXTT54A', 'tencent:sh510300'];
  for (let i = 0; i < 500; i++) keys.push(`fund:${String(i).padStart(6, '0')}`);
  for (const k of keys) {
    const b = bucketOf(k);
    assert.equal(b, refBucketOf(k));
    assert.ok(b >= 0 && b <= 255);
  }
});

test('13-column cross-section encoding contract', () => {
  const navRow = encodeCrossSectionItem({
    key: 'fund:110022', code: '110022', name: '易方达消费行业股票A', mgr: '易方达基金',
    uk: 'nav', nd: '2026-12-31', nav: 3.123456, w: 0.2, y7: null, rk: 'R4(中高风险)', st: 'open', ex: null,
  });
  assert.equal(navRow.length, 13);
  assert.deepEqual(navRow.slice(0, 6), ['fund:110022', '110022', '易方达消费行业股票A', '易方达基金', 'nav', '2026-12-31']);
  assert.equal(navRow[6], 3.123456);
  assert.equal(navRow[7], 0.2);
  assert.equal(navRow[9], 'R4');
  assert.equal(navRow[10], 'open');
  assert.equal(navRow[11], 'fund');
  assert.equal(navRow[12], null);

  const incRow = encodeCrossSectionItem({
    key: 'fund:000198', code: '000198', name: '余额宝', uk: 'income', nd: '2026-12-31',
    nav: 0.2056, w: 0.2056, y7: 1.253, rk: '', st: 'open',
  });
  assert.equal(incRow[6], null); // income nav never holds wanshou
  assert.equal(incRow[7], 0.2056);
  assert.equal(incRow[8], 1.253);
});

test('packedCurve round-trip precision and 150-point merge cap', () => {
  // nav points round-trip
  const navPts = [];
  const start = dayNum('2026-01-01');
  for (let i = 0; i < 170; i++) {
    const d = isoFromDayNum(start + i * 2);
    navPts.push({ date: d, unit_nav: 1 + i * 0.00123456, change_pct: (i % 7) * 0.13 - 0.3 });
  }
  // feed shuffled + overlapping to test date sorting/dedup
  const shuffled = navPts.slice().reverse();
  const m1 = mergeCurvePoints(null, shuffled, 'nav');
  assert.equal(m1.curve.rows.length, 150);
  assert.equal(m1.curve.t, 'nav');
  const dec = unpackCurve(m1.curve);
  for (let i = 0; i < dec.points.length; i++) {
    const origIdx = 20 + i;
    assert.equal(dec.points[i].date, navPts[origIdx].date);
    assert.ok(Math.abs(dec.points[i].unit_nav - navPts[origIdx].unit_nav) < 1e-5);
    assert.ok(Math.abs(dec.points[i].change_pct - navPts[origIdx].change_pct) < 0.01);
  }
  assert.equal(m1.curve.d0, dec.points[0].date);
  assert.equal(m1.curve.rows[0][0], 0);

  // income points round-trip
  const incPts = [];
  for (let i = 0; i < 100; i++) {
    incPts.push({ date: isoFromDayNum(start + i), wanshou: 0.1234 + i * 0.000123, yield7d_pct: 1.2345 + i * 0.0001 });
  }
  const m2 = mergeCurvePoints(null, incPts, 'income');
  const d2 = unpackCurve(m2.curve);
  assert.equal(d2.points.length, 100);
  for (let i = 0; i < 100; i++) {
    assert.ok(Math.abs(d2.points[i].wanshou - incPts[i].wanshou) < 1e-4);
    assert.ok(Math.abs(d2.points[i].yield7d_pct - incPts[i].yield7d_pct) < 1e-4);
  }

  // Re-merging identical data reports unchanged (D1 write avoidance)
  const m3 = mergeCurvePoints(m2.curve, incPts, 'income');
  assert.equal(m3.changed, false);
});
