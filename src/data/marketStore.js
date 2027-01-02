// NavPulse v2 前端公开行情数据层：紧凑截面 + 按需曲线桶 + 倒排索引搜索 + 本地缓存 + 订阅回填
// 严格遵循 src/contracts/SHARDS.md 与 INTERFACES.md 第 5 节
import { bucketOf, unpackCurve, decodeCrossRow, crossRowToInstrumentParts } from './shardCodec.js';
import { cacheGet, cacheSet, cachePruneShards } from './persistentCache.js';
import { getSortValue, classifyFundCategory, matchHorizon } from './metricPresentation.js';

export const DEFAULT_PRIMARY_SHARDS = 'https://navpulse-market.pages.dev/';
export const DEFAULT_SYNC_API = 'https://navpulse-sync-web.pages.dev';
export const DEFAULT_FALLBACK_SHARDS = './data/shards/';

// 截面组注册表：组名 -> 来源前缀与订阅提示；未知组/前缀回退为组名本身
export const GROUP_META = {
  funds: { source: 'fund', prefixes: ['fund', 'funds'], providerHints: ['fund'], label: '基金' },
  icbc: { source: 'icbc', prefixes: ['icbc'], providerHints: ['icbc'], label: '工银理财' },
  ccb: { source: 'ccb', prefixes: ['ccb'], providerHints: ['ccb'], label: '建信理财' },
  cmb: { source: 'cmb', prefixes: ['cmb'], providerHints: ['cmb'], label: '招银理财' },
  bocwm: { source: 'bocwm', prefixes: ['bocwm', 'boc'], providerHints: ['bocwm'], label: '中银理财' },
  etfs: { source: 'tencent', prefixes: ['tencent', 'etf', 'etfs'], providerHints: ['tencent'], label: '场内 ETF' },
};

const SUBSCRIBE_PROVIDER_HINTS = new Set(Object.values(GROUP_META).flatMap((m) => m.providerHints || []));

export function groupNameForKey(groupOrPrefix) {
  const key = String(groupOrPrefix || '').trim();
  if (!key) return '';
  if (GROUP_META[key]) return key;
  for (const [g, meta] of Object.entries(GROUP_META)) {
    if ((meta.prefixes || []).includes(key) || meta.source === key) return g;
  }
  return key;
}

function stripLeadingSlash(s) { return String(s || '').replace(/^\/+/, ''); }

export function resolveShardPath(path, manifest) {
  const sb = manifest && typeof manifest.shard_base === 'string' ? manifest.shard_base.trim() : '';
  if (!sb || path === 'manifest.json') return path;
  const pStr = String(path || '');
  const sbClean = stripLeadingSlash(sb);
  if (!sbClean) return path;
  if (pStr.startsWith(sb) || stripLeadingSlash(pStr).startsWith(sbClean)) return path;
  const basePart = sbClean.endsWith('/') ? sbClean : sbClean + '/';
  return basePart + stripLeadingSlash(pStr);
}

function resolvePrimaryShardsBase(options) {
  let lsBase = '';
  if (typeof window !== 'undefined') {
    try {
      const ls = window.localStorage;
      if (ls && typeof ls.getItem === 'function') {
        const raw = ls.getItem('navpulse_shards_base_override');
        if (typeof raw === 'string') {
          const v = raw.trim();
          if (v.startsWith('https://') || v.startsWith('./')) lsBase = v;
        }
      }
    } catch (e) {}
  }
  const winBase = typeof window !== 'undefined' ? window.NAVPULSE_DATA_BASE : '';
  return (options.shardsBase || lsBase || winBase || DEFAULT_PRIMARY_SHARDS);
}

async function sha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function stripTrailingSlash(s) { return String(s || '').replace(/\/+$/, '') + '/'; }

function localTodayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function getDefaultAliases() {
  return { WFDY1D1A01: 'icbc:WFDY1D1A' };
}

