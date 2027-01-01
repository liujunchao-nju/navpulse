import { toNum } from '../lib/codec.js';

export const BOCWM_BASE = 'https://www.bocwm.cn';
export const BOCWM_CATALOG_URL = 'https://www.bocwm.cn/html/1//198/201/index.html';
export const BOCWM_NAV_URL = 'https://www.bocwm.cn/webApi/cms/productNetWorth/getNetWorthByCode';

export function parseBocwmNavApi(payload) {
  const data = payload && Array.isArray(payload.data) ? payload.data : [];
  const topPtype = String(payload && payload.productType || '');
  const incMap = new Map();
  const navMap = new Map();
  const regCodes = new Set();
  for (const r of data) {
    if (!r) continue;
    const d = String(r.releaseDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    const rc = String(r.registrationCode || '').trim();
    if (rc) regCodes.add(rc);
    const ptype = String(r.productType || topPtype);
    const w = toNum(r.eachTenThousandProfit);
    if (w !== null || ptype === '03') {
      if (w !== null) incMap.set(d, { date: d, wanshou: w, yield7d_pct: toNum(r.sevenDayAnnualization) });
    } else {
      const u = toNum(r.shareNetWorth);
      if (u !== null && u > 0) navMap.set(d, { date: d, unit_nav: u, change_pct: null });
    }
  }
  const incomePoints = Array.from(incMap.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  const navPoints = Array.from(navMap.values()).sort((a, b) => (a.date < b.date ? -1 : 1));
  const useIncome = incomePoints.length > 0 && incomePoints.length >= navPoints.length;
  const points = useIncome ? incomePoints : navPoints;
  return {
    uk: useIncome ? 'income' : 'nav',
    points,
    last: points[points.length - 1] || null,
    regCode: regCodes.size ? Array.from(regCodes).sort()[0] : null,
    canonicalCode: (data[0] && String(data[0].productCode || '').trim()) || '',
  };
}

// Slice parser for ~2.5MB static HTML catalog. Cuts at last '</a>' inside maxBytes slice.
export function parseBocwmCatalogChunk(html, pos = 0, maxBytes = 32768) {
  const str = String(html || '');
  const start = Math.max(0, Math.min(pos, str.length));
  const slice = str.slice(start, start + maxBytes);
  const lastA = slice.lastIndexOf('</a>');
  const consumeEnd = lastA >= 0 ? start + lastA + 4 : start + slice.length;
  const body = str.slice(start, consumeEnd);
  const items = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="([^"]*\/netWorth\/[^"/]+\.html)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(body)) !== null) {
    const tag = m[0];
    const href = m[1];
    const parts = href.split('/');
    const extId = (parts[parts.length - 1] || '').replace(/\.html$/, '');
    if (!extId || !/^\d+$/.test(extId) || seen.has(extId)) continue;
    const tm = tag.match(/\btitle="([^"]*)"/);
    let title = (tm ? tm[1] : '').trim();
    if (!title) title = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    seen.add(extId);
    let name = title;
    let shareCode = '';
    const dash = title.lastIndexOf('-');
    if (dash > 0) {
      const head = title.slice(0, dash).trim();
      const tail = title.slice(dash + 1).trim();
      if (tail.length >= 3 && tail.length <= 24 && /[A-Za-z]/.test(tail) && /^[A-Za-z0-9]+$/.test(tail)) {
        name = head;
        shareCode = tail;
      }
    }
    items.push({
      externalId: extId,
      code: shareCode || extId,
      shareCode,
      name,
      mgr: '中银理财',
      detailUrl: `${BOCWM_BASE}${href.startsWith('http') ? '' : ''}${href}`,
    });
  }
  const nextPos = consumeEnd;
  const done = nextPos >= str.length;
  return { items, nextPos, done };
}
