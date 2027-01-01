export const SHARE_CODE_ALIASES = {
  WFDY1D1A01: 'WFDY1D1A',
};

export const PROVIDER_CODE_ALIASES = {
  icbc: { WFDY1D1A01: 'WFDY1D1A' },
};

export const CODE_ALIASES = SHARE_CODE_ALIASES;

export function normalizeSecid(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
  if (/^(sh|sz|bj)\d{6}$/.test(s)) return s;
  if (/^hk\d{5}$/.test(s)) return s;
  if (/^us[a-z.]+$/.test(s)) return 'us' + s.slice(2).toUpperCase();
  if (/^\d{6}$/.test(s)) {
    if (s.startsWith('20')) return 'sh' + s;
    if (s[0] === '6' || s[0] === '5' || s[0] === '9') return 'sh' + s;
    if (s[0] === '4' || s[0] === '8') return 'bj' + s;
    return 'sz' + s;
  }
  if (/^\d{5}$/.test(s)) return 'hk' + s;
  throw new Error('无法识别的证券代码: ' + raw);
}

function normProvider(prov) {
  const p = String(prov || '').trim().toLowerCase();
  if (!p) return '';
  if (p === 'eastmoney' || p === 'east_money' || p === 'fund' || p === 'fund_eastmoney') return 'fund';
  if (p === 'tencent' || p === 'qq' || p === 'market' || p === 'exchange') return 'tencent';
  if (p === 'boc' || p === 'bocwm' || p === 'zhongyin') return 'bocwm';
  if (p === 'icbc') return 'icbc';
  if (p === 'ccb') return 'ccb';
  if (p === 'cmb') return 'cmb';
  if (p === 'manual') return 'manual';
  return p;
}

export function canonicalizeCodeForProvider(provider, code) {
  const prov = normProvider(provider);
  const c = String(code || '').trim().toUpperCase();
  if (!c) return c;
  const pmap = PROVIDER_CODE_ALIASES[prov];
  if (pmap && pmap[c]) return pmap[c];
  if (prov === 'icbc' && SHARE_CODE_ALIASES[c]) return SHARE_CODE_ALIASES[c];
  return c;
}

export function canonicalProviderKey(input) {
  const data = typeof input === 'string' ? { share_code: input } : (input || {});
  const rawPk = data.provider_key !== undefined && data.provider_key !== null ? String(data.provider_key).trim() : '';
  if (rawPk && rawPk.indexOf(':') > 0) {
    const colon = rawPk.indexOf(':');
    const p = normProvider(rawPk.slice(0, colon));
    const code = canonicalizeCodeForProvider(p, rawPk.slice(colon + 1));
    return p + ':' + code;
  }
  const prov = normProvider(data.provider);
  const fc = data.fund_code !== undefined && data.fund_code !== null ? String(data.fund_code).trim() : '';
  const sc = data.share_code !== undefined && data.share_code !== null ? String(data.share_code).trim()
    : (data.code !== undefined && data.code !== null ? String(data.code).trim() : '');
  const sec = data.secid !== undefined && data.secid !== null ? String(data.secid).trim() : '';
  const at = data.asset_type || '';

  if (!prov && !data.provider) return null;

  if (prov === 'fund' || (fc && prov !== 'icbc' && prov !== 'ccb' && prov !== 'cmb' && prov !== 'bocwm')) {
    const c = fc || sc || (data.code_label ? String(data.code_label).trim() : '');
    if (!c) return null;
    return 'fund:' + (/^\d+$/.test(c) ? c.padStart(6, '0') : c);
  }
  if (prov === 'tencent' || sec || at === 'etf' || at === 'stock' || at === 'reverse_repo') {
    const rawSec = sec || data.code_label || sc;
    if (!rawSec) return null;
    try { return 'tencent:' + normalizeSecid(rawSec); } catch (e) { return null; }
  }
  if (prov === 'icbc' || prov === 'ccb' || prov === 'cmb' || prov === 'bocwm') {
    const rawCode = sc || (data.code_label ? String(data.code_label).trim() : '') || sec;
    if (!rawCode) return null;
    return prov + ':' + canonicalizeCodeForProvider(prov, rawCode);
  }
  if (prov === 'manual') {
    const c = sc || data.name || rawPk;
    return c ? 'manual:' + String(c).trim() : null;
  }
  return null;
}