export function createMarketStore(options = {}) {
  const store = {
    manifest: null,
    aliases: Object.assign(getDefaultAliases(), options.aliases || {}),
    primaryBase: stripTrailingSlash(resolvePrimaryShardsBase(options)),
    fallbackBase: stripTrailingSlash(options.fallbackShardsBase || DEFAULT_FALLBACK_SHARDS),
    syncApiBase: String(options.syncApiBase || (typeof window !== 'undefined' && window.NAVPULSE_SYNC_API) || DEFAULT_SYNC_API).replace(/\/+$/, ''),
    legacySnapshot: null,
    _ready: null,
    _activeBase: null,
    _activeShardBase: '',
    _legacyCurveCache: new Map(),
    _curveBucketsLoaded: new Map(),   // bucket -> { hash, data: {pk: packedCurve}, unpacked: {pk: unpacked} }
    _crossParts: new Map(),           // group -> array of part arrays (raw 13-col rows)
    _crossByKey: new Map(),           // provider_key -> 13-col cross row
    _crossKeysByGroup: new Map(),     // group -> Set<provider_key>，用于刷新/重载时精确清理该组旧贡献
    _crossGroupsLoaded: new Set(),
    _crossLoadPromises: new Map(),
    _crossIndexByCode: new Map(),     // codeLower -> array of provider_keys
    _rowBlockCache: new Map(),        // blockStart -> rows array (decoded or raw? store raw rows array)
    _charShardCache: new Map(),       // bucket -> object {char: ids[]}
    _cpShardCache: new Map(),         // prefix -> ids[]
    _searchSeq: 0,
    _status: { generated_at: '', sources_health: [], curve_instruments_count: 0, cross_section_instruments_count: 0, using_fallback: false },

    async init() {
      if (this._ready) return this._ready;
      this._ready = this._initInternal();
      return this._ready;
    },

    async _initInternal() {
      // 1. 拉取主 manifest（主源优先，失败回退同源 ./data/shards/）
      const manifest = await this._fetchManifest();
      if (manifest && manifest.schema === 2) {
        this.manifest = manifest;
      } else if (!manifest) {
        // 尚无 v2 分片时尝试纯 v1 快照兜底（平滑过渡）
        this._status.using_fallback = true;
      }
      await this._pruneStaleShardCache(this.manifest);
      await this._loadAliasesSafe();
      // 并行预加载 ETF 截面、legacy 快照（小）与用户持有/自选相关的曲线桶在第一次 buildInstruments 时触发
      if (this.manifest && this.manifest.cross_section && this.manifest.cross_section.etfs) {
        this._loadCrossGroup('etfs').catch(() => {});
      }
      return this.getStatus();
    },

    async _fetchManifest() {
      const bases = [this.primaryBase, this.fallbackBase];
      for (let i = 0; i < bases.length; i++) {
        const base = bases[i];
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), i === 0 ? 4500 : 6000);
        try {
          const r = await fetch(base + 'manifest.json', { signal: ctrl.signal, cache: 'no-cache' });
          clearTimeout(timer);
          if (r.ok) {
            const j = await r.json();
            if (j && j.schema === 2) {
              this._activeBase = base;
              this._activeShardBase = j.shard_base || '';
              this._status.generated_at = j.generated_at || '';
              this._status.sources_health = j.sources_health || [];
              this._status.using_fallback = i === 1;
              return j;
            }
          }
        } catch (e) {
          clearTimeout(timer);
        }
      }
      // 兼容过渡：尝试同源 v1 snapshot.json 作为 legacy 资产包
      try {
        const r = await fetch('./data/snapshot.json', { cache: 'no-cache' });
        if (r.ok) {
          this.legacySnapshot = await r.json();
          this._status.generated_at = this.legacySnapshot.generated_at || '';
        }
      } catch (e) {}
      return null;
    },

    async _loadAliasesSafe() {
      if (!this.manifest || !this.manifest.aliases || !this.manifest.aliases.hash) return;
      const cached = await cacheGet('aliases:' + this.manifest.aliases.hash);
      if (cached && typeof cached === 'object') {
        this.aliases = Object.assign(getDefaultAliases(), cached);
        return;
      }
      try {
        const j = await this._fetchJsonShard('aliases.json', this.manifest.aliases.hash, 5000, { verifySha: false });
        if (j && typeof j === 'object') {
          this.aliases = Object.assign(getDefaultAliases(), j);
          cacheSet('aliases:' + this.manifest.aliases.hash, j).catch(() => {});
        }
      } catch (e) {}
    },

    _manifestShardKeepKeys(manifest) {
      const keep = new Set();
      if (!manifest || typeof manifest !== 'object') return keep;
      const cs = manifest.cross_section || {};
      for (const g of Object.keys(cs)) {
        const grp = cs[g] || {};
        const parts = Array.isArray(grp.parts) ? grp.parts : [];
        parts.forEach((p, idx) => {
          const h = (grp.part_shas && grp.part_shas[idx]) || grp.hash;
          if (p && h) keep.add(`shard:${p}:${h}`);
        });
      }
      const hashes = (manifest.curve_buckets && manifest.curve_buckets.hashes) || {};
      for (const b of Object.keys(hashes)) {
        if (hashes[b]) keep.add(`shard:curves/${b}.json:${hashes[b]}`);
      }
      if (manifest.aliases && manifest.aliases.hash) keep.add(`shard:aliases.json:${manifest.aliases.hash}`);
      const si = manifest.search_index;
      if (si && si.hash) {
        const count = Number(si.count) || 0;
        const bs = Number(si.block_size) || 1000;
        if (count > 0 && bs > 0 && count <= 10000000) {
          for (let start = 0; start < count; start += bs) keep.add(`shard:search/rows/${start}.json:${si.hash}`);
        }
        const cb = Math.min(256, Math.max(0, Number(si.char_buckets) || 64));
        for (let i = 0; i < cb; i++) keep.add(`shard:search/char/${i}.json:${si.hash}`);
        if (Array.isArray(si.cp_prefixes)) {
          for (const p2 of si.cp_prefixes) {
            if (p2) keep.add(`shard:search/cp/${String(p2).toLowerCase()}.json:${si.hash}`);
          }
        }
      }
      return keep;
    },

    async _pruneStaleShardCache(manifest) {
      const ver = manifest && manifest.version ? String(manifest.version) : '';
      if (!ver) return;
      try {
        const prevVer = await cacheGet('meta:manifest_version');
        if (prevVer !== ver) {
          await cachePruneShards(this._manifestShardKeepKeys(manifest), 400);
          await cacheSet('meta:manifest_version', ver);
        }
      } catch (e) {}
    },

    // 拉取一个 JSON 分片：优先读 IndexedDB 哈希缓存，再拉主源（带 ?v=hash 防边缘缓存旧内容），失败回退备用源
    async _fetchJsonShard(path, expectedHash, timeoutMs = 8000, opts) {
      if (expectedHash) {
        const ck = `shard:${path}:${expectedHash}`;
        const cached = await cacheGet(ck);
        if (cached !== undefined) return cached;
      }
      const bases = [];
      if (this._activeBase) bases.push(this._activeBase);
      if (bases.indexOf(this.primaryBase) < 0) bases.push(this.primaryBase);
      if (bases.indexOf(this.fallbackBase) < 0) bases.push(this.fallbackBase);
      const verifyEnabled = !(opts === false || (opts && opts.verifySha === false));
      const canVerifySha = verifyEnabled && typeof expectedHash === 'string' && /^[0-9a-fA-F]{64}$/.test(expectedHash) &&
        typeof globalThis.crypto !== 'undefined' && !!globalThis.crypto.subtle && typeof globalThis.crypto.subtle.digest === 'function';
      let lastErr = null;
      for (let i = 0; i < bases.length; i++) {
        const base = bases[i];
        const isFallback = base === this.fallbackBase;
        const relPath = isFallback ? path : resolveShardPath(path, this.manifest);
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const url = base + relPath + (expectedHash ? `?v=${encodeURIComponent(expectedHash)}` : '');
          const r = await fetch(url, { signal: ctrl.signal, cache: 'no-cache' });
          if (r.status === 404 && path.startsWith('search/cp/') && !isFallback) { clearTimeout(timer); return []; }
          if (!r.ok) { clearTimeout(timer); lastErr = new Error('HTTP ' + r.status); continue; }
          let j;
          if (canVerifySha) {
            const hasText = typeof r.text === 'function';
            const text = hasText ? await r.text() : JSON.stringify(await r.json());
            const digestHex = await sha256Hex(text);
            if (digestHex !== expectedHash.toLowerCase()) {
              clearTimeout(timer);
              lastErr = new Error('分片 SHA-256 校验失败: ' + path);
              continue;
            }
            j = JSON.parse(text);
          } else {
            j = typeof r.json === 'function' ? await r.json() : JSON.parse(await r.text());
          }
          clearTimeout(timer);
          // 备用源（同源镜像）可能是旧版 manifest 对应的分片，绝不写入主源新哈希的缓存键以防跨版本污染
          if (expectedHash && !isFallback) cacheSet(`shard:${path}:${expectedHash}`, j).catch(() => {});
          if (isFallback) this._status.using_fallback = true;
          return j;
        } catch (e) {
          clearTimeout(timer);
          lastErr = e;
        }
      }
      // 全源失败直接抛错，由搜索/截面调用方决定降级且绝不缓存失败结果（下次可重试）
      throw lastErr || new Error('分片加载失败: ' + path);
    },

    _removeCrossGroupFromIndex(group) {
      const prevKeys = this._crossKeysByGroup.get(group);
      if (!prevKeys) return;
      for (const k of prevKeys) {
        const row = this._crossByKey.get(k);
        this._crossByKey.delete(k);
        if (row && Array.isArray(row)) {
          const codeLow = String(row[1] || '').toLowerCase();
          const list = codeLow ? this._crossIndexByCode.get(codeLow) : null;
          if (list) {
            const next = list.filter((x) => x !== k);
            if (next.length) this._crossIndexByCode.set(codeLow, next);
            else this._crossIndexByCode.delete(codeLow);
          }
        }
      }
      this._crossKeysByGroup.delete(group);
    },

    async _loadCrossGroup(group) {
      if (this._crossGroupsLoaded.has(group)) return;
      if (this._crossLoadPromises.has(group)) return this._crossLoadPromises.get(group);
      const grp = this.manifest && this.manifest.cross_section && this.manifest.cross_section[group];
      if (!grp || !Array.isArray(grp.parts) || !grp.parts.length) {
        this._crossGroupsLoaded.add(group);
        return;
      }
      const p = (async () => {
        const partArrays = [];
        let okParts = 0, failParts = 0;
        // 并行度限制 3，避免瞬时同时拉十几个分片占用带宽；每片写入内存缓存
        for (let i = 0; i < grp.parts.length; i += 3) {
          const slice = grp.parts.slice(i, i + 3);
          const res = await Promise.all(slice.map((partPath, offset) => {
            const idx = i + offset;
            const partSha = grp.part_shas && grp.part_shas[idx];
            return this._fetchJsonShard(partPath, partSha || grp.hash, 12000, partSha ? undefined : { verifySha: false })
              .then((arr) => { okParts++; return Array.isArray(arr) ? arr : []; })
              .catch(() => { failParts++; return null; });
          }));
          res.forEach((arr) => { if (Array.isArray(arr)) partArrays.push(arr); });
          await sleep(0); // 让出主线程给交互/绘制
        }
        // 若组内部分片加载失败：已有旧完整数据时保留旧数据不动；不标记 _crossGroupsLoaded，下次调用可重试
        if (failParts > 0 && this._crossParts.has(group)) return;
        this._crossParts.set(group, partArrays);
        if (failParts === 0 || okParts > 0) {
          if (failParts === 0) this._crossGroupsLoaded.add(group);
        }
        this._removeCrossGroupFromIndex(group);
        const keySet = new Set();
        for (const arr of partArrays) {
          for (const row of arr) {
            if (!Array.isArray(row) || !row[0]) continue;
            const k = row[0];
            keySet.add(k);
            this._crossByKey.set(k, row);
            const codeLow = String(row[1] || '').toLowerCase();
            if (codeLow) {
              let list = this._crossIndexByCode.get(codeLow);
              if (!list) { list = []; this._crossIndexByCode.set(codeLow, list); }
              if (list.indexOf(k) < 0) list.push(k);
            }
          }
        }
        this._crossKeysByGroup.set(group, keySet);
        this._status.cross_section_instruments_count = this._crossByKey.size;
      })();
      this._crossLoadPromises.set(group, p);
      try { await p; } finally { this._crossLoadPromises.delete(group); }
    },

    async ensureCrossGroupsLoaded(groups) {
      await this.init();
      await Promise.all((groups || Object.keys((this.manifest && this.manifest.cross_section) || {})).map((g) => this._loadCrossGroup(g)));
    },

    async ensureCurveBucketsFor(providerKeys) {
      await this.init();
      if (!this.manifest || !this.manifest.curve_buckets || !this.manifest.curve_buckets.hashes) return;
      const hashes = this.manifest.curve_buckets.hashes;
      const needed = new Map();
      const uniq = Array.from(new Set((providerKeys || []).filter(Boolean)));
      for (const pk of uniq) {
        const b = String(bucketOf(pk));
        const h = hashes[b];
        if (!h) continue;
        const cur = this._curveBucketsLoaded.get(b);
        if (cur && cur.hash === h) continue;
        if (!needed.has(b)) needed.set(b, h);
      }
      const entries = Array.from(needed.entries());
      for (let i = 0; i < entries.length; i += 4) {
        const batch = entries.slice(i, i + 4);
        await Promise.all(batch.map(async ([b, h]) => {
          try {
            const data = await this._fetchJsonShard(`curves/${b}.json`, h, 10000, { verifySha: false });
            const unpacked = {};
            if (data && typeof data === 'object') {
              Object.keys(data).forEach((pk) => { unpacked[pk] = unpackCurve(data[pk]); });
            }
            this._curveBucketsLoaded.set(b, { hash: h, data: data || {}, unpacked });
          } catch (e) {}
        }));
      }
      this._status.curve_instruments_count = Array.from(this._curveBucketsLoaded.values()).reduce((acc, c) => acc + Object.keys(c.data || {}).length, 0);
    },

    async _ensureLegacySnapshot() {
      if (this.legacySnapshot || this._legacyTried) return;
      this._legacyTried = true;
      try {
        const r = await fetch('./data/snapshot.json', { cache: 'no-cache' });
        if (r.ok) this.legacySnapshot = await r.json();
      } catch (e) {}
    },

    _getLegacyCurveUnpacked(pk) {
      if (this._legacyCurveCache.has(pk)) return this._legacyCurveCache.get(pk);
      if (!this.legacySnapshot || !Array.isArray(this.legacySnapshot.instruments)) return null;
      const it = this.legacySnapshot.instruments.find((x) => x.provider_key === pk);
      if (!it) return null;
      const pm = {}, im = {}, cm = {}, series = [];
      (it.series || []).forEach((s) => {
        if (s.unit_nav !== undefined && s.unit_nav !== null) {
          pm[s.date] = s.unit_nav;
          series.push({ date: s.date, unit_nav: s.unit_nav, acc_nav: s.acc_nav || s.unit_nav, change_pct: s.change_pct !== undefined ? s.change_pct : null });
        }
        if (s.wanshou !== undefined && s.wanshou !== null) {
          im[s.date] = { wanshou: s.wanshou, yield7d_pct: s.yield7d_pct !== undefined ? s.yield7d_pct : null };
          series.push({ date: s.date, wanshou: s.wanshou, yield7d_pct: s.yield7d_pct });
        }
        if (s.change_pct !== undefined && s.change_pct !== null) cm[s.date] = s.change_pct;
      });
      series.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const out = { unit_kind: it.unit_kind || 'nav', price_map: pm, income_map: im, change_pct_map: cm, series, legacy: it };
      this._legacyCurveCache.set(pk, out);
      return out;
    },

    async getInstrumentBundle(providerKey) {
      const pk = String(providerKey || '');
      if (!pk) return null;
      const grp = groupNameForKey(pk.split(':')[0]);
      await Promise.all([
        this.ensureCurveBucketsFor([pk]),
        grp ? this._loadCrossGroup(grp).catch(() => {}) : Promise.resolve(),
        this._ensureLegacySnapshot(),
      ]);
      return this._composeInstrumentSync(pk, null);
    },

    _composeInstrumentSync(pk, localExtra) {
      const b = String(bucketOf(pk));
      const cBucket = this._curveBucketsLoaded.get(b);
      let curve = (cBucket && cBucket.unpacked && cBucket.unpacked[pk]) || null;
      const crossRow = this._crossByKey.get(pk);
      const crossDecoded = crossRow ? decodeCrossRow(crossRow) : null;
      const crossInst = crossDecoded ? crossRowToInstrumentParts(crossDecoded, localExtra) : null;
      const legacy = this._getLegacyCurveUnpacked(pk);

      // 选基础曲线来源：优先 v2 曲线桶，缺失回退 legacy 快照曲线
      if (!curve && legacy) curve = legacy;
      const base = crossInst ? Object.assign({}, crossInst) : {
        provider_key: pk, name: pk.split(':')[1] || pk, asset_type: 'bank_wealth',
        unit_kind: pk.startsWith('fund:') ? 'nav' : 'nav', currency: 'CNY', price_map: {}, income_map: {}, change_pct_map: {},
        data_tier: 'directory_only', cross_info: {},
        term_text: (localExtra && localExtra.term_text) || '',
        min_buy: (localExtra && localExtra.min_buy !== undefined) ? localExtra.min_buy : null,
        ret_7d_pct: (localExtra && localExtra.ret_7d_pct) ?? null,
        ret_1m_pct: (localExtra && localExtra.ret_1m_pct) ?? null,
        ret_3m_pct: (localExtra && localExtra.ret_3m_pct) ?? null,
        ret_1y_pct: (localExtra && localExtra.ret_1y_pct) ?? null,
      };
      if (!base.name || base.name === pk.split(':')[1]) {
        if (localExtra && localExtra.name) base.name = localExtra.name;
        else if (curve && curve.legacy && curve.legacy.name) base.name = curve.legacy.name;
      }

      // 单位口径优先级：本地已验证主档/手建主档 > 截面口径 > 曲线自身口径 > 默认 nav；绝不在有 income 曲线时误判为净值型
      const resolvedUk = (localExtra && localExtra.unit_kind) || base.unit_kind || (curve && curve.unit_kind) || 'nav';
      base.unit_kind = resolvedUk;
      if (!crossInst) {
        if (pk.startsWith('fund:')) base.asset_type = resolvedUk === 'income' ? 'money_fund' : 'fund';
        else base.asset_type = base.asset_type || 'bank_wealth';
      }

      const todayStr = localTodayIso();
      const rawPrice = Object.assign({}, (curve && curve.price_map) || {}, base.price_map || {});
      const rawIncome = Object.assign({}, (curve && curve.income_map) || {}, base.income_map || {});
      const rawChg = Object.assign({}, (curve && curve.change_pct_map) || {}, base.change_pct_map || {});
      // 节假日预披露的未来归属日（如 2027-01-03）不进入估值 price_map/income_map，避免污染最新净值与昨日收益
      const price_map = {}, income_map = {}, change_pct_map = {};
      for (const d of Object.keys(rawPrice)) if (d <= todayStr) price_map[d] = rawPrice[d];
      for (const d of Object.keys(rawIncome)) if (d <= todayStr) income_map[d] = rawIncome[d];
      for (const d of Object.keys(rawChg)) if (d <= todayStr) change_pct_map[d] = rawChg[d];

      // 截面最新点若比曲线更晚，补充进去（分片追加的新披露立即生效）；若曲线含节假日预披露更晚的归属日，曲线点保留由核心按 anchor 过滤
      let series = [];
      const allDates = Array.from(new Set([...Object.keys(price_map), ...Object.keys(income_map)])).sort();
      for (const d of allDates) {
        if (income_map[d]) series.push({ date: d, wanshou: income_map[d].wanshou, yield7d_pct: income_map[d].yield7d_pct });
        else if (price_map[d] !== undefined) series.push({ date: d, unit_nav: price_map[d], acc_nav: price_map[d], change_pct: change_pct_map[d] !== undefined ? change_pct_map[d] : null });
      }

      let dataTier = base.data_tier || 'manual';
      if (curve && curve.series && curve.series.length >= 5) dataTier = 'full_series';
      else if (allDates.length > 0) dataTier = 'cross_section';
      else if (!dataTier || dataTier === 'none') dataTier = localExtra ? 'manual' : 'directory_only';

      const meta = Object.assign({}, (localExtra && localExtra.meta) || {});
      if (crossDecoded && crossDecoded.reg_code && !base.reg_code) base.reg_code = crossDecoded.reg_code;
      base.reg_code = base.reg_code || (legacy && legacy.legacy && legacy.legacy.reg_code) || '';

      const out = Object.assign(base, {
        price_map,
        income_map,
        change_pct_map,
        series,
        data_tier: dataTier,
        has_curve: !!(curve && curve.series && curve.series.length),
        curve_points: curve && curve.series ? curve.series.length : 0,
      });
      if (localExtra) {
        if (localExtra.channel_org) out.channel_org = localExtra.channel_org;
        if (localExtra.currency) out.currency = localExtra.currency;
        if (localExtra.manager_org && !out.manager_org) out.manager_org = localExtra.manager_org;
        if (localExtra.unit_kind) out.unit_kind = localExtra.unit_kind;
        out.meta = meta;
      } else {
        out.meta = Object.assign({}, base.meta || {}, meta);
      }
      return out;
    },

    async buildInstrumentsForLedger(localState) {
      await this.init();
      await this._ensureLegacySnapshot();
      localState = localState || {};
      const keys = new Set();
      (localState.watchlist || []).forEach((k) => keys.add(String(k)));
      (localState.transactions || []).forEach((t) => { if (t.instrument_id !== undefined && t.instrument_id !== null) keys.add(String(t.instrument_id)); });
      (localState.balances || []).forEach((b) => { if (b.instrument_id !== undefined && b.instrument_id !== null) keys.add(String(b.instrument_id)); });
      const extraByKey = new Map();
      (localState.instruments_extra || []).forEach((it) => {
        if (!it || !it.provider_key) return;
        keys.add(String(it.provider_key));
        extraByKey.set(String(it.provider_key), it);
      });
      // 确保自选/持仓相关截面组已在内存（至少 funds/ccb/cmb 常用组后台快速拉，但首次立即有 legacy+已载截面不等大组阻塞）
      const needGroups = new Set(['etfs']);
      Array.from(keys).forEach((pk) => {
        const prefix = pk.split(':')[0];
        if (prefix) needGroups.add(groupNameForKey(prefix));
      });
      await this.ensureCurveBucketsFor(Array.from(keys));
      await Promise.all(Array.from(needGroups).map((g) => this._loadCrossGroup(g).catch(() => {})));

      const outMap = new Map();
      Array.from(keys).forEach((pk) => {
        if (!pk || pk.indexOf(':') < 0) return; // 跳过非标准键，避免错配污染账本
        outMap.set(pk, this._composeInstrumentSync(pk, extraByKey.get(pk) || null));
      });
      // 把 legacy 快照里的标的也放入候选全集供选品列表展示（是否展示自选由 watchlist 决定）
      if (this.legacySnapshot && Array.isArray(this.legacySnapshot.instruments)) {
        for (const li of this.legacySnapshot.instruments) {
          if (li.provider_key && !outMap.has(li.provider_key)) {
            outMap.set(li.provider_key, this._composeInstrumentSync(li.provider_key, null));
          }
        }
      }
      // 应用手工补录净值/收益（用户手动输入优先级最高）
      const cn = localState.custom_navs || {};
      const ci = localState.custom_incomes || {};
      const mo = localState.meta_overrides || {};
      for (const [pk, obj] of outMap.entries()) {
        if (cn[pk]) Object.assign(obj.price_map, cn[pk]);
        if (ci[pk]) Object.assign(obj.income_map, ci[pk]);
        if (mo[pk]) {
          Object.assign(obj.meta, mo[pk]);
          if (mo[pk].unit_kind) obj.unit_kind = mo[pk].unit_kind;
        }
      }
      return Array.from(outMap.values());
    },

    async getSeries(providerKey, days = 120) {
      const inst = await this.getInstrumentBundle(providerKey);
      if (!inst) return { instrument: null, series_kind: 'nav', series: [], metrics: {} };
      const isInc = inst.unit_kind === 'income';
      let s = inst.series || [];
      if (days && days > 0) s = s.slice(-days);
      return { instrument: inst, series_kind: isInc ? 'income' : 'nav', series: s, metrics: { as_of: isInc ? Object.keys(inst.income_map).sort().pop() || '' : Object.keys(inst.price_map).sort().pop() || '' } };
    },

    _rowToCandidate(row, extraNote) {
      const c = decodeCrossRow(row);
      if (!c) return null;
      const b = String(bucketOf(c.provider_key));
      const cb = this._curveBucketsLoaded.get(b);
      const hasCurve = (cb && cb.unpacked && cb.unpacked[c.provider_key] && (cb.unpacked[c.provider_key].series || []).length >= 5) ||
        (!!this._getLegacyCurveUnpacked(c.provider_key) && this._getLegacyCurveUnpacked(c.provider_key).series.length >= 5);
      const dataTier = hasCurve ? 'full_series' : (c.nav_date ? 'cross_section' : 'directory_only');
      const isFund = c.provider === 'fund' || c.provider_key.indexOf('fund:') === 0;
      const ukTxt = c.unit_kind === 'income' ? '万份收益型' : '净值型';
      let valTxt = '';
      if (c.unit_kind === 'income' && c.wanshou !== null) valTxt = `万份收益 ${c.wanshou}${c.yield7d_pct !== null ? ` · 7日 ${c.yield7d_pct}%` : ''}`;
      else if (c.unit_nav !== null) valTxt = `最新净值 ${c.unit_nav}`;
      const openTxt = c.open_status === 'open' ? '开放中' : c.open_status === 'unopen' ? '未开放' : '';
      const subParts = [c.code, c.manager_short || c.provider, ukTxt];
      if (valTxt) subParts.push(valTxt);
      if (c.nav_date) subParts.push(`归属 ${c.nav_date}`);
      if (c.risk_level) subParts.push(c.risk_level);
      if (openTxt) subParts.push(openTxt);
      if (dataTier === 'full_series') subParts.push('含历史曲线');
      else if (dataTier === 'cross_section') subParts.push('截面自动更新');
      else subParts.push('仅目录(点击订阅曲线)');
      if (extraNote) subParts.push(extraNote);
      return {
        provider_key: c.provider_key,
        candidate_type: isFund ? 'fund' : c.provider === 'tencent' ? 'market' : 'bank_wealth',
        provider: c.provider,
        title: c.name,
        subtitle: subParts.join(' · '),
        code_label: c.code,
        share_code: isFund ? '' : c.code,
        fund_code: isFund ? c.code : '',
        unit_kind: c.unit_kind === 'market' ? 'market' : c.unit_kind,
        asset_type: isFund ? (c.unit_kind === 'income' ? 'money_fund' : 'fund') : (c.provider === 'tencent' ? 'etf' : 'bank_wealth'),
        manager_org: c.manager_short,
        risk_level: c.risk_level,
        open_status: c.open_status,
        latest_nav: c.unit_nav,
        wanshou: c.wanshou,
        yield7d_pct: c.yield7d_pct,
        nav_date: c.nav_date,
        ret_7d_pct: c.ret_7d_pct,
        ret_1m_pct: c.ret_1m_pct,
        ret_3m_pct: c.ret_3m_pct,
        ret_1y_pct: c.ret_1y_pct,
        drawdown_60d_pct: c.drawdown_60d_pct,
        metrics: c.drawdown_60d_pct !== null ? { drawdown_60d_pct: c.drawdown_60d_pct, as_of: c.nav_date } : undefined,
        term_text: c.term_text || '',
        min_buy: c.min_buy,
        reg_code: c.reg_code || '',
        data_tier: dataTier,
        in_cross_section: dataTier !== 'directory_only',
        in_curve_pool: hasCurve,
        action_label: dataTier === 'directory_only' ? '添加并订阅曲线' : '添加',
      };
    },

    _mergeRankAndDedupe(cands, qLower, limit) {
      const map = new Map();
      for (const c of cands) {
        if (!c || !c.provider_key || c.provider_key.indexOf(':') < 0) continue;
        const prev = map.get(c.provider_key);
        if (!prev || (c.data_tier === 'full_series' && prev.data_tier !== 'full_series')) map.set(c.provider_key, c);
      }
      const arr = Array.from(map.values());
      const codeQ = String(qLower || '').replace(/^.*:/, '');
      const score = (c) => {
        const code = String(c.code_label || '').toLowerCase();
        const name = String(c.title || '').toLowerCase();
        let s = 0;
        if (code === codeQ || c.provider_key.toLowerCase() === qLower) s += 100000;
        else if (code.startsWith(codeQ) && codeQ) s += 8000;
        else if (name.startsWith(codeQ) && codeQ) s += 5000;
        else if (name.includes(codeQ) || code.includes(codeQ)) s += 1000;
        if (c.data_tier === 'full_series') s += 120;
        if (c.open_status === 'open') s += 60;
        if (c.nav_date) s += 30;
        s -= Math.min(name.length, 100);
        return s;
      };
      arr.sort((a, b) => score(b) - score(a));
      return arr.slice(0, limit);
    },

    async _searchByInvertedIndex(q, qLower, limit) {
      await this.init();
      if (!this.manifest || !this.manifest.search_index || !this.manifest.search_index.hash) return [];
      const sHash = this.manifest.search_index.hash;
      const idsSet = new Set();
      let needRowIds = [];
      const hasNonAscii = /[^\x00-\x7F]/.test(q);

      const loadRowBlocksForIds = async (idList, maxIds = 4000) => {
        const ids = idList.slice(0, maxIds);
        const blockSet = new Set(ids.map((id) => Math.floor(id / 1000) * 1000));
        const blocks = Array.from(blockSet).slice(0, 8);
        const rowsById = new Map();
        await Promise.all(blocks.map(async (bs) => {
          const rows = await this._getRowBlock(bs);
          for (const r of rows) rowsById.set(r.__id, r);
        }));
        const out = [];
        for (const id of ids) { if (rowsById.has(id)) out.push(rowsById.get(id)); }
        return out;
      };

      if (hasNonAscii) {
        const chars = Array.from(new Set(Array.from(q).filter((ch) => !/[\dA-Za-z\s()（）\-.,:;]/.test(ch))));
        if (!chars.length) return [];
        const useChars = chars.slice(0, 4);
        const lists = [];
        for (const ch of useChars) {
          const b = ch.codePointAt(0) % 64;
          const shard = await this._getCharShard(b);
          const arr = (shard && shard[ch]) || [];
          lists.push(arr);
        }
        // 以最短 posting 列表为基准求交集
        lists.sort((a, b) => a.length - b.length);
        if (!lists[0].length) return [];
        const otherSets = lists.slice(1).map((l) => new Set(l));
        const cand = [];
        for (const id of lists[0]) {
          let ok = true;
          for (const s of otherSets) { if (!s.has(id)) { ok = false; break; } }
          if (ok) cand.push(id);
          if (cand.length >= 4000) break;
        }
        if (!cand.length) return [];
        const rows = await loadRowBlocksForIds(cand, 4000);
        const exact = [];
        for (const r of rows) {
          const name = String(r[2] || '').toLowerCase();
          if (name.includes(qLower)) exact.push(r);
        }
        exact.forEach((r) => idsSet.add(r.__id));
        needRowIds = Array.from(idsSet);
        return this._candsFromRowsByIds(needRowIds, qLower, limit);
      } else if (/^[a-z0-9]{2,24}$/i.test(q)) {
        const p2 = qLower.slice(0, 2);
        const cp = await this._getCpShard(p2);
        if (!cp || !cp.length) return [];
        const rows = await loadRowBlocksForIds(cp.slice(0, 4000), 4000);
        for (const r of rows) {
          const code = String(r[1] || '').toLowerCase();
          const name = String(r[2] || '').toLowerCase();
          if (code.includes(qLower) || name.includes(qLower)) idsSet.add(r.__id);
        }
        return this._candsFromRowsByIds(Array.from(idsSet), qLower, limit);
      }
      return [];
    },

    async _candsFromRowsByIds(ids, qLower, limit) {
      const blocks = Array.from(new Set(ids.map((id) => Math.floor(id / 1000) * 1000))).slice(0, 10);
      const rowsById = new Map();
      for (const bs of blocks) {
        const rows = await this._getRowBlock(bs);
        for (const r of rows) rowsById.set(r.__id, r);
      }
      const cands = [];
      for (const id of ids) {
        const r = rowsById.get(id);
        if (r) { const c = this._rowToCandidate(r); if (c) cands.push(c); }
      }
      return this._mergeRankAndDedupe(cands, qLower, limit);
    },

    async _getRowBlock(blockStart) {
      const key = `rows:${blockStart}:${this.manifest.search_index.hash}`;
      if (this._rowBlockCache.has(key)) return this._rowBlockCache.get(key);
      const rows = await this._fetchJsonShard(`search/rows/${blockStart}.json`, this.manifest.search_index.hash, 8000, { verifySha: false });
      // 用非枚举 __id 记录全局行号，不污染数组 JSON 序列化
      const cleanTagged = (Array.isArray(rows) ? rows : []).map((r, i) => {
        if (Array.isArray(r)) { try { Object.defineProperty(r, '__id', { value: blockStart + i, enumerable: false, configurable: true }); } catch (e) {} }
        return r;
      });
      this._rowBlockCache.set(key, cleanTagged);
      return cleanTagged;
    },

    async _getCharShard(b) {
      const key = `char:${b}:${this.manifest.search_index.hash}`;
      if (this._charShardCache.has(key)) return this._charShardCache.get(key);
      const obj = await this._fetchJsonShard(`search/char/${b}.json`, this.manifest.search_index.hash, 8000, { verifySha: false });
      this._charShardCache.set(key, obj || {});
      return this._charShardCache.get(key);
    },

    async _getCpShard(p2) {
      const key = `cp:${p2}:${this.manifest.search_index.hash}`;
      if (this._cpShardCache.has(key)) return this._cpShardCache.get(key);
      const arr = await this._fetchJsonShard(`search/cp/${p2}.json`, this.manifest.search_index.hash, 8000, { verifySha: false });
      this._cpShardCache.set(key, Array.isArray(arr) ? arr : []);
      return this._cpShardCache.get(key);
    },

    async search(query, { limit = 20 } = {}) {
      await this.init();
      const mySeq = ++this._searchSeq;
      const qRaw = String(query || '').trim();
      const qLower = qRaw.toLowerCase();
      if (!qRaw) return { items: [], hint: '' };

      // 0. 精确别名映射最高优先（WFDY1D1A01 -> icbc:WFDY1D1A 等已验证映射）
      const aliasKey = this.aliases[qRaw.toUpperCase()];
      if (aliasKey) {
        const keysToLoad = [aliasKey];
        await this.ensureCurveBucketsFor(keysToLoad);
        // 确保对应截面组加载以便取准确名称与最新净值
        const prefix = aliasKey.split(':')[0];
        await this._loadCrossGroup(groupNameForKey(prefix)).catch(() => {});
        const inst = this._composeInstrumentSync(aliasKey, null);
        const cand = {
          provider_key: aliasKey, candidate_type: inst.asset_type === 'fund' ? 'fund' : 'bank_wealth', provider: prefix,
          title: inst.name, code_label: inst.share_code || aliasKey.split(':')[1],
          subtitle: `${inst.share_code || ''} · 已按 App 展示代码自动匹配份额代码 ${aliasKey.split(':')[1]}`,
          unit_kind: inst.unit_kind, asset_type: inst.asset_type, data_tier: inst.data_tier,
          action_label: '添加', alias_matched: true,
          nav_date: inst.as_of_cross || '', risk_level: inst.risk_level || '',
          latest_nav: inst.unit_kind === 'income' ? null : (inst.cross_info && inst.cross_info.unit_nav) ?? null,
          term_text: inst.term_text || '', min_buy: inst.min_buy !== undefined ? inst.min_buy : null,
          ret_7d_pct: inst.ret_7d_pct ?? null, ret_1m_pct: inst.ret_1m_pct ?? null,
          ret_3m_pct: inst.ret_3m_pct ?? null, ret_1y_pct: inst.ret_1y_pct ?? null,
        };
        return { items: [cand], hint: `已自动匹配到份额代码 ${aliasKey.split(':')[1]}（${inst.name}），可直接添加。` };
      }

      const cands = [];
      // 1. 本地已加载截面/legacy 直接快速匹配（0 网络即时响应）
      const loadCommonGroupsFirst = ['etfs'];
      await Promise.all(loadCommonGroupsFirst.map((g) => this._loadCrossGroup(g).catch(() => {})));
      for (const [codeLow, keys] of this._crossIndexByCode.entries()) {
        if (codeLow === qLower || (codeLow.startsWith(qLower) && qLower.length >= 2)) {
          for (const k of keys) {
            const row = this._crossByKey.get(k);
            const c = this._rowToCandidate(row);
            if (c) cands.push(c);
          }
        }
        if (cands.length > 300) break;
      }

      // 2. 倒排搜索分片（任何名称子串或 2+ 位代码前缀，只拉几KB~几十KB分片）
      let invCands = [];
      try {
        invCands = await this._searchByInvertedIndex(qRaw, qLower, limit * 2);
      } catch (e) {}

      // 若搜索分片尚未生成（初次部署过渡期），并发触发常用截面组加载做本地兜底检索
      let localCands = cands;
      if (!invCands.length && !this.manifest) {
        await this.ensureCrossGroupsLoaded(['funds', 'ccb', 'cmb']).catch(() => {});
        const scanned = [];
        for (const row of this._crossByKey.values()) {
          const name = String(row[2] || '').toLowerCase();
          const code = String(row[1] || '').toLowerCase();
          if (name.includes(qLower) || code.indexOf(qLower) >= 0) {
            const c = this._rowToCandidate(row);
            if (c) scanned.push(c);
            if (scanned.length >= 200) break;
          }
        }
        localCands = localCands.concat(scanned);
      }

      // 若调用期间有更新的搜索请求发起，旧请求照常返回给带序号守卫的调用方丢弃，但标记 stale
      const merged = this._mergeRankAndDedupe(localCands.concat(invCands), qLower, limit);
      const hint = merged.length
        ? '数据来自全市场截面与公开索引；标“截面自动更新”的标的会每日自动跟随最新净值。'
        : '未在索引中直接命中。若你知道准确份额代码或 17 位产品代码，可点击“订阅回填”由云端采集器拉取。';
      return { items: merged, hint, stale: mySeq !== this._searchSeq, query_seq: mySeq };
    },

    async refresh({ force = false } = {}) {
      await this.init();
      const prevVersion = this.manifest ? this.manifest.version : '';
      const prevCurveHashes = Object.assign({}, (this.manifest && this.manifest.curve_buckets && this.manifest.curve_buckets.hashes) || {});
      const prevCrossHashes = {};
      if (this.manifest && this.manifest.cross_section) {
        Object.keys(this.manifest.cross_section).forEach((g) => { prevCrossHashes[g] = (this.manifest.cross_section[g] || {}).hash || ''; });
      }
      const newManifest = await this._fetchManifest();
      if (!newManifest) return { updated: false, message: '网络读取失败，沿用当前已缓存数据（可稍后重试）', generated_at: this._status.generated_at || '' };
      this.manifest = newManifest;
      await this._pruneStaleShardCache(newManifest);
      if (!force && prevVersion && newManifest.version === prevVersion) {
        return { updated: false, message: `已检查云端数据（当前最新版生成于 ${newManifest.generated_at}）`, generated_at: newManifest.generated_at };
      }
      // 清理截面组标记以便重新拉变化的组（未变化的组保留内存数据不动）
      for (const g of Object.keys(newManifest.cross_section || {})) {
        const newH = (newManifest.cross_section[g] || {}).hash || '';
        if (newH !== prevCrossHashes[g]) {
          this._crossGroupsLoaded.delete(g);
          this._crossLoadPromises.delete(g);
          // 重新加载已加载过的组或用户常用组
          this._removeCrossGroupFromIndex(g);
          this._crossParts.delete(g);
        }
      }
      // 剔除过期的曲线桶缓存以便按新哈希重拉
      const newCurveHashes = (newManifest.curve_buckets && newManifest.curve_buckets.hashes) || {};
      for (const [b, obj] of Array.from(this._curveBucketsLoaded.entries())) {
        if (newCurveHashes[b] !== obj.hash) this._curveBucketsLoaded.delete(b);
      }
      await this._loadAliasesSafe();
      this._status.generated_at = newManifest.generated_at || '';
      this._status.sources_health = newManifest.sources_health || [];
      this._status.cross_section_instruments_count = this._crossByKey.size;
      if (typeof window !== 'undefined') {
        try { window.dispatchEvent(new CustomEvent('navpulse-market-updated', { detail: { generated_at: newManifest.generated_at, version: newManifest.version } })); } catch (e) {}
      }
      return { updated: true, message: `已拉取最新公开数据分片（生成于 ${newManifest.generated_at}）`, generated_at: newManifest.generated_at || '' };
    },

    async getCrossSection(filter = {}) {
      await this.init();
      const groups = filter.groups || (filter.group ? [filter.group] : Object.keys((this.manifest && this.manifest.cross_section) || {}));
      await Promise.all(groups.map((g) => this._loadCrossGroup(g)));
      const kw = String(filter.keyword || '').trim().toLowerCase();
      const onlyOpen = filter.only_open !== false; // 默认只看开放中/可购，除调用方显式关闭
      const sortBy = filter.sort_by || 'date';
      const riskLevelList = Array.isArray(filter.risk_levels)
        ? filter.risk_levels.map(String).filter(Boolean)
        : String(filter.risk_levels || '').split(',').map((s) => s.trim()).filter(Boolean);
      const riskLevelsSet = riskLevelList.length ? new Set(riskLevelList) : null;
      const fundCategory = String(filter.fund_category || '').trim();
      const horizon = String(filter.horizon || '').trim();
      const out = [];
      const riskSet = new Set();
      for (const g of groups) {
        const arr = this._crossParts.get(g) || [];
        for (const part of arr) {
          for (const r of part) {
            if (!Array.isArray(r)) continue;
            const st = r[10] || 'unknown';
            if (onlyOpen && st !== 'open' && st !== 'unknown') continue;
            if (filter.only_open_strict && st !== 'open') continue;
            if (r[9]) riskSet.add(String(r[9]));
            if (filter.manager && String(r[3] || '').indexOf(filter.manager) < 0) continue;
            if (filter.risk_level && String(r[9] || '') !== filter.risk_level) continue;
            if (riskLevelsSet && !riskLevelsSet.has(String(r[9] || ''))) continue;
            if (filter.unit_kind === 'income' && r[4] !== 'income') continue;
            if (filter.unit_kind === 'nav' && r[4] === 'income') continue;
            if (kw) {
              const txt = `${r[2]} ${r[1]} ${r[3]}`.toLowerCase();
              if (!txt.includes(kw)) continue;
            }
            if (fundCategory || horizon) {
              const ex = Array.isArray(r[12]) ? r[12] : [];
              const probe = { provider_key: r[0], provider: r[11], name: r[2], title: r[2], unit_kind: r[4], term_text: ex[1] || '' };
              if (fundCategory && classifyFundCategory(probe) !== fundCategory) continue;
              if (horizon && !matchHorizon(probe, horizon)) continue;
            }
            const c = this._rowToCandidate(r);
            if (c) out.push(c);
          }
        }
      }
      const tieBreak = (a, b) => {
        const da = a.nav_date || '', db = b.nav_date || '';
        if (da !== db) return da < db ? 1 : -1;
        return String(a.code_label).localeCompare(String(b.code_label));
      };
      const numCmp = (av, bv, desc) => {
        const x = Number(av), y = Number(bv);
        const xOk = av !== null && av !== undefined && av !== '' && Number.isFinite(x);
        const yOk = bv !== null && bv !== undefined && bv !== '' && Number.isFinite(y);
        // 无披露值无论升降序都排在末尾，避免把「没数据」误当成高收益或低收益
        if (!xOk && !yOk) return 0;
        if (!xOk) return 1;
        if (!yOk) return -1;
        const d = desc ? y - x : x - y;
        return Math.abs(d) < 1e-12 ? 0 : d;
      };
      const cmp = (a, b) => {
        if (sortBy === 'code') return String(a.code_label).localeCompare(String(b.code_label));
        if (sortBy === 'name') return String(a.title).localeCompare(String(b.title), 'zh-CN');
        if (sortBy === 'date') return tieBreak(a, b);
        const asc = sortBy === 'y7_asc' || String(sortBy).endsWith('_asc');
        const isKnownNumeric = ['yield7d', 'y7_desc', 'wanshou', 'wanshou_desc', 'unit_nav', 'nav_desc', 'ret1m', 'ret3m', 'ret1y', 'ret7d', 'ret_1m', 'ret_3m', 'ret_1y', 'ret_7d'].includes(sortBy) || ['yield7d_asc', 'wanshou_asc', 'unit_nav_asc', 'ret1m_asc', 'ret3m_asc', 'ret1y_asc', 'ret7d_asc'].includes(sortBy);
        if (!isKnownNumeric) return tieBreak(a, b);
        return numCmp(getSortValue(a, sortBy), getSortValue(b, sortBy), !asc) || tieBreak(a, b);
      };
      out.sort(cmp);
      const offset = Math.max(0, Number(filter.offset || 0));
      const limit = Math.min(200, Math.max(1, Number(filter.limit || 50)));
      return { items: out.slice(offset, offset + limit), total: out.length, offset, limit, groups, available_risks: Array.from(riskSet).sort() };
    },

    async getDistributionStats(filter = {}) {
      const res = await this.getCrossSection(Object.assign({}, filter, { only_open: filter.only_open !== false, limit: 200 }));
      // getCrossSection 截断 limit 200，分布统计应全量算：直接对匹配全集取值（内部再拉一次无分页轻量集合）
      const groups = res.groups || [];
      const vals = [];
      const riskLevelList = Array.isArray(filter.risk_levels)
        ? filter.risk_levels.map(String).filter(Boolean)
        : String(filter.risk_levels || '').split(',').map((s) => s.trim()).filter(Boolean);
      const riskLevelsSet = riskLevelList.length ? new Set(riskLevelList) : null;
      const fundCategory = String(filter.fund_category || '').trim();
      const horizon = String(filter.horizon || '').trim();
      for (const g of groups) {
        const arr = this._crossParts.get(g) || [];
        for (const part of arr) {
          for (const r of part) {
            if (!Array.isArray(r)) continue;
            const st = r[10] || 'unknown';
            if (filter.only_open !== false && st !== 'open' && st !== 'unknown') continue;
            if (r[5] && String(r[5]) > localTodayIso()) continue;
            if (filter.unit_kind === 'income' && r[4] !== 'income') continue;
            if (filter.manager && String(r[3] || '').indexOf(filter.manager) < 0) continue;
            if (filter.risk_level && String(r[9] || '') !== filter.risk_level) continue;
            if (riskLevelsSet && !riskLevelsSet.has(String(r[9] || ''))) continue;
            if (fundCategory || horizon) {
              const ex = Array.isArray(r[12]) ? r[12] : [];
              const probe = { provider_key: r[0], provider: r[11], name: r[2], title: r[2], unit_kind: r[4], term_text: ex[1] || '' };
              if (fundCategory && classifyFundCategory(probe) !== fundCategory) continue;
              if (horizon && !matchHorizon(probe, horizon)) continue;
            }
            const kw = String(filter.keyword || '').trim().toLowerCase();
            if (kw && !`${r[2]} ${r[1]} ${r[3]}`.toLowerCase().includes(kw)) continue;
            // 7日年化只对万份收益型（income）计算分位，口径纯净
            if (r[4] === 'income' && r[8] !== null && r[8] !== undefined && Number.isFinite(Number(r[8])) && r[8] > 0) vals.push(Number(r[8]));
          }
        }
      }
      if (vals.length < 20) {
        return { enough: false, count: vals.length, p25: null, median: null, p75: null, metric_label: '7日年化（万份收益型）', sample_note: `当前筛选下披露 7 日年化的样本仅 ${vals.length} 只，样本不足 20 只不出具分位参考。` };
      }
      vals.sort((a, b) => a - b);
      const q = (p) => { const idx = Math.min(vals.length - 1, Math.max(0, Math.round((vals.length - 1) * p))); return Math.round(vals[idx] * 100) / 100; };
      return {
        enough: true, count: vals.length, p25: q(0.25), median: q(0.5), p75: q(0.75),
        metric_label: '7日年化收益率中位区间（%）',
        sample_note: `同类披露 7 日年化样本 N=${vals.length}，仅作历史数据分布参考，不构成产品推荐或收益承诺。`,
      };
    },

    async ensureCurve(providerKey) {
      const pk = String(providerKey || '');
      await this.ensureCurveBucketsFor([pk]);
      const inst = this._composeInstrumentSync(pk, null);
      if (inst.has_curve && inst.curve_points >= 5) return { available: true, ok: true, subscribed: false, data_tier: 'full_series', message: '已加载公开历史曲线。' };
      // 提交公开代码到云端订阅队列（只提交公开代码，不含任何份额/金额）；只有接口 2xx 成功才声称已提交
      const parts = pk.split(':');
      const sc = (inst.share_code || parts[1] || '').replace(/[^A-Za-z0-9]/g, '');
      let subscribed = false;
      let failReason = '';
      if (sc && sc.length >= 2) {
        try {
          const r = await fetch(this.syncApiBase + '/api/subscribe-code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ items: [{ code: sc, provider_hint: parts[0] || '' }] }),
          });
          if (r && r.ok) subscribed = true;
          else failReason = '服务返回 HTTP ' + (r ? r.status : '未知');
        } catch (e) {
          failReason = '网络异常（' + ((e && e.message) || '连接失败') + '）';
        }
      } else {
        failReason = '缺少可识别的产品代码';
      }
      const hasCrossNav = inst.data_tier === 'cross_section';
      const msg = subscribed
        ? (hasCrossNav
          ? '已获取最新公开净值截面并自动更新；历史曲线订阅已提交云端采集队列，回填完成后自动显示。'
          : '已提交云端采集队列订阅该产品历史曲线，完成后自动更新；当前暂缺最新净值截面时请先用补录净值核对。')
        : (hasCrossNav
          ? '已获取最新公开净值截面；但历史曲线订阅未提交成功（' + failReason + '），可稍后重试。'
          : '历史曲线订阅未提交成功（' + failReason + '），请稍后重试；急用可先手动补录净值。');
      return { available: hasCrossNav, ok: subscribed || hasCrossNav, subscribed, data_tier: inst.data_tier, message: msg };
    },

    async refreshMarket(opts) {
      return this.refresh(opts || {});
    },

    async subscribeCodes(list) {
      const items = (list || []).slice(0, 50).map((x) => ({
        code: String(x.code || '').replace(/[^A-Za-z0-9]/g, ''),
        provider_hint: SUBSCRIBE_PROVIDER_HINTS.has(x.provider_hint) ? x.provider_hint : '',
      })).filter((x) => x.code.length >= 2);
      if (!items.length) return { ok: false, message: '没有可提交的公开代码' };
      const r = await fetch(this.syncApiBase + '/api/subscribe-code', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ items }),
      });
      if (!r.ok) return { ok: false, message: '订阅接口返回 HTTP ' + r.status };
      return await r.json();
    },

    getStatus() {
      return Object.assign({}, this._status, {
        cross_section_instruments_count: this._crossByKey.size || (this.manifest && this.manifest.stats && this.manifest.stats.cross_section_total) || 0,
        curve_instruments_count: Math.max(this._status.curve_instruments_count, (this.manifest && this.manifest.stats && this.manifest.stats.curve_total) || 0),
      });
    },
  };

  return store;
}

let _singleton = null;
export async function initMarketStore(options) {
  if (!_singleton) {
    _singleton = createMarketStore(options || {});
    await _singleton.init();
  }
  return _singleton;
}
export function getMarketStore() { return _singleton; }