export function resolveSearchCandidate(item) {
  const it = item || {};
  const rawPk = it.provider_key ? String(it.provider_key).trim() : '';
  let provider = normProvider(it.provider);
  if (!provider && rawPk.indexOf(':') > 0) provider = normProvider(rawPk.split(':')[0]);

  let providerKey = null;
  let needsClarification = false;
  if (rawPk && rawPk.indexOf(':') > 0) {
    providerKey = canonicalProviderKey({ provider_key: rawPk });
    if (!provider) provider = providerKey.split(':')[0];
  } else if (it.provider && provider) {
    providerKey = canonicalProviderKey({
      provider,
      share_code: it.share_code,
      fund_code: it.fund_code,
      secid: it.secid,
      code: it.code_label || it.code,
      code_label: it.code_label,
      asset_type: it.asset_type || (it.candidate_type === 'market' ? 'etf' : it.candidate_type === 'fund' ? 'fund' : undefined),
    });
  }
  if (!providerKey) needsClarification = true;

  let codeLabel = it.code_label || it.share_code || it.fund_code || it.secid || '';
  if (provider === 'icbc' && codeLabel) codeLabel = canonicalizeCodeForProvider('icbc', codeLabel);
  if (!codeLabel && providerKey) codeLabel = providerKey.split(':').slice(1).join(':');

  let shareCode = it.share_code || '';
  if (provider === 'icbc' && shareCode) shareCode = canonicalizeCodeForProvider('icbc', shareCode);
  if (!shareCode && provider && provider !== 'tencent' && provider !== 'fund' && codeLabel) shareCode = codeLabel;

  const fundCode = it.fund_code || (provider === 'fund' && /^\d{6}$/.test(codeLabel) ? codeLabel : '');
  let assetType = it.asset_type || '';
  if (!assetType) {
    if (provider === 'fund' || it.candidate_type === 'fund') assetType = 'fund';
    else if (provider === 'tencent' || it.candidate_type === 'market') assetType = 'etf';
    else if (provider === 'icbc' || provider === 'ccb' || provider === 'cmb' || provider === 'bocwm' || it.candidate_type === 'bank_wealth') assetType = 'bank_wealth';
  }
  let unitKind = it.unit_kind || it.unitKind || '';
  if (!unitKind) {
    if (it.fund_type && String(it.fund_type).indexOf('货币') >= 0) unitKind = 'income';
    else if (assetType === 'money_fund') unitKind = 'income';
    else if (assetType === 'etf' || assetType === 'stock') unitKind = 'market';
    else unitKind = 'nav';
  }

  const title = it.title || it.name || codeLabel || String(it.name || '');
  const subtitle = it.subtitle || [
    codeLabel ? '代码 ' + codeLabel : '',
    it.manager_org || it.channel_org || it.source_tag || '',
  ].filter(Boolean).join(' · ') || (needsClarification ? '缺少机构来源，请确认产品所属机构' : '');

  const out = {
    provider_key: providerKey,
    provider: provider || (it.provider || ''),
    code_label: codeLabel,
    title,
    subtitle,
    unit_kind: unitKind,
    asset_type: assetType || 'fund',
    share_code: shareCode,
    fund_code: fundCode,
    manager_org: it.manager_org || '',
    risk_level: it.risk_level || '',
    open_status: it.open_status || '',
    nav_date: it.nav_date || it.as_of || null,
    latest_nav: it.latest_nav !== undefined ? it.latest_nav : (it.nav !== undefined ? it.nav : (it.unit_nav !== undefined ? it.unit_nav : null)),
    wanshou: it.wanshou !== undefined ? it.wanshou : null,
    yield7d_pct: it.yield7d_pct !== undefined ? it.yield7d_pct : null,
    data_tier: it.data_tier || (it.in_snapshot || it.in_curve_pool ? 'full_series' : (it.in_cross_section ? 'cross_section' : 'none')),
    in_cross_section: Boolean(it.in_cross_section !== undefined ? it.in_cross_section : it.in_snapshot),
    in_curve_pool: Boolean(it.in_curve_pool !== undefined ? it.in_curve_pool : it.in_snapshot),
    action_label: it.action_label || (needsClarification ? '确认机构后添加' : '加入自选'),
  };
  if (it.secid) out.secid = it.secid;
  if (it.reg_code) out.reg_code = it.reg_code;
  if (needsClarification) {
    out.needs_clarification = true;
    if (!it.provider) out.subtitle = (subtitle ? subtitle + ' · ' : '') + '未标明机构来源（禁止默认中银），请人工确认 provider';
  }
  return out;
}
