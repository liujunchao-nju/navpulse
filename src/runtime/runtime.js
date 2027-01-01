// NavPulse v2 应用运行时（框架无关纯 JS + 订阅发布，Vue 通过 useApp.js 包装为响应式）
// 业务逻辑统一在这里，界面组件只负责展示与调用，实现“同一件事，处处一样”
import { createToastManager } from './toast.js';
import { encodeLedgerToken, decodeLedgerToken, decodeFragmentPack, extractFragmentParam, encodePairBundle, decodePairBundle, bytesToB64Url, b64UrlToBytes } from './tokenCodec.js';
import { parseSmartPaste } from './pasteParser.js';
import { ensureEntityUids } from './syncDiff.js';

const LEGACY_SYNC_LS_KEY = 'navpulse_sync_cfg_v1';
const LS_PREFS_KEY = 'navpulse_ui_prefs_v2';

function todayLocalIso() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function moneyFmt(v) {
  const n = Number(v || 0);
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function assetLabelOf(t) {
  return { bank_wealth: '银行理财', fund: '公募基金', money_fund: '货币基金/现金', etf: '场内 ETF', stock: '股票', reverse_repo: '逆回购', fixed_deposit: '定期存款', manual: '其他资产' }[t] || '其他资产';
}

// 自选观察池的排序与选品列表保持同一套口径（无披露值恒排末尾）
function sortWatchlistPicker(items, sortBy) {
  const numCmp = (av, bv, desc) => {
    const x = Number(av), y = Number(bv);
    const xOk = av !== null && av !== undefined && Number.isFinite(x);
    const yOk = bv !== null && bv !== undefined && Number.isFinite(y);
    if (!xOk && !yOk) return 0;
    if (!xOk) return 1;
    if (!yOk) return -1;
    const d = desc ? y - x : x - y;
    return Math.abs(d) < 1e-12 ? 0 : d;
  };
  const m = (it) => it.metrics || {};
  const map = {
    yield7d: [(it) => m(it).yield7d_pct, true], y7_desc: [(it) => m(it).yield7d_pct, true],
    yield7d_asc: [(it) => m(it).yield7d_pct, false], y7_asc: [(it) => m(it).yield7d_pct, false],
    wanshou: [(it) => m(it).wanshou, true], wanshou_desc: [(it) => m(it).wanshou, true],
    wanshou_asc: [(it) => m(it).wanshou, false],
    unit_nav: [(it) => m(it).unit_nav, true], nav_desc: [(it) => m(it).unit_nav, true],
    unit_nav_asc: [(it) => m(it).unit_nav, false],
  };
  const rule = map[sortBy];
  return items.slice().sort((a, b) => {
    if (rule) {
      const d = numCmp(rule[0](a), rule[0](b), rule[1]);
      if (d) return d;
    }
    const da = m(a).as_of || '', db = m(b).as_of || '';
    if (da !== db) return da < db ? 1 : -1;
    return String(a.code_label).localeCompare(String(b.code_label));
  });
}

export function createAppRuntime(deps = {}) {
  const runtime = {
    _deps: deps,
    core: null,
    storage: null,
    syncLib: null,
    market: null,
    syncEngine: null,
    dekKey: null,
    syncCreds: null,
    entityHmacKey: null,
    _deviceWrapKey: null,
    deviceId: '',
    _legacyStateCache: null,
    _syncPushTimer: null,
    _loadAllSeq: 0,
    _marketListenerBound: false,

    state: {
      ready: false,
      bootError: '',
      route: 'today',
      theme: 'light',
      hideAmounts: false,
      online: true,
      appVersion: (typeof __APP_BUILD_ID__ !== 'undefined' ? __APP_BUILD_ID__ : 'dev'),
      updateAvailable: false,
      marketStatus: { generated_at: '', curve_instruments_count: 0, cross_section_instruments_count: 0, sources_health: [], using_fallback: false },
      lastRefreshAt: '',

      overview: { totals: {}, positions: [], series: [], yesterday_summary: {}, by_asset_type: [], by_channel: [] },
      overviewLoading: false,
      positions: [],
      closedPositions: [],
      pendingTxs: [],
      transactions: [],
      accounts: [],
      watchlist: [],
      watchlistItems: [],
      metricsMap: {},
      quotas: [],
      publicQuotas: [],
      repoRates: [],
      dataHealthNotices: [],

      search: { query: '', results: [], searching: false, hint: '', open: false },

      picker: {
        tab: 'ccb', keyword: '', manager: '', risk: '', onlyIncome: false, onlyOpen: true,
        sortBy: 'date',
        page: 1, pageSize: 40, items: [], total: 0, loading: false, dist: null,
        watchTab: 'all',
      },

      compare: { keys: [], items: [], matrix: [], open: false },

      detail: { open: false, key: '', loading: false, instrument: null, metrics: null, series: [], tab: 'curve' },

      modal: { type: '', payload: null, busy: false, error: '' },

      txDraft: {
        side: 'BUY', instrument_id: '', instrument_title: '', instrument_unit_kind: 'nav', asset_type: 'bank_wealth',
        channel_org: '工商银行', order_date: todayLocalIso(), amount: '', shares: '', nav: '', fee: '', note: '',
        confirmedMode: 'pending', instResults: [], instQuery: '', instSearching: false, previewText: '',
      },

      confirmDraft: { tx_id: null, confirm_date: todayLocalIso(), nav: '', shares: '', amount: '', fee: '' },
      manualNavDraft: { provider_key: '', date: todayLocalIso(), unit_nav: '', wanshou: '', yield7d_pct: '' },
      ruleDraft: { id: null, name: '', metric: 'yield7d_pct', operator: 'lt', threshold: '', instrument_key: '', channel: '', cooldown_minutes: 360, enabled: true },
      dangerDraft: { title: '', desc: '', confirmText: '确认执行', fn: null },

      pasteText: '',
      pasteItems: [],   // 智能粘贴解析后逐项匹配结果
      pasteBusy: false,

      rules: [],
      alerts: [],
      unreadAlerts: 0,

      tokenBox: { tab: 'export', password: '', out: '', input: '', preview: null, busy: false, message: '' },

      sync: {
        enabled: false, vaultId: '', deviceId: '', endpoint: '', deviceLabel: '',
        lastSyncAt: '', statusText: '未开启自动同步', busy: false, error: '', conflicts: [],
        legacyDetected: false,
      },

      push: { supported: false, permission: 'default', subscribed: false, busy: false, message: '', standalone: false },

      toasts: [],
    },

    toastMgr: null,

    toast(type, text, options) {
      return this.toastMgr ? this.toastMgr.push(type, text, options) : null;
    },

    dismissToast(id) { if (this.toastMgr) this.toastMgr.remove(id); },
    runToastAction(id) { if (this.toastMgr) return this.toastMgr.runAction(id); },

    async init() {
      try {
        this.toastMgr = createToastManager(this.state);
        // 1. 加载 UI 偏好
        this._loadUiPrefs();
        // 2. 动态加载核心/存储/同步模块（支持测试通过 deps 注入替身）
        this.core = this._deps.core || await import('../core/index.js');
        const st = this._deps.storageLib || await import('../storage/index.js');
        this._stLib = st;
        this.storage = this._deps.storage || (typeof indexedDB !== 'undefined' ? st.createIndexedDBStorage('navpulse_ledger_v2') : st.createMemoryStorage());
        if (this.storage.init) await this.storage.init();

        // 3. 迁移旧 localStorage 账本到 IndexedDB（保留旧键只读备份）
        if (st.migrateFromLocalStorage && !this._deps.skipLegacyMigration) {
          try {
            const mig = await st.migrateFromLocalStorage(this.storage, typeof localStorage !== 'undefined' ? localStorage : undefined);
            if (mig && mig.migrated) {
              // 迁移成功提示不打扰，静默保留旧备份
              try { await this.storage.setKV('legacy_ls_backup_retained', true); } catch (e) {}
            }
          } catch (eMig) {
            this.toast('error', '本地旧账本迁移遇到异常（原数据未动）：' + (eMig && eMig.message ? eMig.message : eMig), { life: 9000 });
          }
        }

        // 4. 初始化行情数据层
        this.market = this._deps.marketStore || (await import('../data/marketStore.js')).createMarketStore();
        if (this.market.init) await this.market.init();

        // 5. 恢复同步配置（v2 D1 增量同步，从 IndexedDB KV 读取，不从 localStorage 读明文口令）
        try { this.deviceId = (await this.storage.getKV('sync_device_id')) || ''; } catch (e) {}
        if (!this.deviceId) {
          this.deviceId = (globalThis.crypto && crypto.randomUUID) ? crypto.randomUUID() : 'dev-' + Date.now().toString(36);
          try { await this.storage.setKV('sync_device_id', this.deviceId); } catch (e) {}
        }
        this.state.sync.deviceId = this.deviceId;

        const rawCreds = await this.storage.getKV('sync_v2_creds');
        const creds = rawCreds ? await this._openSyncCreds(rawCreds) : null;
        if (creds && creds.vaultId && creds.deviceToken && creds.dekB64 && creds.endpoint) {
          this.syncCreds = creds;
          this.dekKey = await this._importAesKeyFromB64(creds.dekB64);
          if (!creds.entityHmacKeyB64) creds.entityHmacKeyB64 = bytesToB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
          this.entityHmacKey = await this._importEntityHmacKey(creds.entityHmacKeyB64);
          await this._migrateLegacySyncKvForVault(creds.vaultId);
          await this._persistSyncCreds();
          this.state.sync.endpoint = creds.endpoint;
          this.state.sync.vaultId = creds.vaultId;
          this.state.sync.deviceLabel = creds.deviceLabel || '';
          this.state.sync.enabled = true;
          this.state.sync.lastSyncAt = creds.lastSyncAt || '';
          await this._startSyncEngine();
        } else {
          // 检测旧 KV 明文口令配置：发现即清除明文口令并提示升级（绝不继续用旧同步覆盖新账本）
          try {
            const rawLegacy = typeof localStorage !== 'undefined' ? localStorage.getItem(LEGACY_SYNC_LS_KEY) : null;
            if (rawLegacy) {
              const j = JSON.parse(rawLegacy);
              if (j && j.passphrase) {
                this.state.sync.legacyDetected = true;
                delete j.passphrase; // 立即从持久存储抹掉明文口令
                localStorage.setItem(LEGACY_SYNC_LS_KEY, JSON.stringify(j));
                localStorage.removeItem(LEGACY_SYNC_LS_KEY); // 旧配置直接移除，阻止任何旧后台逻辑读取
              }
            }
          } catch (e) {}
        }

        // 6. 首次加载数据
        await this.loadAll({ silent: true });
        this.state.ready = true;

        // 7. 路由同步、hash 导入包处理、自动刷新与同步触发
        this._bindBrowserLifecycle();
        await this._processHashImports();

        // 8. 后台预热自选/持仓曲线桶（非阻塞）
        setTimeout(() => { this.loadAll({ silent: true }).catch(() => {}); }, 300);
        return this.state;
      } catch (e) {
        this.state.bootError = (e && e.message) || String(e);
        console.error('NavPulse runtime init failed:', e);
        throw e;
      }
    },

    _loadUiPrefs() {
      try {
        if (typeof localStorage !== 'undefined') {
          const p = JSON.parse(localStorage.getItem(LS_PREFS_KEY) || '{}');
          if (p.theme === 'dark' || p.theme === 'light') this.state.theme = p.theme;
          else if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) this.state.theme = 'dark';
          this.state.hideAmounts = !!p.hideAmounts;
        }
      } catch (e) {}
      this._applyThemeDom();
    },

    _applyThemeDom() {
      if (typeof document === 'undefined') return;
      try {
        document.documentElement.setAttribute('data-theme', this.state.theme === 'dark' ? 'dark' : 'light');
        document.documentElement.style.colorScheme = this.state.theme;
      } catch (e) {}
    },

    toggleTheme() {
      this.state.theme = this.state.theme === 'dark' ? 'light' : 'dark';
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(LS_PREFS_KEY, JSON.stringify({ theme: this.state.theme, hideAmounts: this.state.hideAmounts })); } catch (e) {}
      this._applyThemeDom();
    },

    setTheme(mode) {
      this.state.theme = mode === 'dark' ? 'dark' : 'light';
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(LS_PREFS_KEY, JSON.stringify({ theme: this.state.theme, hideAmounts: this.state.hideAmounts })); } catch (e) {}
      this._applyThemeDom();
    },

    toggleHideAmounts() {
      this.state.hideAmounts = !this.state.hideAmounts;
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(LS_PREFS_KEY, JSON.stringify({ theme: this.state.theme, hideAmounts: this.state.hideAmounts })); } catch (e) {}
    },

    _bindBrowserLifecycle() {
      if (typeof window === 'undefined') return;
      this.state.online = typeof navigator !== 'undefined' ? navigator.onLine !== false : true;
      window.addEventListener('online', () => {
        this.state.online = true;
        this.refreshMarket({ silent: true }).catch(() => {});
        if (this.syncEngine) this.syncNow({ silent: true });
      });
      window.addEventListener('offline', () => { this.state.online = false; });

      window.addEventListener('hashchange', () => this._syncRouteFromHash());
      this._syncRouteFromHash();

      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          this.refreshMarket({ silent: true }).catch(() => {});
          if (this.syncEngine) this.syncNow({ silent: true });
        }
      });
      // 公开行情定时检查（60s 一次 ETag/manifest 版本比对，仅数据变化时增量更新本地状态，绝不整页 reload）
      setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
          this.refreshMarket({ silent: true }).catch(() => {});
          if (this.syncEngine) this.syncNow({ silent: true });
        }
      }, 60000);

      if (!this._marketListenerBound) {
        this._marketListenerBound = true;
        window.addEventListener('navpulse-market-updated', () => {
          this.loadAll({ silent: true }).catch(() => {});
        });
        // 应用代码版本更新检查（只看 app-version.json 的代码构建 ID，数据更新不会改它）
        const checkAppVer = async () => {
          try {
            const r = await fetch('app-version.json?t=' + Date.now(), { cache: 'no-cache' });
            if (!r.ok) return;
            const j = await r.json();
            if (j && j.app_build_id && j.app_build_id !== this.state.appVersion) this.state.updateAvailable = true;
          } catch (e) {}
        };
        setInterval(checkAppVer, 180000);
        if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
          const hadControllerAtBind = !!navigator.serviceWorker.controller;
          navigator.serviceWorker.addEventListener('controllerchange', () => {
            // 首次安装 SW 执行 clients.claim() 接管当前新页面时绝不刷新；只有版本升级替换旧 SW 或用户主动点更新才刷新一次
            if (!hadControllerAtBind && !this._userRequestedSwUpdate) return;
            if (!this.state._swReloading) { this.state._swReloading = true; window.location.reload(); }
          });
        }
      }
    },

    _syncRouteFromHash() {
      if (typeof location === 'undefined') return;
      const m = (location.hash || '').match(/^#\/(today|ledger|picker|mine)$/);
      if (m) this.state.route = m[1];
      else if ((location.hash || '').indexOf('np_pack') >= 0 || (location.hash || '').indexOf('np_pair') >= 0) return; // 由导入/配对流程处理
      else if (location.hash) {
        // 兼容旧版路由 hash
        const map = { overview: 'today', quota: 'mine', signals: 'today', tools: 'mine' };
        const h = location.hash.replace('#/', '');
        if (map[h]) this.state.route = map[h];
      }
    },

    go(route) {
      if (!['today', 'ledger', 'picker', 'mine'].includes(route)) route = 'today';
      this.state.route = route;
      if (typeof history !== 'undefined') {
        try { history.replaceState(null, '', location.pathname + location.search + '#/' + route); } catch (e) {}
      }
      if (route === 'picker') this.loadPicker({ silent: true }).catch(() => {});
      if (route === 'mine') this.loadMineExtras().catch(() => {});
    },

    async applyUpdateNow() {
      if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
        this._userRequestedSwUpdate = true;
        try {
          const reg = await this._getSwRegistrationSafe();
          if (reg && reg.waiting) { reg.waiting.postMessage({ type: 'SKIP_WAITING' }); return; }
          if (reg) await reg.update();
        } catch (e) {}
      }
      if (typeof location !== 'undefined') location.reload();
    },

    async loadMineExtras() {
      const s = await this.storage.getState();
      this.state.rules = (s.rules || []).slice();
      this.state.alerts = (s.alert_events || []).slice(0, 100);
      this.state.unreadAlerts = this.state.alerts.filter((a) => !a.ack).length;
      await this._refreshPushStatus();
      await this._refreshSyncStatusFields();
    },

    async _autoConfirmPendingSafe() {
      try {
        const ls = await this.storage.getState();
        if (!(ls.transactions || []).some((t) => t.status === 'pending')) return;
        const insts = await this.market.buildInstrumentsForLedger(ls);
        if (!this.core || !this.core.autoConfirmPendingInState) return;
        // 只在事务外准备行情；真正计算与写入在事务内基于最新 draft 进行，仅替换 transactions，绝不整库覆盖并发新增
        await this._mutateLedger((draft) => {
          if (!(draft.transactions || []).some((t) => t.status === 'pending')) return;
          const r = this.core.autoConfirmPendingInState(Object.assign({}, draft, { instruments: insts }), { today: todayLocalIso() });
          if (r && r.confirmedCount > 0 && r.state && Array.isArray(r.state.transactions)) {
            draft.transactions = r.state.transactions;
          }
        }, { skipReload: true });
      } catch (e) {}
    },

    async _replaceAllState(legacyPayload) {
      // 恢复/撤销语义：用备份内容原子替换账本集合（非 merge），并通过 _mutateLedger 生成多端同步 diff op
      const loc = (legacyPayload && legacyPayload.local && typeof legacyPayload.local === 'object')
        ? legacyPayload.local
        : (legacyPayload || {});
      const clone = (v, fallback) => JSON.parse(JSON.stringify(v !== undefined ? v : fallback));
      await this._mutateLedger((draft) => {
        const beforeKeys = Object.keys(draft);
        const preserved = {};
        // 保留内部同步元字段（如 _field_hlc / _tombstones / _sync_conflicts），其余业务字段按备份覆盖
        for (const k of beforeKeys) {
          if (k.startsWith('_') && k !== '_rev') preserved[k] = draft[k];
        }
        const defaults = {
          accounts: [], watchlist: [], instruments_extra: [], custom_navs: {}, custom_incomes: {},
          transactions: [], balances: [], quotas: [], rules: [], alert_events: [],
          settings: { notify_channel: 'inapp', theme: 'light', color_scheme: 'cn' },
          onboarding_dismissed: false, meta_overrides: {}, version: 1,
        };
        const next = Object.assign({}, draft, preserved);
        for (const k of Object.keys(defaults)) {
          next[k] = clone(loc[k], defaults[k]);
        }
        let maxId = 0;
        for (const arrName of ['transactions', 'accounts', 'rules', 'quotas', 'balances']) {
          for (const it of (next[arrName] || [])) {
            const n = Number(it && it.id);
            if (Number.isFinite(n) && n > maxId) maxId = n;
          }
        }
        next.next_id = Math.max(Number(draft.next_id) || 1, Number(loc.next_id) || 1, maxId + 1);
        this._replaceDraft(draft, next);
      });
    },

    async loadAll({ silent = true } = {}) {
      const seq = ++this._loadAllSeq;
      if (!silent) this.state.overviewLoading = true;
      try {
        await this.market.init();
        this.state.marketStatus = this.market.getStatus();

        // 1. 若有 pending 在途单且有最新净值点，先尝试自动确认（独立事务不递归触发 loadAll）
        await this._autoConfirmPendingSafe();

        // 2. 构建给核心计算的 Instrument 全集
        const ls = await this.storage.getState();
        const instruments = await this.market.buildInstrumentsForLedger(ls);
        const instMap = new Map(instruments.map((i) => [i.provider_key, i]));
        const anchor = todayLocalIso();
        const start = this.core.addDaysIso ? this.core.addDaysIso(anchor, -29) : anchor;

        const pureInput = {
          anchor_date: anchor, start_date: start, now: new Date().toISOString(),
          accounts: ls.accounts && ls.accounts.length ? ls.accounts : [{ id: 1, name: '默认账户', channel_org: '默认平台' }],
          instruments,
          transactions: (ls.transactions || []).map((t) => ({ ...t, instrument_id: String(t.instrument_id) })),
          balances: (ls.balances || []).map((b) => ({ ...b, instrument_id: String(b.instrument_id) })),
          quotas: ls.quotas || [],
          rules: ls.rules || [],
        };
        const pres = this.core.computePortfolio(pureInput);

        const metricsMap = {};
        instruments.forEach((inst) => { metricsMap[inst.provider_key] = this.core.computeInstrumentMetrics(inst, anchor); });

        const accName = (id) => {
          const a = pureInput.accounts.find((x) => Number(x.id) === Number(id) || String(x.uid || '') === String(id));
          return a ? a.name : '未指定账户';
        };
        const nameMap = {};
        instruments.forEach((i) => { nameMap[i.provider_key] = i.name; });

        // 持仓补显示字段
        const positions = (pres.positions || []).map((p) => {
          const inst = instMap.get(String(p.instrument_id)) || {};
          const m = metricsMap[p.instrument_id] || {};
          return Object.assign({}, p, {
            ref: p.instrument_id,
            name: p.name || inst.name || p.instrument_id,
            account_name: p.account_name || accName(p.account_id),
            channel_org: p.channel_org || inst.channel_org || '',
            asset_label: assetLabelOf(p.asset_type || inst.asset_type),
            data_tier: inst.data_tier || 'manual',
            has_real_price: p.has_real_price !== undefined ? p.has_real_price : true,
            price_is_cost_fallback: !!p.price_is_cost_fallback || !inst.series || inst.series.length === 0,
            open_status: inst.open_status || 'unknown',
            metrics: m,
          });
        });
        // 当前持仓 vs 清仓：份额>0 或市值>0 或有余额；纯在途未确认份额归在途页
        const holdingPositions = positions.filter((p) => Number(p.shares || 0) > 1e-6 || Number(p.market_value || 0) > 0.01);
        const closedPositions = positions.filter((p) => !(Number(p.shares || 0) > 1e-6 || Number(p.market_value || 0) > 0.01) && Number(p.cost_total || 0) === 0);

        // 自选列表项
        const watchSet = new Set((ls.watchlist || []).map(String));
        const watchItems = Array.from(watchSet).map((pk) => {
          const inst = instMap.get(pk);
          if (!inst) return null;
          const m = metricsMap[pk] || {};
          return {
            ref: pk, provider_key: pk, name: inst.name, share_code: inst.share_code || inst.fund_code || '',
            code_label: inst.share_code || inst.fund_code || pk.split(':')[1] || '',
            asset_type: inst.asset_type, asset_label: assetLabelOf(inst.asset_type), unit_kind: inst.unit_kind,
            manager_short: inst.manager_org || (inst.cross_info && inst.cross_info.manager) || '',
            channel_org: inst.channel_org || '', risk_level: inst.risk_level || '', open_status: inst.open_status || 'unknown',
            data_tier: inst.data_tier || 'manual', metrics: m,
          };
        }).filter(Boolean);

        const txs = (ls.transactions || []).slice().sort((a, b) => {
          const da = String(b.confirm_date || b.order_date || ''), db = String(a.confirm_date || a.order_date || '');
          if (da !== db) return da < db ? -1 : 1;
          return Number(b.id || 0) - Number(a.id || 0);
        }).map((t) => Object.assign({}, t, {
          instrument_name: nameMap[String(t.instrument_id)] || (ls.instruments_extra || []).find((x) => x.provider_key === t.instrument_id)?.name || String(t.instrument_id),
          account_name: accName(t.account_id),
        }));

        if (seq !== this._loadAllSeq) return; // 更新的加载已完成，避免旧响应覆盖新状态
        pres.positions = positions;
        this.state.overview = pres;
        this.state.positions = holdingPositions;
        this.state.closedPositions = closedPositions;
        this.state.pendingTxs = txs.filter((t) => t.status === 'pending');
        this.state.transactions = txs.slice(0, 500);
        this.state.accounts = pureInput.accounts;
        this.state.watchlist = Array.from(watchSet);
        this.state.watchlistItems = watchItems;
        this.state.metricsMap = metricsMap;
        this.state.quotas = (pres.quotas_enriched || []);
        if (this.market.legacySnapshot) {
          this.state.publicQuotas = this.market.legacySnapshot.public_quotas || [];
          this.state.repoRates = (this.market.legacySnapshot.repo_rates && (this.market.legacySnapshot.repo_rates.rates || this.market.legacySnapshot.repo_rates.items || [])) || [];
        }

        // 数据健康提示（诚实显示口径覆盖程度，不含私人金额）
        const notices = [];
        const cfCount = (pres.totals && pres.totals.cost_fallback_count) || 0;
        if (cfCount > 0) notices.push({ type: 'warn', text: `有 ${cfCount} 项持仓暂未获取到有效净值（已按成本暂估显示，非真实盈亏），可点击“同步净值”或在详情补录净值。` });
        const srcErr = (this.state.marketStatus.sources_health || []).filter((s) => s.status === 'error' || s.status === 'stale');
        if (srcErr.length) notices.push({ type: 'info', text: `部分上游源正在降级或沿用上次成功数据：${srcErr.map((s) => s.provider).join('、')}（卡片归属日如实显示）` });
        this.state.dataHealthNotices = notices;

        // 检查本地提醒规则（离线本地执行，不改状态若无命中）
        this._evalRulesSilent(ls, pureInput, pres, instruments);
      } catch (e) {
        console.error('loadAll failed:', e);
        if (!silent) this.toast('error', '刷新数据失败：' + ((e && e.message) || e));
      } finally {
        if (seq === this._loadAllSeq) this.state.overviewLoading = false;
        this.state.lastRefreshAt = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      }
    },

    _evalRulesSilent(ls, pureInput, pres, instruments) {
      try {
        if (!this.core.evaluateRules || !(ls.rules || []).some((r) => r.enabled !== false)) return;
        const hits = this.core.evaluateRules({ instruments, quotas: ls.quotas || [], rules: ls.rules || [], transactions: ls.transactions || [], now: new Date().toISOString() }, pres, new Date().toISOString());
        if (!hits || !hits.length) return;
        const nowIso = new Date().toISOString();
        this.storage.transact((draft) => {
          draft.alert_events = draft.alert_events || [];
          for (const h of hits) {
            const r = (draft.rules || []).find((x) => Number(x.id) === Number(h.rule_id));
            if (!r) continue;
            const cdMs = Number(r.cooldown_minutes || 360) * 60000;
            const last = draft.alert_events.find((e) => e.rule_id === r.id && e.dedup_key === ('r' + r.id + ':' + h.dedup_suffix));
            if (last && (Date.now() - Date.parse(last.triggered_at)) < cdMs) continue;
            draft.alert_events.unshift({ id: this._allocId(draft), rule_id: r.id, title: h.title, message: h.message, severity: h.severity || 'info', category: h.category || 'rule', dedup_key: 'r' + r.id + ':' + h.dedup_suffix, triggered_at: nowIso, ack: false });
          }
          draft.alert_events = draft.alert_events.slice(0, 500);
        });
      } catch (e) {}
    },

    _allocId(state) {
      let mx = Number(state.next_id || 1);
      (state.transactions || []).forEach((t) => { if (Number(t.id) >= mx) mx = Number(t.id) + 1; });
      (state.accounts || []).forEach((a) => { if (Number(a.id) >= mx) mx = Number(a.id) + 1; });
      (state.rules || []).forEach((r) => { if (Number(r.id) >= mx) mx = Number(r.id) + 1; });
      state.next_id = mx + 1;
      return mx;
    },

    _replaceDraft(draft, nextState) {
      Object.keys(draft).forEach((k) => { delete draft[k]; });
      Object.assign(draft, JSON.parse(JSON.stringify(nextState)));
    },

    // 统一账本修改入口：基于事务内最新状态计算 + 自动派生增量同步 op 入 outbox + 重算视图
    async _mutateLedger(mutatorFn, { syncKind = 'auto', skipReload = false } = {}) {
      const syncEnabled = !!(this.syncEngine && this.syncCreds && this.syncCreds.vaultId);
      let didChange = false;
      const txRes = await this.storage.transact((draft, ctx) => {
        ensureEntityUids(draft);
        const beforeClean = JSON.parse(JSON.stringify(draft, (k, v) => (k === '_rev' ? undefined : v)));
        const out = mutatorFn(draft);
        ensureEntityUids(draft);
        const afterClean = JSON.parse(JSON.stringify(draft, (k, v) => (k === '_rev' ? undefined : v)));
        if (JSON.stringify(beforeClean) !== JSON.stringify(afterClean)) {
          didChange = true;
          draft._rev = (Number(draft._rev) || 0) + 1;
        }
        return out;
      });
      // outbox 入队统一由同步引擎 syncOnce 内的 shadow diff（computeLocalDiffOps）负责，
      // 避免引擎 diff 与 _mutateLedger 手工 diff 双重入队产生重复操作。
      if (didChange && syncEnabled && this.syncEngine && this.syncEngine.notifyLocalChange) {
        this.syncEngine.notifyLocalChange();
      }
      // 自选变化时若本机已开启推送，静默更新云端订阅代码清单（不触发权限弹窗）
      if (didChange && this.state.push && this.state.push.subscribed) {
        if (this._pushSyncTimer) clearTimeout(this._pushSyncTimer);
        this._pushSyncTimer = setTimeout(() => {
          this._pushSyncTimer = null;
          this._syncPushCodesSilent().catch(() => {});
        }, 3000);
      }
      if (didChange || !skipReload) {
        if (!skipReload) await this.loadAll({ silent: true });
      }
      return txRes && txRes.result !== undefined ? txRes.result : txRes;
    },

    async refreshMarket({ silent = true } = {}) {
      try {
        const r = await this.market.refresh({ force: !silent });
        this.state.marketStatus = this.market.getStatus();
        await this.loadAll({ silent: true });
        if (!silent) {
          if (r.updated) this.toast('ok', r.message || '已更新公开净值数据');
          else this.toast('info', r.message || '已检查最新公开数据');
        }
        return r;
      } catch (e) {
        if (!silent) this.toast('error', '更新失败：' + (e.message || e));
        return { updated: false, message: String(e.message || e) };
      }
    },

    // ---------------- 搜索与添加 ----------------
    async searchProducts(query, { target = 'search' } = {}) {
      const q = String(query === undefined ? this.state.search.query : query).trim();
      if (target === 'search') { this.state.search.query = q; if (!q) { this.state.search.results = []; this.state.search.hint = ''; this.state.search.open = false; return []; } this.state.search.searching = true; }
      const seq = Date.now() + Math.random();
      this._lastSearchToken = seq;
      try {
        const r = await this.market.search(q, { limit: 20 });
        if (this._lastSearchToken !== seq) return r.items || [];
        if (target === 'search') {
          this.state.search.results = r.items || [];
          this.state.search.hint = r.hint || '';
          this.state.search.open = true;
          this.state.search.searching = false;
        } else if (target === 'modal') {
          this.state.modal.payload = Object.assign({}, this.state.modal.payload || {}, { searchResults: r.items || [], hint: r.hint || '', searching: false, query: q });
        } else if (target === 'tx') {
          this.state.txDraft.instResults = r.items || [];
          this.state.txDraft.instSearching = false;
        }
        return r.items || [];
      } catch (e) {
        if (target === 'search') { this.state.search.searching = false; this.state.search.hint = e.message || String(e); }
        return [];
      }
    },

    async quickAddFromText(q) {
      const list = await this.searchProducts(q, { target: 'search' });
      if (!list || !list.length) {
        this.openModal('addProduct', { query: q });
        this.toast('info', '没有直接命中的精确项，已打开添加面板供你确认份额');
        return false;
      }
      const qLow = String(q).trim().toLowerCase();
      const exact = list.find((c) => String(c.code_label || '').toLowerCase() === qLow) || list[0];
      return this.addCandidate(exact);
    },

    async addCandidate(cand, { openTxAfter = false, silent = false } = {}) {
      if (!cand) return false;
      let pk = cand.provider_key || '';
      if (!pk || pk.indexOf(':') < 0) {
        // 防呆：绝不瞎猜 provider 前缀，宁可让用户确认来源
        const q = cand.code_label || cand.share_code || cand.title || '';
        this.toast('info', '该产品来源渠道不明确，请确认它在哪家银行/平台后添加');
        this.openModal('addProduct', { query: q, candidates: [cand] });
        return false;
      }
      const ls = await this.storage.getState();
      if (!pk.startsWith('fund:') && !pk.startsWith('tencent:')) {
        // 确保本地 instruments_extra 记录其规范份额代码与单位口径，供静态分片未加载时也有名称
        const extra = (ls.instruments_extra || []).find((x) => x.provider_key === pk);
        if (!extra) {
          await this._mutateLedger((draft) => {
            draft.instruments_extra = draft.instruments_extra || [];
            if (!draft.instruments_extra.some((x) => x.provider_key === pk)) {
              draft.instruments_extra.push({
                provider_key: pk, name: cand.title || pk.split(':')[1], share_code: cand.share_code || cand.code_label || '',
                fund_code: cand.fund_code || '', asset_type: cand.asset_type || 'bank_wealth',
                unit_kind: cand.unit_kind || 'nav', provider: cand.provider || pk.split(':')[0],
                manager_org: cand.manager_org || '', channel_org: '', currency: 'CNY', series: [], price_map: {}, income_map: {},
                meta: { unit_kind: cand.unit_kind || 'nav' },
              });
            }
          });
        }
      }
      await this.addWatch(pk, { silent: true });
      // 触发曲线确保与订阅
      if (this.market.ensureCurve) {
        this.market.ensureCurve(pk).catch(() => {});
      }
      await this.loadAll({ silent: true });
      if (openTxAfter) {
        this.openTxModal({ provider_key: pk, title: cand.title, unit_kind: cand.unit_kind, asset_type: cand.asset_type });
      } else if (!silent) {
        this.toast('ok', `已添加「${cand.title || pk}」到自选，自动净值更新已开启`, {
          actionLabel: '记一笔', life: 7000,
          onAction: () => this.openTxModal({ provider_key: pk, title: cand.title, unit_kind: cand.unit_kind, asset_type: cand.asset_type }),
        });
      }
      this.state.search.open = false;
      this.state.search.query = '';
      return true;
    },

    async subscribeCandidateCurve(cand) {
      if (!cand || !cand.provider_key) return;
      const r = await this.market.ensureCurve(cand.provider_key);
      this.toast(r.available ? 'ok' : 'info', r.message || '已提交曲线订阅');
      await this.loadAll({ silent: true });
    },

    async addWatch(pk, { silent = false } = {}) {
      const key = String(pk || '');
      if (!key || key.indexOf(':') < 0) return false;
      await this._mutateLedger((draft) => {
        draft.watchlist = draft.watchlist || [];
        if (draft.watchlist.indexOf(key) < 0) draft.watchlist.push(key);
        return true;
      });
      if (!silent) this.toast('ok', '已加入自选');
      return true;
    },

    async removeWatch(pk) {
      const key = String(pk || '');
      const prev = (await this.storage.getState()).watchlist || [];
      await this._mutateLedger((draft) => { draft.watchlist = (draft.watchlist || []).filter((k) => k !== key); });
      this.toast('info', '已从自选移除', { actionLabel: '撤销', life: 6000, onAction: async () => { await this.addWatch(key, { silent: true }); } });
    },

    async toggleWatch(pk) {
      const key = String(pk || '');
      const w = this.state.watchlist || [];
      return w.indexOf(key) >= 0 ? this.removeWatch(key) : this.addWatch(key);
    },

    // ---------------- 选品页 ----------------
    async loadPicker(opts = {}) {
      const p = this.state.picker;
      if (!opts.silent) p.loading = true;
      try {
        if (p.tab === 'watch') {
          const kw = p.keyword.trim().toLowerCase();
          const items = this.state.watchlistItems.filter((it) => !kw || `${it.name} ${it.code_label}`.toLowerCase().includes(kw));
          p.items = sortWatchlistPicker(items, p.sortBy);
          p.total = p.items.length;
          p.dist = null;
          return;
        }
        // 基金中性筛选映射到 funds 组；icbc/ccb/cmb 对应银行组；etf 用 tencent 组
        const groupMap = { ccb: 'ccb', icbc: 'icbc', cmb: 'cmb', fund: 'funds', boc: 'bocwm', etf: 'etfs' };
        const group = groupMap[p.tab] || 'ccb';
        const onlyOpen = p.tab === 'fund' || p.tab === 'etf' ? false : p.onlyOpen;
        const r = await this.market.getCrossSection({
          group, keyword: p.keyword, manager: p.manager, risk_level: p.risk,
          unit_kind: p.onlyIncome ? 'income' : undefined,
          sort_by: p.sortBy || 'date',
          only_open: onlyOpen, offset: (p.page - 1) * p.pageSize, limit: p.pageSize,
        });
        p.items = (r.items || []).map((c) => Object.assign({}, c, { ref: c.provider_key, share_code: c.share_code || c.code_label, isWatched: this.state.watchlist.indexOf(c.provider_key) >= 0 }));
        p.total = r.total || 0;
        // 分布统计只对万份收益型做分位（口径纯净）
        if (p.onlyIncome || p.tab === 'ccb' || p.tab === 'icbc') {
          p.dist = await this.market.getDistributionStats({ group, keyword: p.keyword, manager: p.manager, risk_level: p.risk, unit_kind: 'income', only_open: onlyOpen });
        } else p.dist = null;
      } finally {
        p.loading = false;
      }
    },

    setPickerFilter(patch) {
      Object.assign(this.state.picker, patch || {});
      if (!('page' in (patch || {}))) this.state.picker.page = 1;
      return this.loadPicker();
    },

    // 排序是用户自主的横向对比工具，不构成收益排名推荐
    setPickerSort(sortBy, { toggle = false } = {}) {
      const pairs = {
        yield7d: ['yield7d', 'yield7d_asc'],
        y7_desc: ['y7_desc', 'y7_asc'],
        wanshou: ['wanshou', 'wanshou_asc'],
        wanshou_desc: ['wanshou', 'wanshou_asc'],
        unit_nav: ['unit_nav', 'unit_nav_asc'],
        nav_desc: ['nav_desc', 'unit_nav_asc'],
      };
      let next = sortBy;
      if (toggle && pairs[sortBy]) {
        const pair = pairs[sortBy];
        next = this.state.picker.sortBy === pair[0] ? pair[1] : pair[0];
      }
      return this.setPickerFilter({ sortBy: next });
    },

    pickerPage(delta) {
      const p = this.state.picker;
      const pages = Math.max(1, Math.ceil((p.total || 0) / p.pageSize));
      p.page = Math.min(pages, Math.max(1, p.page + delta));
      return this.loadPicker();
    },

    // ---------------- 对比 ----------------
    toggleCompare(keyOrInst) {
      const pk = typeof keyOrInst === 'string' ? keyOrInst : (keyOrInst.provider_key || keyOrInst.ref);
      if (!pk) return;
      const c = this.state.compare;
      const idx = c.keys.indexOf(pk);
      if (idx >= 0) c.keys.splice(idx, 1);
      else {
        if (c.keys.length >= 4) { this.toast('info', '一次最多并排对比 4 只产品'); return; }
        c.keys.push(pk);
      }
      this._rebuildCompare();
    },

    clearCompare() { this.state.compare.keys = []; this._rebuildCompare(); },

    async _rebuildCompare() {
      const c = this.state.compare;
      const insts = await Promise.all(c.keys.map(async (pk) => {
        const b = await this.market.getInstrumentBundle(pk);
        const m = b ? this.core.computeInstrumentMetrics(b, todayLocalIso()) : {};
        const ci = (b && b.cross_info) || {};
        return {
          key: pk, name: (b && b.name) || pk, code: (b && b.share_code) || pk.split(':')[1],
          unit_kind: (b && b.unit_kind) || 'nav', mgr: (b && b.manager_org) || '', data_tier: (b && b.data_tier) || 'manual',
          metrics: m, ci, open_status: (b && b.open_status) || 'unknown', risk_level: (b && b.risk_level) || '',
        };
      }));
      c.items = insts;
      const fmtOrDash = (v, suffix = '', d = 4) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) ? '—' : (Number(v).toFixed ? Number(Number(v).toFixed(d)) : v) + suffix;
      c.matrix = [
        { label: '份额代码', cells: insts.map((i) => i.code) },
        { label: '管理人', cells: insts.map((i) => i.mgr || '—') },
        { label: '数据口径', cells: insts.map((i) => i.unit_kind === 'income' ? '万份收益型' : '单位净值型') },
        { label: '风险等级', cells: insts.map((i) => i.risk_level || '—') },
        { label: '当前开放状态', cells: insts.map((i) => ({ open: '开放中', unopen: '未开放', closed: '已终止' }[i.open_status] || '以银行 App 为准')) },
        { label: '数据更新能力', cells: insts.map((i) => ({ full_series: '曲线+截面自动更新', cross_section: '截面净值自动更新', directory_only: '仅目录(需订阅)', manual: '手动维护' }[i.data_tier] || i.data_tier)) },
        { label: '最新万份收益', cells: insts.map((i) => i.unit_kind === 'income' ? fmtOrDash(i.metrics.wanshou, ' 元') : '—') },
        { label: '官方 7 日年化', cells: insts.map((i) => fmtOrDash(i.metrics.yield7d_pct, '%')) },
        { label: '近 7 日复利自算年化', cells: insts.map((i) => fmtOrDash(i.metrics.calc_yield7d_compound_pct, '%')) },
        { label: '近 7 日平均万份收益', cells: insts.map((i) => fmtOrDash(i.metrics.avg7_wanshou, '')) },
        { label: '近 1 月参考区间收益', cells: insts.map((i) => i.ci && i.ci.ret_1m_pct !== null && i.ci.ret_1m_pct !== undefined ? fmtOrDash(i.ci.ret_1m_pct, '%', 2) : '—') },
        { label: '净值/数据归属日', cells: insts.map((i) => i.metrics.as_of || i.ci.as_of || '—') },
        { label: '数据滞后情况', cells: insts.map((i) => i.metrics.stale_days === null || i.metrics.stale_days === undefined ? '—' : (i.metrics.stale_days <= 1 ? '正常（T+1内）' : `滞后 ${i.metrics.stale_days} 天`)) },
      ];
    },

    openCompareView() { this.state.compare.open = true; },
    closeCompareView() { this.state.compare.open = false; },

    // ---------------- 详情 ----------------
    async openDetail(keyOrPos) {
      const pk = typeof keyOrPos === 'string' ? keyOrPos : (keyOrPos.ref || keyOrPos.instrument_id || keyOrPos.provider_key);
      if (!pk) return;
      this.state.detail.open = true;
      this.state.detail.key = String(pk);
      this.state.detail.loading = true;
      try {
        const inst = await this.market.getInstrumentBundle(String(pk));
        this.state.detail.instrument = inst;
        this.state.detail.metrics = inst ? this.core.computeInstrumentMetrics(inst, todayLocalIso()) : null;
        this.state.detail.series = (inst && inst.series) || [];
        this.state.detail.data_tier = (inst && inst.data_tier) || 'manual';
      } finally {
        this.state.detail.loading = false;
      }
    },
    closeDetail() { this.state.detail.open = false; },

    async subscribeDetailCurve() {
      const pk = this.state.detail.key;
      if (!pk) return;
      const r = await this.market.ensureCurve(pk);
      this.toast('ok', r.message || '已提交曲线订阅');
    },

    // ---------------- 弹窗与记账表单 ----------------
    openModal(type, payload = null) {
      this.state.modal = { type, payload, busy: false, error: '' };
      if (type === 'addProduct') {
        this.state.modal.payload = { query: '', searchResults: [], hint: '', searching: false, manualName: '', manualCode: '', manualProvider: 'fund', ...((payload && typeof payload === 'object') ? payload : { query: String(payload || '') }) };
      }
    },

    closeModal(force = false) {
      if (this.state.modal.busy && !force) return;
      this.state.modal = { type: '', payload: null, busy: false, error: '' };
    },

    openTxModal(opts = {}) {
      const inst = opts.provider_key || opts.ref || opts.instrument_id ? opts : null;
      const d = this.state.txDraft;
      const today = todayLocalIso();
      const presetKey = inst ? (inst.provider_key || inst.ref || inst.instrument_id) : '';
      const defaultCh = (inst && inst.channel_org) || this._lastChannelOrg() || '工商银行';
      this.state.txDraft = {
        side: (inst && inst.side) || 'BUY',
        instrument_id: presetKey || '',
        instrument_title: (inst && (inst.title || inst.name)) || '',
        instrument_unit_kind: (inst && inst.unit_kind) || 'nav',
        asset_type: (inst && inst.asset_type) || 'bank_wealth',
        channel_org: defaultCh,
        order_date: today,
        amount: '',
        shares: '',
        nav: (inst && inst.metrics && inst.metrics.unit_nav) || (inst && inst.current_price) || '',
        fee: '0',
        note: '',
        confirmedMode: 'pending',
        _sharesManual: false,
        _navAutoFilled: !!(inst && ((inst.metrics && inst.metrics.unit_nav) || inst.current_price)),
        instResults: [],
        instQuery: '',
        instSearching: false,
        previewText: '',
      };
      this.state.modal = { type: 'tx', payload: { allowInstSearch: !presetKey }, busy: false, error: '' };
    },

    _lastChannelOrg() {
      const ps = this.state.positions || [];
      const cnt = {};
      ps.forEach((p) => { if (p.channel_org) cnt[p.channel_org] = (cnt[p.channel_org] || 0) + 1; });
      return Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || '';
    },

    openTxModalForPosition(p) {
      this.openTxModal({ provider_key: p.ref || p.instrument_id, title: p.name, unit_kind: p.unit_kind, asset_type: p.asset_type, channel_org: p.channel_org });
    },

    chooseTxCandidate(cand) {
      if (!cand) return;
      const pk = cand.provider_key || (cand.ref);
      if (!pk) { this.toast('info', '该产品来源未确定，请先在“添加产品”中确认'); return; }
      this.state.txDraft.instrument_id = pk;
      this.state.txDraft.instrument_title = cand.title || cand.name || pk;
      this.state.txDraft.instrument_unit_kind = cand.unit_kind || 'nav';
      this.state.txDraft.asset_type = cand.asset_type || 'bank_wealth';
      if (this.state.txDraft.confirmedMode === 'confirmed') {
        if (cand.nav_date || cand.metrics || cand.latest_nav) {
          this.state.txDraft.nav = String(cand.latest_nav || (cand.metrics && cand.metrics.unit_nav) || this.state.txDraft.nav || '');
          this.state.txDraft._navAutoFilled = true;
        }
      } else {
        // 在途模式不写入隐藏 nav 字段，只展示参考信息，杜绝历史净值误参与确认
        this.state.txDraft.nav = '';
        this.state.txDraft._navAutoFilled = false;
      }
      this._recalcAutoShares();
      this.state.txDraft.instResults = [];
      this.state.txDraft.instQuery = '';
      this._recalcTxPreview();
    },

    async searchTxInstrument(q) {
      this.state.txDraft.instQuery = q;
      if (!q || !q.trim()) { this.state.txDraft.instResults = []; return; }
      this.state.txDraft.instSearching = true;
      try {
        const r = await this.market.search(q, { limit: 10 });
        this.state.txDraft.instResults = r.items || [];
      } finally { this.state.txDraft.instSearching = false; }
    },

    setTxDraft(patch) {
      const p = Object.assign({}, patch || {});
      const d = this.state.txDraft;
      if ('confirmedMode' in p && p.confirmedMode !== d.confirmedMode) {
        if (p.confirmedMode === 'pending') {
          // 切回在途模式时清除自动带入的旧净值与推算份额，杜绝用历史净值误确认
          if (d._navAutoFilled) d.nav = '';
          d.shares = '';
          d._sharesManual = false;
        }
      }
      if ('amount' in p) d._sharesManual = false;
      if ('shares' in p && p.shares !== '' && p.shares !== undefined) d._sharesManual = true;
      if ('nav' in p) d._navAutoFilled = false;
      Object.assign(d, p);
      if (d.confirmedMode === 'confirmed' && !d._sharesManual && ('amount' in p || 'nav' in p || 'fee' in p)) {
        this._recalcAutoShares();
      } else if ('shares' in p && !('amount' in p)) {
        const sh = parseFloat(String(d.shares).replace(/,/g, ''));
        const nav = parseFloat(String(d.nav).replace(/,/g, ''));
        if (sh > 0 && nav > 0) d.amount = String(Number((sh * nav + Number(d.fee || 0)).toFixed(2)));
      }
      this._recalcTxPreview();
    },

    // 份额自动折算严格对齐核心 resolveConfirmedFields 公式：(金额 - 手续费) / 净值，内部按 2 位小数净申购份额再保留 4 位
    _recalcAutoShares() {
      const d = this.state.txDraft;
      const amt = parseFloat(String(d.amount).replace(/,/g, ''));
      const nav = parseFloat(String(d.nav).replace(/,/g, ''));
      const fee = Number(d.fee || 0) || 0;
      if (d.confirmedMode === 'confirmed' && amt > 0 && nav > 0) {
        const shCore = Math.round(Math.max(0, amt - fee) / nav * 100) / 100;
        d.shares = String(Number(shCore.toFixed(4)));
      }
    },

    _recalcTxPreview() {
      const d = this.state.txDraft;
      const amt = Number(d.amount || 0), sh = Number(d.shares || 0), nav = Number(d.nav || 0), fee = Number(d.fee || 0);
      if (!amt && !sh) { d.previewText = ''; return; }
      if (d.confirmedMode === 'pending') {
        d.previewText = `预计扣款/赎回参考金额约 ¥${moneyFmt(amt || sh * nav)}，申购按确认日净值自动折算份额（预计确认日随产品规则顺延）。`;
      } else {
        const effShares = sh || (nav > 0 ? Math.max(0, amt - fee) / nav : 0);
        const effAmt = amt || sh * nav;
        d.previewText = `预计确认金额 ¥${moneyFmt(effAmt)}，份额约 ${effShares.toFixed(2)} 份，手续费 ¥${moneyFmt(fee)}。`;
      }
    },

    async submitTx() {
      const d = this.state.txDraft;
      this.state.modal.error = '';
      if (!d.instrument_id || d.instrument_id.indexOf(':') < 0) { this.state.modal.error = '请先搜索并选择要记账的产品'; return false; }
      const amountNum = d.amount !== '' ? Number(d.amount) : null;
      const navNum = d.nav !== '' ? Number(d.nav) : null;
      const sharesNum = d.shares !== '' ? Number(d.shares) : null;
      if (d.side === 'DIVIDEND') {
        if (!(amountNum > 0)) { this.state.modal.error = '请填写现金分红金额'; return false; }
      } else if (d.confirmedMode === 'pending') {
        if (!(amountNum > 0) && !(sharesNum > 0)) { this.state.modal.error = '请填写申购/赎回金额'; return false; }
      } else {
        if (!((amountNum > 0 || sharesNum > 0) && navNum > 0)) { this.state.modal.error = '确认入账需填写净值以及金额或份额'; return false; }
      }
      this.state.modal.busy = true;
      try {
        // 确保候选主档已进入本次计算 instruments（即使从未加入自选直接从选品/详情打开记账，也能解析到产品）
        const preLs = await this.storage.getState();
        this._lastInstrumentsForCore = await this.market.buildInstrumentsForLedger(preLs);
        if (!(this._lastInstrumentsForCore || []).some((x) => x.provider_key === d.instrument_id) && this.market.getInstrumentBundle) {
          try {
            const b = await this.market.getInstrumentBundle(d.instrument_id);
            if (b) this._lastInstrumentsForCore = [...(this._lastInstrumentsForCore || []), Object.assign({ unit_kind: d.instrument_unit_kind || 'nav', asset_type: d.asset_type || 'bank_wealth', name: d.instrument_title || d.instrument_id }, b)];
          } catch (e) {}
        }
        const isPending = d.confirmedMode === 'pending' && d.side !== 'DIVIDEND';
        const useShares = !isPending && !d._sharesManual ? null : sharesNum; // 自动推算份额交由核心按手续费重算，手填份额优先
        await this._mutateLedger((draft) => {
          const payload = {
            instrument_id: d.instrument_id, side: d.side, order_date: d.order_date,
            confirm_date: isPending ? undefined : (d.order_date || todayLocalIso()),
            amount: amountNum,
            shares: isPending ? (d.side === 'SELL' ? sharesNum : null) : useShares,
            nav: isPending ? null : navNum,
            fee: Number(d.fee || 0),
            channel_org: d.channel_org || '默认平台', note: d.note || '',
            status: isPending ? 'pending' : 'confirmed',
          };
          const r = this.core.applyTxToState({ ...draft }, payload, { instruments: this._lastInstrumentsForCore || undefined });
          const nextState = r && r.state ? r.state : null;
          if (nextState) this._replaceDraft(draft, nextState);
          return r ? r.result : null;
        });
        try { localStorage.setItem('navpulse_last_channel', d.channel_org || ''); } catch (e) {}
        this.state.modal.busy = false;
        this.closeModal(true);
        this.toast('ok', d.confirmedMode === 'confirmed' || d.side === 'DIVIDEND' ? '已确认入账并更新持仓' : '已记入待确认（净值披露后自动折算份额）');
        await this.loadAll({ silent: true });
        return true;
      } catch (e) {
        this.state.modal.busy = false;
        this.state.modal.error = (e && e.message) || String(e);
        return false;
      }
    },

    openConfirmModal(tx) {
      this.state.confirmDraft = {
        tx_id: tx.uid || tx.id, confirm_date: tx.expected_confirm_date || todayLocalIso(),
        nav: tx.nav || '', shares: tx.shares || '', amount: tx.amount || '', fee: tx.fee || 0,
        _sharesManual: !!tx.shares,
        _title: tx.instrument_name || '', _side: tx.side,
      };
      this.openModal('confirmTx', { tx });
    },

    setConfirmDraft(patch) {
      Object.assign(this.state.confirmDraft, patch || {});
      const c = this.state.confirmDraft;
      const nav = Number(c.nav || 0), fee = Number(c.fee || 0) || 0;
      if ('amount' in (patch || {})) c._sharesManual = false;
      if ('shares' in (patch || {}) && patch.shares !== '' && patch.shares !== undefined) c._sharesManual = true;
      if ('amount' in (patch || {}) && nav > 0 && !c._sharesManual) c.shares = String(Math.round(Math.max(0, Number(c.amount || 0) - fee) / nav * 100) / 100);
      if ('shares' in (patch || {}) && nav > 0 && c._sharesManual) c.amount = String(Number((Number(c.shares || 0) * nav + fee).toFixed(2)));
    },

    async submitConfirm() {
      const c = this.state.confirmDraft;
      if (!(Number(c.nav) > 0)) { this.state.modal.error = '请填写确认净值'; return false; }
      this.state.modal.busy = true;
      try {
        await this._mutateLedger((draft) => {
          const r = this.core.confirmTxInState(draft, c.tx_id, { confirm_date: c.confirm_date, nav: Number(c.nav), shares: c._sharesManual ? (Number(c.shares) || null) : null, amount: Number(c.amount) || null, fee: Number(c.fee || 0) });
          this._replaceDraft(draft, r.state || r);
          return r.tx || r;
        });
        this.state.modal.busy = false;
        this.closeModal(true);
        this.toast('ok', '在途单已按确认净值入账');
        return true;
      } catch (e) {
        this.state.modal.busy = false;
        this.state.modal.error = (e && e.message) || String(e);
        return false;
      }
    },

    async cancelPendingTx(txId) {
      const beforeState = await this.storage.getState();
      const prevItem = (beforeState.transactions || []).find((x) => (x.uid && String(x.uid) === String(txId)) || String(x.id) === String(txId));
      await this._mutateLedger((draft) => {
        const r = this.core.cancelTxInState ? this.core.cancelTxInState(draft, txId) : null;
        if (r && r.state) this._replaceDraft(draft, r.state);
        else { const t = (draft.transactions || []).find((x) => (x.uid && String(x.uid) === String(txId)) || String(x.id) === String(txId)); if (t) t.status = 'cancelled'; }
      });
      this.toast('info', '已取消该在途记录', {
        actionLabel: '撤销', life: 7000,
        onAction: async () => {
          if (!prevItem) return;
          // 仅恢复本次取消的那一笔，绝不回滚整个数组覆盖撤销窗口内的新增流水
          await this._mutateLedger((draft) => {
            const cur = (draft.transactions || []).find((x) => (prevItem.uid && x.uid === prevItem.uid) || String(x.id) === String(prevItem.id));
            if (cur) Object.assign(cur, JSON.parse(JSON.stringify(prevItem)));
          });
        },
      });
    },

    async deleteTx(txId) {
      const beforeState = await this.storage.getState();
      const prevItems = (beforeState.transactions || []).filter((t) => (t.uid && String(t.uid) === String(txId)) || String(t.id) === String(txId));
      await this._mutateLedger((draft) => {
        if (this.core.deleteTxInState) {
          const r = this.core.deleteTxInState(draft, txId);
          this._replaceDraft(draft, r.state || r);
        } else draft.transactions = (draft.transactions || []).filter((t) => !prevItems.includes(t) && !((t.uid && String(t.uid) === String(txId)) || String(t.id) === String(txId)));
      });
      this.toast('info', '已删除这笔记录（账本市值已同步重算）', {
        actionLabel: '撤销', life: 8000,
        onAction: async () => {
          // 精准撤销：只把本次被删的流水补回（restoreTxInState 自带 uid 去重与撞号重分配），不影响撤销期间新增的其他流水
          for (const item of prevItems) {
            const snap = JSON.parse(JSON.stringify(item));
            await this._mutateLedger((draft) => {
              if (this.core.restoreTxInState) {
                const r = this.core.restoreTxInState(draft, snap);
                this._replaceDraft(draft, r.state || r);
              } else if (!(draft.transactions || []).some((x) => x.uid && x.uid === snap.uid)) {
                draft.transactions.push(snap);
              }
            });
          }
        },
      });
    },

    openManualNavModal(instrumentOrKey) {
      const pk = typeof instrumentOrKey === 'string' ? instrumentOrKey : (instrumentOrKey && (instrumentOrKey.provider_key || instrumentOrKey.ref || instrumentOrKey.instrument_id)) || '';
      const inst = this.state.watchlistItems.find((w) => w.provider_key === pk);
      this.state.manualNavDraft = { provider_key: pk, date: todayLocalIso(), unit_nav: '', wanshou: '', yield7d_pct: '', _unitKind: (inst && inst.unit_kind) || 'nav', _name: (inst && inst.name) || pk };
      this.openModal('manualNav', { provider_key: pk });
    },

    async submitManualNav() {
      const d = this.state.manualNavDraft;
      if (!d.provider_key || !d.date) { this.state.modal.error = '请填写产品与日期'; return false; }
      try {
        await this._mutateLedger((draft) => {
          if (d._unitKind === 'income' || d.wanshou !== '') {
            draft.custom_incomes = draft.custom_incomes || {};
            draft.custom_incomes[d.provider_key] = draft.custom_incomes[d.provider_key] || {};
            draft.custom_incomes[d.provider_key][d.date] = { wanshou: Number(d.wanshou || 0), yield7d_pct: d.yield7d_pct !== '' ? Number(d.yield7d_pct) : null };
          } else {
            if (!(Number(d.unit_nav) > 0)) throw new Error('请填写有效单位净值');
            draft.custom_navs = draft.custom_navs || {};
            draft.custom_navs[d.provider_key] = draft.custom_navs[d.provider_key] || {};
            draft.custom_navs[d.provider_key][d.date] = Number(d.unit_nav);
          }
        });
        this.closeModal(true);
        this.toast('ok', '补录净值已保存（手动净值与公开分片合并，日期对齐最新收益）');
        return true;
      } catch (e) { this.state.modal.error = e.message || String(e); return false; }
    },

    async addQuotaCheckin({ provider_key, channel, status, quota_amount, note }) {
      await this._mutateLedger((draft) => {
        draft.quotas = draft.quotas || [];
        draft.quotas.push({ id: this._allocId(draft), instrument_id: provider_key || '', channel: channel || '默认渠道', status, quota_amount: quota_amount !== '' && quota_amount !== null && quota_amount !== undefined ? Number(quota_amount) : null, captured_at: new Date().toISOString(), source: 'manual_quick', ttl_minutes: status === 'sold_out' ? 720 : 240, note: note || '' });
      });
      this.toast('ok', '额度状态已打卡（过有效期会自动变灰且不再触发提醒）');
    },

    // ---------------- 规则与提醒 ----------------
    openRuleModal(rule = null, preset = null) {
      this.state.ruleDraft = rule ? Object.assign({}, rule, { instrument_key: rule.instrument_key || rule.instrument_id || '' }) : {
        id: null, name: '', metric: (preset && preset.metric) || 'yield7d_pct', operator: 'lt', threshold: (preset && preset.threshold) || '', instrument_key: (preset && preset.instrument_key) || '', channel: '', cooldown_minutes: 360, enabled: true,
      };
      this.openModal('rule');
    },

    async submitRule() {
      const d = this.state.ruleDraft;
      if (d.threshold === '' || Number.isNaN(Number(d.threshold))) { this.state.modal.error = '请填写阈值数值'; return false; }
      await this._mutateLedger((draft) => {
        draft.rules = draft.rules || [];
        const obj = { id: d.id || this._allocId(draft), name: d.name || `规则：指标 ${d.metric} ${d.operator} ${d.threshold}`, metric: d.metric, operator: d.operator, threshold: Number(d.threshold), instrument_id: d.instrument_key || null, channel: d.channel || '', scope: d.instrument_key ? 'instrument' : 'all', cooldown_minutes: Number(d.cooldown_minutes || 360), enabled: d.enabled !== false };
        if (d.id) {
          const i = draft.rules.findIndex((r) => Number(r.id) === Number(d.id));
          if (i >= 0) draft.rules[i] = Object.assign({}, draft.rules[i], obj);
          else draft.rules.push(obj);
        } else draft.rules.push(obj);
      });
      this.closeModal(true);
      this.toast('ok', '提醒规则已保存（页面打开或定时巡检时本地判定）');
      return true;
    },

    async toggleRule(id, enabled) {
      await this._mutateLedger((draft) => { const r = (draft.rules || []).find((x) => Number(x.id) === Number(id)); if (r) r.enabled = enabled !== false ? true : false; });
    },

    async deleteRule(id) {
      const beforeRules = JSON.parse(JSON.stringify((await this.storage.getState()).rules || []));
      const removed = beforeRules.filter((r) => (r.uid && String(r.uid) === String(id)) || String(r.id) === String(id));
      await this._mutateLedger((draft) => { draft.rules = (draft.rules || []).filter((r) => !removed.some((d) => (d.uid && d.uid === r.uid) || (!d.uid && !r.uid && String(d.id) === String(r.id)))); });
      this.toast('info', '规则已删除', {
        actionLabel: '撤销', life: 6000,
        onAction: async () => {
          await this._mutateLedger((draft) => {
            draft.rules = draft.rules || [];
            for (const r of removed) {
              const exists = draft.rules.some((x) => (r.uid && x.uid === r.uid) || (!r.uid && String(x.id) === String(r.id)));
              if (!exists) draft.rules.push(JSON.parse(JSON.stringify(r)));
            }
          });
        },
      });
    },

    async markAllAlertsRead() {
      await this._mutateLedger((draft) => { (draft.alert_events || []).forEach((e) => { e.ack = true; }); });
    },

    async evaluateRulesNow() {
      this._evalRulesSilent(await this.storage.getState(), null, this.state.overview, []);
      await this.loadAll({ silent: true });
      this.toast('ok', '已执行一次规则检查（新触发事项见上方提醒列表）');
    },

    // ---------------- 手工添加与批量粘贴导入 ----------------
    async submitManualProduct() {
      const p = this.state.modal.payload || {};
      const code = String(p.manualCode || p.query || '').trim();
      const name = String(p.manualName || '').trim() || code;
      if (!code) { this.state.modal.error = '请填写份额代码或基金代码'; return false; }
      const prov = p.manualProvider || 'fund';
      const pk = `${prov}:${code.toUpperCase()}`;
      await this._mutateLedger((draft) => {
        draft.instruments_extra = draft.instruments_extra || [];
        if (!draft.instruments_extra.some((x) => x.provider_key === pk)) {
          draft.instruments_extra.push({ provider_key: pk, name, share_code: code.toUpperCase(), fund_code: prov === 'fund' ? code : '', asset_type: prov === 'fund' ? 'fund' : 'bank_wealth', unit_kind: p.manualUnitKind || 'nav', provider: prov, channel_org: p.manualChannel || '', currency: 'CNY' });
        }
      });
      await this.addWatch(pk, { silent: true });
      this.closeModal(true);
      this.toast('ok', `已手工建档「${name}」，如属未接入自动净值的产品可在详情补录净值`);
      return true;
    },

    async parsePasteNow() {
      const blocks = parseSmartPaste(this.state.pasteText);
      this.state.pasteBusy = true;
      const out = [];
      try {
        for (const b of blocks.slice(0, 30)) {
          const row = Object.assign({}, b, { matched: null, candidates: [], statusText: '', selected: true, sharesInput: b.shares || '', amountInput: b.amount || '', navInput: b.nav || '' });
          const query = b.codes[0] || b.fund_codes[0] || b.name_hint || '';
          if (query) {
            const r = await this.market.search(query, { limit: 5 });
            row.candidates = r.items || [];
            row.matched = row.candidates[0] || null;
            if (b.name_hint && row.matched && row.matched.title && !row.matched.title.includes(b.name_hint.slice(0, 3))) {
              // 名称不完全相符时展示备选让用户点选确认
              row.statusText = '已匹配代码，请核对产品名是否正确';
            } else row.statusText = row.matched ? `已匹配：${row.matched.title}` : '未自动匹配到，请手动选择';
          }
          out.push(row);
        }
        this.state.pasteItems = out;
      } finally { this.state.pasteBusy = false; }
    },

    async importPasteItems() {
      const chosen = this.state.pasteItems.filter((x) => x.selected && x.matched);
      if (!chosen.length) { this.toast('info', '请至少勾选一项已匹配的产品'); return false; }
      const beforeIds = new Set(((await this.storage.getState()).transactions || []).map((t) => t.uid || String(t.id)));
      this._lastInstrumentsForCore = await this.market.buildInstrumentsForLedger(await this.storage.getState());
      await this._mutateLedger((draft) => {
        for (const item of chosen) {
          const c = item.matched;
          const pk = c.provider_key;
          if (!pk) continue;
          if (!pk.startsWith('fund:') && !(draft.instruments_extra || []).some((x) => x.provider_key === pk)) {
            draft.instruments_extra = draft.instruments_extra || [];
            draft.instruments_extra.push({ provider_key: pk, name: c.title, share_code: c.share_code || c.code_label, fund_code: c.fund_code || '', asset_type: c.asset_type || 'bank_wealth', unit_kind: c.unit_kind || 'nav', provider: c.provider || pk.split(':')[0], channel_org: '', currency: 'CNY' });
          }
          if (!draft.watchlist.includes(pk)) draft.watchlist.push(pk);
        }
      });
      this._lastInstrumentsForCore = await this.market.buildInstrumentsForLedger(await this.storage.getState());
      let importedCount = 0, skippedCount = 0;
      for (const item of chosen) {
        const c = item.matched;
        const isIncome = c.unit_kind === 'income' || c.asset_type === 'money_fund';
        const sh = Number(item.sharesInput || 0), amt = Number(item.amountInput || 0);
        // 货基/万份收益型产品面值 1 元/份，本金取填写金额（或份额×1 面值）；严禁把万份收益 wanshou 当成单位净值折算本金
        const navRaw = isIncome ? 1.0 : Number(item.navInput || c.latest_nav || 0);
        const effAmount = amt > 0 ? amt : (isIncome && sh > 0 ? sh : sh * navRaw);
        if (!(effAmount > 0)) { skippedCount++; continue; }
        let okRow = false;
        try {
          await this._mutateLedger((draft) => {
            const payload = {
              instrument_id: c.provider_key, side: 'BUY', order_date: todayLocalIso(),
              amount: effAmount, shares: !isIncome && sh > 0 ? sh : null,
              nav: !isIncome && navRaw > 0 ? navRaw : null, fee: 0,
              channel_org: item.channelOrg || '默认平台', status: isIncome || (sh > 0 && navRaw > 0) ? 'confirmed' : 'pending',
              note: '批量粘贴导入',
            };
            const r = this.core.applyTxToState({ ...draft }, payload, { instruments: this._lastInstrumentsForCore || [] });
            if (r && r.state) { this._replaceDraft(draft, r.state); okRow = true; }
          });
        } catch (e) { okRow = false; }
        if (okRow) importedCount++; else skippedCount++;
      }
      this.state.pasteItems = [];
      this.state.pasteText = '';
      if (importedCount) {
        const afterTx = (await this.storage.getState()).transactions || [];
        const addedKeys = afterTx.filter((t) => !beforeIds.has(t.uid || String(t.id))).map((t) => t.uid || String(t.id));
        this.toast(skippedCount ? 'info' : 'ok', `已导入 ${importedCount} 笔持仓${skippedCount ? `，跳过 ${skippedCount} 笔（缺本金或信息不足）` : ''}`, {
          actionLabel: '撤销本次导入', life: 10000,
          onAction: async () => {
            // 仅删除本次导入新增的流水，不覆盖导入后用户新增的其它记录
            const keySet = new Set(addedKeys);
            await this._mutateLedger((draft) => {
              draft.transactions = (draft.transactions || []).filter((t) => !keySet.has(t.uid || String(t.id)));
            });
          },
        });
      } else {
        this.toast('error', '未导入任何持仓：请填写本金金额或有效份额净值');
      }
      return importedCount > 0;
    },

    async importCsvText(csvText, channelOrg) {
      const beforeIds = new Set(((await this.storage.getState()).transactions || []).map((t) => t.uid || String(t.id)));
      const text = String(csvText || '').trim();
      if (!text) throw new Error('CSV 内容为空');
      const lines = text.split(/\r?\n/).filter((l) => l.trim());
      // 简单标准 CSV 行解析（兼容引号与逗号）
      const rows = lines.map((line) => {
        const out = []; let cur = '', inQ = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') { if (inQ && line[i + 1] === '"') { cur += '"'; i++; } else inQ = !inQ; }
          else if (ch === ',' && !inQ) { out.push(cur); cur = ''; }
          else cur += ch;
        }
        out.push(cur);
        return out.map((s) => s.trim());
      });
      const head = rows[0].map((h) => h.toLowerCase());
      const pick = (r, names) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0 && r[i] !== undefined && r[i] !== '') return r[i]; } return ''; };
      let okCount = 0, errCount = 0;
      this._lastInstrumentsForCore = await this.market.buildInstrumentsForLedger(await this.storage.getState());
      for (const r of rows.slice(1)) {
        try {
          const code = pick(r, ['code', 'share_code', 'fund_code', '份额代码', '代码']);
          const name = pick(r, ['name', '产品名称', '名称']);
          const sideRaw = pick(r, ['side', '方向', '类型']) || 'BUY';
          const side = /赎|卖|SELL/i.test(sideRaw) ? 'SELL' : (/分|DIV/i.test(sideRaw) ? 'DIVIDEND' : 'BUY');
          const date = pick(r, ['order_date', 'date', '确认日期', '日期']) || todayLocalIso();
          const cd = pick(r, ['confirm_date', '确认日期']) || date;
          const amount = Number(pick(r, ['amount', '金额']) || 0) || null;
          const shares = Number(pick(r, ['shares', '份额']) || 0) || null;
          const nav = Number(pick(r, ['nav', '净值']) || 0) || null;
          const fee = Number(pick(r, ['fee', '手续费']) || 0) || 0;
          const extRef = pick(r, ['external_ref', '流水号', 'ref']) || '';
          if (!code) throw new Error('缺少代码');
          // 搜索定位 canonical provider_key
          const found = await this.market.search(code, { limit: 5 });
          // 仅接受精确代码匹配，绝不拿模糊首条候选猜产品身份
          const cand = (found.items || []).find((x) => String(x.code_label || '').toLowerCase() === code.toLowerCase() || String(x.provider_key || '').toLowerCase() === code.toLowerCase() || String(x.share_code || '').toLowerCase() === code.toLowerCase());
          if (!cand) throw new Error('未精确匹配到代码 ' + code + '，请核对代码或在界面手动添加');
          const pk = cand.provider_key;
          await this._mutateLedger((draft) => {
            if (!pk.startsWith('fund:') && !(draft.instruments_extra || []).some((x) => x.provider_key === pk)) {
              draft.instruments_extra = draft.instruments_extra || [];
              draft.instruments_extra.push({ provider_key: pk, name: name || (cand && cand.title) || code, share_code: code, asset_type: 'bank_wealth', unit_kind: (cand && cand.unit_kind) || 'nav', provider: pk.split(':')[0], channel_org: channelOrg || '', currency: 'CNY' });
            }
            // 幂等去重：external_ref 相同则跳过
            if (extRef && (draft.transactions || []).some((t) => t.external_ref && t.external_ref === extRef)) return;
            const payload = { instrument_id: pk, side, order_date: date.slice(0, 10), confirm_date: cd.slice(0, 10), amount, shares, nav, fee, channel_org: channelOrg || '', status: (shares || (amount && nav)) ? 'confirmed' : 'pending', external_ref: extRef, note: 'CSV 导入' };
            const res = this.core.applyTxToState({ ...draft }, payload, { instruments: this._lastInstrumentsForCore || [] });
            if (res && res.state) this._replaceDraft(draft, res.state);
          });
          okCount++;
        } catch (e) { errCount++; }
      }
      const afterTx = (await this.storage.getState()).transactions || [];
      const addedKeys = afterTx.filter((t) => !beforeIds.has(t.uid || String(t.id))).map((t) => t.uid || String(t.id));
      const opts = { actionLabel: addedKeys.length ? '撤销本次导入' : '', life: addedKeys.length ? 10000 : 4000 };
      if (addedKeys.length) {
        opts.onAction = async () => {
          const keySet = new Set(addedKeys);
          await this._mutateLedger((draft) => { draft.transactions = (draft.transactions || []).filter((t) => !keySet.has(t.uid || String(t.id))); });
          await this.loadAll({ silent: true });
        };
      }
      this.toast(okCount ? 'ok' : 'info', `CSV 导入完成：成功 ${okCount} 笔，跳过/失败 ${errCount} 笔`, opts);
      return { imported: okCount, errors: errCount };
    },

    // ---------------- 备份口令、#np_pack 导入、恢复与撤销（无刷新！） ----------------
    async _buildBackupPayload() {
      const raw = await this.storage.getState();
      // 用 exportLegacyShape 仅导出业务字段，彻底剥离 _sync_meta（含已删除实体历史值）、_field_hlc、_tombstones 等同步内部数据
      const cleanLocal = this._stLib && typeof this._stLib.exportLegacyShape === 'function'
        ? this._stLib.exportLegacyShape(raw)
        : JSON.parse(JSON.stringify(raw, (k, v) => (k.startsWith('_') ? undefined : v)));
      return { app: 'NavPulseLocal', exported_at: new Date().toISOString(), local: cleanLocal };
    },

    _assertValidBackupPayload(payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('备份内容不是有效的账本对象');
      const loc = payload.local && typeof payload.local === 'object' ? payload.local : payload;
      if (!Array.isArray(loc.transactions)) throw new Error('备份内容缺少流水列表（transactions），拒绝恢复以防清空账本');
      return loc.transactions.length;
    },

    openTokenModal(tab = 'export') {
      this.state.tokenBox.tab = tab || 'export';
      this.openModal('token');
    },

    async exportTokenNow() {
      this.state.tokenBox.busy = true;
      try {
        const payload = await this._buildBackupPayload();
        const r = await encodeLedgerToken(payload, this.state.tokenBox.password);
        this.state.tokenBox.out = r.token;
        const okCopy = await this.copyText(r.token);
        this.state.tokenBox.message = okCopy ? '口令已复制到剪贴板，请粘贴到微信「文件传输助手」收藏保存' : '口令已生成，请全选下方文本复制保存';
        this.toast('ok', this.state.tokenBox.message);
        return r.token;
      } catch (e) { this.toast('error', '生成口令失败：' + (e.message || e)); return ''; }
      finally { this.state.tokenBox.busy = false; }
    },

    async copyText(text) {
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) { await navigator.clipboard.writeText(text); return true; }
      } catch (e) {}
      if (typeof document !== 'undefined') {
        try {
          const ta = document.createElement('textarea');
          ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          return !!ok;
        } catch (e) {}
      }
      return false;
    },

    async previewTokenNow() {
      this.state.tokenBox.busy = true;
      try {
        const inputSnapshot = this.state.tokenBox.input, pwSnapshot = this.state.tokenBox.password;
        const r = await decodeLedgerToken(inputSnapshot, pwSnapshot);
        this._assertValidBackupPayload(r.payload);
        this.state.tokenBox.preview = r.summary;
        this.state.tokenBox._decodedPayload = r.payload;
        this.state.tokenBox._decodedInput = inputSnapshot;
        this.state.tokenBox._decodedPw = pwSnapshot;
        this.state.tokenBox.message = '解析成功，请核对流水笔数无误后再确认恢复';
      } catch (e) {
        this.state.tokenBox.preview = null;
        this.state.tokenBox._decodedPayload = null;
        this.state.tokenBox._decodedInput = null;
        this.state.tokenBox.message = '';
        this.toast('error', e.message || String(e));
      } finally { this.state.tokenBox.busy = false; }
    },

    async applyTokenNow() {
      // 输入框或密码在预览后被改动时，绝不拿旧预览载荷恢复，强制按当前输入重新解析
      if (!this.state.tokenBox._decodedPayload || this.state.tokenBox._decodedInput !== this.state.tokenBox.input || this.state.tokenBox._decodedPw !== this.state.tokenBox.password) {
        await this.previewTokenNow();
        if (!this.state.tokenBox._decodedPayload) return false;
      }
      this._assertValidBackupPayload(this.state.tokenBox._decodedPayload);
      const prevPayload = await this._buildBackupPayload();
      this.state.tokenBox.busy = true;
      try {
        await this._replaceAllState(this.state.tokenBox._decodedPayload);
        await this.loadAll({ silent: true });
        const revAfter = Number((await this.storage.getState())._rev || 0);
        this.state.tokenBox.input = ''; this.state.tokenBox.preview = null; this.state.tokenBox._decodedPayload = null; this.state.tokenBox._decodedInput = null;
        this.closeModal(true);
        this.toast('ok', `已恢复账本（共 ${(await this.storage.getState()).transactions?.length || 0} 笔流水）`, {
          actionLabel: '撤销恢复', life: 10000,
          onAction: async () => {
            const curRev = Number((await this.storage.getState())._rev || 0);
            if (curRev !== revAfter) {
              this.dangerConfirm('恢复后又有了新的改动', '撤销整库恢复会回到恢复前的旧快照，覆盖恢复后你新做的改动。确定继续吗？', '确认覆盖回滚', async () => {
                await this._replaceAllState(prevPayload);
                await this.loadAll({ silent: true });
              });
              return;
            }
            await this._replaceAllState(prevPayload);
            await this.loadAll({ silent: true });
          },
        });
        return true;
      } catch (e) { this.toast('error', '恢复失败：' + (e.message || e)); return false; }
      finally { this.state.tokenBox.busy = false; }
    },

    async importBackupObject(payload) {
      this._assertValidBackupPayload(payload);
      const prevPayload = await this._buildBackupPayload();
      await this._replaceAllState(payload);
      await this.loadAll({ silent: true });
      const revAfter = Number((await this.storage.getState())._rev || 0);
      this.toast('ok', '已导入备份账本', {
        actionLabel: '撤销导入', life: 10000,
        onAction: async () => {
          const curRev = Number((await this.storage.getState())._rev || 0);
          if (curRev !== revAfter) {
            this.dangerConfirm('导入后又有了新的改动', '撤销整库导入会覆盖导入后新做的改动，确定继续吗？', '确认覆盖回滚', async () => {
              await this._replaceAllState(prevPayload);
              await this.loadAll({ silent: true });
            });
            return;
          }
          await this._replaceAllState(prevPayload);
          await this.loadAll({ silent: true });
        },
      });
      return true;
    },

    async downloadBackupJson() {
      const payload = await this._buildBackupPayload();
      if (typeof document === 'undefined') return;
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `navpulse-backup-${todayLocalIso()}.json`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    async _processHashImports() {
      if (typeof location === 'undefined' || typeof history === 'undefined') return;
      // 链接参数只触发预览确认，绝不静默改写账本或把本地账本同步到陌生空间（先移除 hash 防止刷新重复弹窗）
      const pairParam = extractFragmentParam(location.hash, 'np_pair');
      if (pairParam) {
        try { history.replaceState(null, '', location.pathname + location.search + '#/today'); } catch (e) {}
        try {
          const b = decodePairBundle('#np_pair=' + pairParam);
          const curCount = ((await this.storage.getState()).transactions || []).length;
          this.dangerConfirm(
            '加入这份设备配对吗？',
            `目标同步空间 ${String(b.vault_id || '').slice(0, 8)}…（来源设备：${b.deviceLabel || '新设备'}）。本机当前已有 ${curCount} 笔流水，加入后本机与云端账本将做端到端加密合并（各自独有的流水都会保留），之后任一端的记账改动会同步到该空间所有设备。若这不是你本人刚刚生成并发来的配对链接，请点取消。`,
            '确认加入同步',
            async () => {
              const ok = await this.joinSyncWithPairText('#np_pair=' + pairParam);
              if (!ok) throw new Error('配对未完成，请核对网络连接或重新生成配对码');
            },
          );
        } catch (e) { this.toast('error', e.message || String(e), { life: 8000 }); }
        return;
      }
      const packParam = extractFragmentParam(location.hash, 'np_pack');
      if (packParam) {
        try { history.replaceState(null, '', location.pathname + location.search + '#/today'); } catch (e) {}
        try {
          const pack = await decodeFragmentPack('#np_pack=' + packParam);
          const n = this._assertValidBackupPayload(pack);
          const curCount = ((await this.storage.getState()).transactions || []).length;
          this.dangerConfirm(
            '用这个导入包替换本机账本吗？',
            `导入包内包含 ${n} 笔流水；本机当前有 ${curCount} 笔流水。确认后本机账本将替换为导入包内容（完成后可通过提示条上的「撤销导入」按钮回滚）。若这不是你本人刚导出的备份包，请点取消。`,
            '确认导入并替换',
            async () => {
              await this.importBackupObject(pack);
              this.go('today');
            },
          );
        } catch (e) { this.toast('error', '导入包解析失败：' + (e.message || e), { life: 8000 }); }
      }
    },

    // ---------------- 同步 v2（D1 加密增量操作日志） ----------------
    async _importAesKeyFromB64(b64) {
      const raw = b64UrlToBytes(b64);
      return globalThis.crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
    },

    async _importEntityHmacKey(b64) {
      const raw = b64UrlToBytes(b64);
      return globalThis.crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    },

    // 设备端包装密钥（不可导出 CryptoKey 存于 IndexedDB，支持结构化克隆），用于把 DEK/deviceToken 密封后落盘，
    // 避免同步配置 KV 中以可逆明文形式存放密钥与凭证（口令信封 keyEnvelope 仍用于跨端口令恢复）。
    async _getDeviceWrapKey() {
      if (this._deviceWrapKey) return this._deviceWrapKey;
      // 注意：部分浏览器（实测 Edge）对嵌在普通对象里的 CryptoKey structuredClone 后句柄解密报 OperationError。
      // 因此在 IDB 只持久化 32 字节随机种子字符串，通过 SHA-256 域分离哈希确定性派生不可导出 AES-GCM 密钥。
      const kvKey = 'device_wrap_seed_v2';
      let seedB64 = await this.storage.getKV(kvKey);
      if (!seedB64 || typeof seedB64 !== 'string' || b64UrlToBytes(seedB64).length !== 32) {
        seedB64 = bytesToB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        await this.storage.setKV(kvKey, seedB64);
      }
      const seed = b64UrlToBytes(seedB64);
      const tag = new TextEncoder().encode(':device-wrap-aes256-v2');
      const all = new Uint8Array(seed.length + tag.length);
      all.set(seed, 0); all.set(tag, seed.length);
      const keyBytes = await globalThis.crypto.subtle.digest('SHA-256', all);
      const k = await globalThis.crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      this._deviceWrapKey = k;
      return k;
    },

    async _sealSyncCreds(c) {
      if (!c) return null;
      const wrapKey = await this._getDeviceWrapKey();
      const plain = new TextEncoder().encode(JSON.stringify({
        dekB64: c.dekB64 || '', deviceToken: c.deviceToken || '', entityHmacKeyB64: c.entityHmacKeyB64 || '',
      }));
      const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
      const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, plain);
      return {
        v: 2, endpoint: c.endpoint, vaultId: c.vaultId, deviceId: c.deviceId, deviceLabel: c.deviceLabel || '',
        keyEnvelope: c.keyEnvelope || null, lastSyncAt: c.lastSyncAt || '',
        secretEnc: { iv: bytesToB64Url(iv), ct: bytesToB64Url(new Uint8Array(ct)) },
      };
    },

    async _openSyncCreds(rec) {
      if (!rec || typeof rec !== 'object') return rec;
      if (rec.secretEnc && rec.secretEnc.iv && rec.secretEnc.ct) {
        try {
          const wrapKey = await this._getDeviceWrapKey();
          const pt = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64UrlToBytes(rec.secretEnc.iv) }, wrapKey, b64UrlToBytes(rec.secretEnc.ct));
          const inner = JSON.parse(new TextDecoder().decode(pt));
          return Object.assign({}, rec, inner);
        } catch (e) {
          return Object.assign({}, rec, { dekB64: '', deviceToken: '' });
        }
      }
      return Object.assign({}, rec); // 兼容升级前明文记录，下次 _persistSyncCreds 会自动改写为密封信封
    },

    async _persistSyncCreds() {
      if (!this.storage) return;
      if (!this.syncCreds) { await this.storage.setKV('sync_v2_creds', null); return; }
      await this.storage.setKV('sync_v2_creds', await this._sealSyncCreds(this.syncCreds));
    },

    async _migrateLegacySyncKvForVault(vaultId) {
      const flag = 'sync_scoped_kv_migrated_' + String(vaultId);
      if (await this.storage.getKV(flag)) return;
      const suf = ':v2:' + vaultId;
      for (const base of ['sync_last_seq', 'sync_shadow', 'sync_last_hlc']) {
        const scopedVal = await this.storage.getKV(base + suf);
        const legacyVal = await this.storage.getKV(base);
        if (scopedVal === undefined && legacyVal !== undefined && legacyVal !== null) {
          await this.storage.setKV(base + suf, legacyVal);
        }
        await this.storage.setKV(base, base === 'sync_last_seq' ? 0 : null);
      }
      await this.storage.setKV(flag, true);
    },

    // 切换/关闭同步空间时清理旧空间的引擎定时器、outbox、CRDT 内部时钟/墓碑与游标，避免串空间污染；本地账本业务数据完整保留
    async _resetSyncStateForVaultSwitch() {
      // 旧空间尚有未上传操作时先尽力推送一次（5s 超时保护），随后关闭旧引擎并清空 outbox 防止发往新空间
      if (this.syncEngine && this.syncCreds && typeof this.syncEngine.syncOnce === 'function') {
        try { await Promise.race([this.syncEngine.syncOnce({ silent: true }), new Promise((r) => setTimeout(r, 5000))]); } catch (e) {}
      }
      if (this.syncEngine) {
        try { if (typeof this.syncEngine.close === 'function') this.syncEngine.close(); else if (typeof this.syncEngine.stop === 'function') this.syncEngine.stop(); } catch (e) {}
      }
      try {
        const obs = await this.storage.getOutbox();
        if (obs && obs.length && this.storage.ackOutbox) await this.storage.ackOutbox(obs.map((o) => o.op_id));
      } catch (e) {}
      const oldVid = this.syncCreds && this.syncCreds.vaultId;
      if (oldVid) {
        const suf = ':v2:' + oldVid;
        for (const base of ['sync_last_seq', 'sync_shadow', 'sync_last_hlc']) {
          try { await this.storage.setKV(base + suf, base === 'sync_last_seq' ? 0 : null); } catch (e) {}
        }
      }
      await this.storage.transact((draft) => {
        draft._sync_meta = {};
        draft._tombstones = {};
        draft._applied_op_ids = [];
        draft._sync_conflicts = [];
      });
      this.syncEngine = null;
      this.dekKey = null;
      this.entityHmacKey = null;
      this.syncCreds = null;
      await this._persistSyncCreds();
      this.state.sync.enabled = false;
      this.state.sync.vaultId = '';
    },

    async _exportAesKeyToB64(key) {
      const raw = await globalThis.crypto.subtle.exportKey('raw', key);
      return bytesToB64Url(new Uint8Array(raw));
    },

    async _getSyncCrypto() {
      if (!this.syncLib) this.syncLib = await import('../sync/index.js');
      return this.syncLib;
    },

    async _startSyncEngine() {
      if (!this.syncCreds || !this.syncCreds.vaultId || !this.dekKey) return;
      const sc = await this._getSyncCrypto();
      if (!sc.createSyncEngine) throw new Error('同步客户端引擎模块不可用');
      const self = this;
      if (!this.entityHmacKey && this.syncCreds.entityHmacKeyB64) {
        this.entityHmacKey = await this._importEntityHmacKey(this.syncCreds.entityHmacKeyB64);
      }
      let lastAppliedSeq = -1;
      let refreshTimer = null;
      const engine = sc.createSyncEngine({
        storage: this.storage,
        fetchImpl: (input, init) => fetch(input, init),
        endpoint: this.syncCreds.endpoint,
        vaultId: this.syncCreds.vaultId,
        entityHmacKey: this.entityHmacKey || undefined,
        getDEK: () => self.dekKey,
        getDeviceAuth: () => (self.syncCreds ? self.syncCreds.deviceToken : ''),
        deviceId: self.syncCreds.deviceId,
        onStatus: (st) => {
          if (!st) return;
          if (st.syncing) {
            self.state.sync.statusText = '正在同步…';
          } else if (st.errorMessage || st.error || st.ok === false) {
            self.state.sync.error = st.errorMessage || st.error || '同步未完成';
            self.state.sync.statusText = '同步异常：' + self.state.sync.error;
          } else if (st.ok) {
            self.state.sync.error = '';
            self.state.sync.statusText = st.last_sync_at ? '自动同步已开启' : (self.state.sync.statusText || '自动同步已开启');
          }
          // 设备授权被吊销：停止自动重试并明确告知，不清空本地账本
          if ((st.unauthorized || st.authorized === false) && !self._syncUnauthHandled) {
            self._syncUnauthHandled = true;
            self.disableSyncHere({ silent: true, statusText: '设备授权已失效或被移除，已暂停自动同步（本机账本完整保留），请重新配对' }).catch(() => {});
            self.toast('error', '同步设备授权已失效，请在「我的」重新配对', { life: 8000 });
            return;
          }
          // 引擎后台/自动同步拉取远端新操作落库后，自动刷新视图（不刷新页面）
          if (!st.syncing && st.ok && typeof st.last_seq === 'number') {
            if (lastAppliedSeq === -1) { lastAppliedSeq = st.last_seq; return; }
            if (st.last_seq > lastAppliedSeq) {
              lastAppliedSeq = st.last_seq;
              if (refreshTimer) clearTimeout(refreshTimer);
              refreshTimer = setTimeout(() => {
                refreshTimer = null;
                self.loadAll({ silent: true }).catch(() => {});
              }, 150);
            }
          }
        },
      });
      this.syncEngine = engine;
      this.state.sync.enabled = true;
      this.state.sync.lastSyncAt = this.syncCreds.lastSyncAt || '';
    },

    async _refreshSyncStatusFields() {
      const s = this.state.sync;
      s.busy = false;
      try {
        if (this.storage && this.syncCreds) {
          s.lastSyncAt = this.syncCreds.lastSyncAt || s.lastSyncAt || '';
        }
        if (this.syncEngine && this.syncEngine.getStatus) {
          const st = this.syncEngine.getStatus();
          const errText = st && (st.errorMessage || st.error);
          const okTime = st && (st.last_sync_at || st.lastSyncAt);
          if (errText) {
            s.statusText = `同步异常：${errText}`;
            s.error = errText;
          } else if (st && st.ok) {
            s.statusText = okTime || s.lastSyncAt ? '自动同步已开启' : s.statusText;
          }
        }
      } catch (e) {}
      try {
        const ls = await this.storage.getState();
        s.conflicts = ls._sync_conflicts || [];
        s.conflictsCount = (ls._sync_conflicts || []).length;
      } catch (e) {}
    },

    async enableNewSync(passphrase, deviceLabel = '') {
      if (!passphrase || String(passphrase).length < 8) {
        this.toast('error', '同步口令请至少 8 位（建议字母+数字组合，它是解锁账本密钥的唯一密码，忘记无法找回）');
        return false;
      }
      this.state.sync.busy = true;
      try {
        const endpoint = DEFAULT_SYNC_ENDPOINT;
        // 1. 在 D1 创建新 vault 与首台设备凭证
        const r = await fetch(endpoint + '/v2/vaults', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ device_label: deviceLabel || '我的主设备' }) });
        const j = await r.json();
        if (!r.ok || !j.vault_id) throw new Error(j.message || j.error || ('创建云端空间失败 HTTP ' + r.status));

        // 2. 生成随机 DEK，并用口令派生 KEK 包裹保存（以后改密码只换包裹不碰数据）
        const sc = await this._getSyncCrypto();
        const dekKey = await sc.generateDEK();
        const wrapped = await sc.wrapDEK(dekKey, passphrase);
        const dekB64 = await this._exportAesKeyToB64(dekKey);

        if (this.syncCreds || this.syncEngine) await this._resetSyncStateForVaultSwitch();
        const entityHmacKeyB64 = bytesToB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        this.entityHmacKey = await this._importEntityHmacKey(entityHmacKeyB64);
        this.syncCreds = {
          endpoint, vaultId: j.vault_id, deviceId: j.device_id, deviceToken: j.device_token,
          deviceLabel: deviceLabel || '我的主设备', dekB64, keyEnvelope: wrapped, lastSyncAt: '', entityHmacKeyB64,
        };
        // 同步 client engine 需要持久化的本地 deviceId 与服务端 deviceId 对齐：使用服务端下发的 device_id 作为设备身份，避免混淆
        this.deviceId = j.device_id;
        await this.storage.setKV('sync_device_id', this.deviceId);
        await this._persistSyncCreds();
        this.dekKey = dekKey;
        this.state.sync.vaultId = j.vault_id;
        this.state.sync.deviceId = j.device_id;
        this.state.sync.endpoint = endpoint;
        this.state.sync.deviceLabel = this.syncCreds.deviceLabel;
        this.state.sync.error = '';

        await this._startSyncEngine();

        // 初始上传统一交由引擎在首轮 syncOnce 内基于空 sync_shadow 生成 put（自动在真实 draft 上分配并持久化 uid），避免双套初始化重复入队
        const firstSync = await this.syncNow({ silent: false });
        if (firstSync && firstSync.ok === false) throw new Error('首次上传未成功：' + (firstSync.error || firstSync.message || '网络异常'));
        this.toast('ok', '已开启端到端加密自动同步！请在其他设备用「配对码/配对链接」加入（不要在新设备先建一个空同步）', { life: 7000 });
        return true;
      } catch (e) {
        this.toast('error', '开启同步失败：' + (e.message || e));
        return false;
      } finally { this.state.sync.busy = false; }
    },

    async createPairBundleForAnotherDevice() {
      if (!this.syncCreds || !this.syncCreds.vaultId) { this.toast('info', '请先在主设备开启自动同步'); return null; }
      this.state.sync.busy = true;
      try {
        const r = await fetch(`${this.syncCreds.endpoint}/v2/vaults/${encodeURIComponent(this.syncCreds.vaultId)}/devices`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${this.syncCreds.deviceToken}` },
          body: JSON.stringify({ device_label: '配对的新设备' }),
        });
        const j = await r.json();
        if (!r.ok || !j.device_token) throw new Error(j.message || '生成新设备凭证失败');
        const dekB64 = await this._exportAesKeyToB64(this.dekKey);
        const bundle = { v: 2, endpoint: this.syncCreds.endpoint, vault_id: this.syncCreds.vaultId, device_id: j.device_id, device_token: j.device_token, dek: dekB64, deviceLabel: j.device_label || '新设备' };
        const tokenText = encodePairBundle(bundle);
        const url = (typeof location !== 'undefined' ? location.origin + location.pathname : '') + '#np_pair=' + tokenText;
        return { text: tokenText, url, note: '配对码等同于这台账本的钥匙，请只发给你本人或家人的微信，不要发到公开群。链接打开后会先展示确认说明，经本人确认才会加入配对。' };
      } catch (e) {
        this.toast('error', '生成配对码失败：' + (e.message || e));
        return null;
      } finally { this.state.sync.busy = false; }
    },

    async joinSyncWithPairText(pairText) {
      this.state.sync.busy = true;
      try {
        const b = decodePairBundle(pairText);
        const endpoint = String(b.endpoint || DEFAULT_SYNC_ENDPOINT).replace(/\/+$/, '');
        const dekKey = await this._importAesKeyFromB64(b.dek);
        // 先验证设备 token 是否有效（拉 head）
        const headR = await fetch(`${endpoint}/v2/vaults/${encodeURIComponent(b.vault_id)}/head`, { headers: { 'Authorization': `Bearer ${b.device_token}` } });
        if (headR.status === 401 || headR.status === 403) throw new Error('该配对凭证已失效或被主设备移除，请重新生成配对码');
        if (!headR.ok) throw new Error('连接同步服务失败 HTTP ' + headR.status);

        // 切换到不同空间前清理旧空间的游标/outbox/CRDT 时钟；本地既有业务流水保留并通过引擎首轮 shadow diff 合并上传
        const prevCreds = this.syncCreds ? Object.assign({}, this.syncCreds) : null;
        const sameVault = prevCreds && prevCreds.vaultId === b.vault_id;
        if (sameVault && this.syncEngine) {
          try { this.syncEngine.close(); } catch (e) {}
          this.syncEngine = null;
        } else if (this.syncCreds || this.syncEngine) {
          await this._resetSyncStateForVaultSwitch();
        }

        const entityHmacKeyB64 = bytesToB64Url(globalThis.crypto.getRandomValues(new Uint8Array(32)));
        const creds = { endpoint, vaultId: b.vault_id, deviceId: b.device_id, deviceToken: b.device_token, deviceLabel: b.deviceLabel || '配对设备', dekB64: b.dek, lastSyncAt: '', entityHmacKeyB64 };
        this.syncCreds = creds;
        this.dekKey = dekKey;
        this.entityHmacKey = await this._importEntityHmacKey(entityHmacKeyB64);
        this.deviceId = b.device_id;
        await this.storage.setKV('sync_device_id', this.deviceId);
        await this._persistSyncCreds();
        this.state.sync.enabled = true;
        this.state.sync.vaultId = b.vault_id;
        this.state.sync.deviceId = b.device_id;
        this.state.sync.endpoint = endpoint;
        this.state.sync.error = '';

        try {
          await this._startSyncEngine();
          // 引擎首轮同步基于空 sync_shadow 自动把本地既有流水生成 put 合并上传，与远端拉取操作 CRDT 收敛
          const joinSync = await this.syncNow({ silent: true });
          if (!joinSync || joinSync.ok === false) throw new Error((joinSync && (joinSync.error || joinSync.message)) || '首次同步未完成');
          await this.loadAll({ silent: true });
          this.toast('ok', '已成功加入多端同步！之后任意一端记账会自动同步到其他端');
          return true;
        } catch (joinErr) {
          // 首次同步失败不虚报成功：恢复原空间或干净关闭本次失败配对
          try { await this._resetSyncStateForVaultSwitch(); } catch (e) {}
          if (prevCreds && !sameVault) {
            this.syncCreds = prevCreds;
            await this._persistSyncCreds();
            this.dekKey = await this._importAesKeyFromB64(prevCreds.dekB64);
            this.state.sync.enabled = true;
            this.state.sync.vaultId = prevCreds.vaultId;
            await this._startSyncEngine();
          } else {
            this.state.sync.enabled = false;
            this.state.sync.vaultId = '';
          }
          throw joinErr;
        }
      } catch (e) {
        this.toast('error', '加入同步失败：' + (e.message || e), { life: 8000 });
        return false;
      } finally { this.state.sync.busy = false; }
    },

    async syncNow({ silent = true } = {}) {
      if (!this.syncEngine || !this.syncCreds) return { ok: false, message: '尚未开启同步' };
      this.state.sync.busy = true;
      try {
        const r = await this.syncEngine.syncOnce({ silent });
        const st = this.syncEngine.getStatus ? this.syncEngine.getStatus() : {};
        if (r && r.unauthorized) {
          await this.disableSyncHere({ silent: true, statusText: '设备授权已失效或被移除，已暂停自动同步（本机账本完整保留），请重新配对' });
          if (!silent) this.toast('error', '设备授权已失效，请重新配对');
          return r;
        }
        if (this.syncCreds) {
          if (r && r.ok !== false) {
            this.syncCreds.lastSyncAt = (st && (st.last_sync_at || st.lastSyncAt)) || new Date().toISOString();
          }
          await this._persistSyncCreds();
        }
        this.state.sync.lastSyncAt = this.syncCreds ? (this.syncCreds.lastSyncAt || '') : '';
        this.state.sync.error = r && r.ok === false ? String(r.error || r.message || '同步未完成') : '';
        await this.loadAll({ silent: true });
        await this._refreshSyncStatusFields();
        if (!silent) {
          if (r.ok !== false) this.toast('ok', (r.pulled || r.pushed) ? `同步完成（拉取 ${r.pulled || 0} 条、上传 ${r.pushed || 0} 条新操作）` : '已是最新，无需同步');
          else this.toast('error', '同步未完成：' + (r.error || r.message || '未知原因'));
        }
        return r;
      } catch (e) {
        this.state.sync.error = String((e && e.message) || e);
        if (!silent) this.toast('error', '同步异常：' + (e.message || e));
        return { ok: false, message: String(e.message || e) };
      } finally { this.state.sync.busy = false; }
    },

    async disableSyncHere(opts = {}) {
      await this._resetSyncStateForVaultSwitch();
      this.state.sync.error = '';
      this.state.sync.statusText = (opts && opts.statusText) || '已在此设备关闭自动同步（本机账本完整保留，其他设备不受影响）';
      if (!opts || !opts.silent) this.toast('ok', this.state.sync.statusText);
      return true;
    },

    async resolveSyncConflict(index, choice = 'local') {
      const ls = await this.storage.getState();
      const list = (ls._sync_conflicts || []).slice();
      const c = list[index];
      if (!c) return;
      // SyncPanel 传入 local / remote（旧键名 incoming 兼容）；引擎 shadow diff 会把最终字段以新 HLC 同步到各端
      const useRemote = choice === 'remote' || choice === 'incoming';
      const chosen = useRemote ? (c.incoming || c.remote) : c.local;
      await this._mutateLedger((draft) => {
        draft._sync_conflicts = (draft._sync_conflicts || []).filter((x) => !(x.entity_id === c.entity_id && x.at === c.at));
        const tx = (draft.transactions || []).find((t) => t.uid === c.entity_id || t._eid === c.entity_id || String(t.id) === String(c.entity_id));
        if (tx && chosen) {
          Object.assign(tx, chosen);
        }
      });
      if (this.syncEngine && this.syncEngine.notifyLocalChange) this.syncEngine.notifyLocalChange();
      this.toast('ok', '已按你的选择处理该冲突项并同步到各设备');
    },

    // ---------------- Web Push 通知 ----------------
    _urlBase64ToUint8Array(base64String) {
      const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
      const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
      const rawData = atob(base64);
      const outputArray = new Uint8Array(rawData.length);
      for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
      return outputArray;
    },

    async _getSwRegistrationSafe() {
      if (typeof navigator === 'undefined' || !navigator.serviceWorker) return null;
      try {
        let reg = await navigator.serviceWorker.getRegistration();
        if (!reg) reg = await navigator.serviceWorker.register('./sw.js');
        if (!reg || !reg.pushManager) {
          const readyReg = await Promise.race([
            navigator.serviceWorker.ready,
            new Promise((resolve) => setTimeout(() => resolve(null), 8000)),
          ]);
          return readyReg || reg;
        }
        return reg;
      } catch (e) { return null; }
    },

    async _refreshPushStatus() {
      const p = this.state.push;
      p.supported = !!(typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window);
      p.permission = typeof Notification !== 'undefined' ? Notification.permission : 'default';
      p.standalone = !!(typeof window !== 'undefined' && (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone));
      if (p.supported) {
        try {
          const reg = await this._getSwRegistrationSafe();
          const sub = reg && reg.pushManager ? await reg.pushManager.getSubscription() : null;
          p.subscribed = !!sub;
        } catch (e) {}
      }
    },

    async subscribePushNotifications() {
      const p = this.state.push;
      if (!p.supported) { this.toast('info', '当前浏览器不支持 Web Push：iPhone/iPad 请先点底部分享“添加到主屏幕”，再从桌面图标打开后订阅。'); return false; }
      p.busy = true;
      try {
        // 必须在用户点击手势内立即请求权限
        const perm = await Notification.requestPermission();
        p.permission = perm;
        if (perm !== 'granted') { this.toast('info', '通知权限未授予，可在系统设置里为本网页开启通知'); return false; }
        const reg = await this._getSwRegistrationSafe();
        if (!reg || !reg.pushManager) throw new Error('离线/推送服务（Service Worker）尚未就绪，请联网刷新一次后再试');
        const vapidRes = await fetch(this.market.syncApiBase + '/api/push/vapid-public-key');
        if (!vapidRes.ok) throw new Error('推送服务尚未配置公网 VAPID 公钥');
        const vj = await vapidRes.json();
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: this._urlBase64ToUint8Array(vj.public_key) });
        }
        const codes = (this.state.watchlist || []).map((pk) => {
          const w = this.state.watchlistItems.find((x) => x.provider_key === pk);
          return { code: (w && w.code_label) || pk.split(':')[1] || '', provider: pk.split(':')[0] };
        }).filter((x) => x.code.length >= 2);
        const r = await fetch(this.market.syncApiBase + '/api/push/subscribe', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subscription: sub.toJSON ? sub.toJSON() : sub, codes: codes.slice(0, 100) }),
        });
        if (!r.ok) throw new Error('订阅保存失败 HTTP ' + r.status);
        p.subscribed = true;
        this.toast('ok', '净值更新推送已开启！晚间披露高峰发现新净值时会推送提醒你查看（不含金额）');
        return true;
      } catch (e) {
        this.toast('error', '开启推送失败：' + (e.message || e));
        return false;
      } finally { p.busy = false; }
    },

    async unsubscribePushNotifications() {
      try {
        const reg = await this._getSwRegistrationSafe();
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (sub) {
          try { await fetch(this.market.syncApiBase + '/api/push/unsubscribe', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) }); } catch (e) {}
          await sub.unsubscribe();
        }
        this.state.push.subscribed = false;
        this.toast('ok', '已关闭本设备的净值推送通知');
      } catch (e) { this.toast('error', '关闭推送失败：' + (e.message || e)); }
    },

    async _syncPushCodesSilent() {
      if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
      const reg = await this._getSwRegistrationSafe();
      const sub = reg ? await reg.pushManager.getSubscription() : null;
      if (!sub) return;
      const codes = (this.state.watchlist || []).map((pk) => {
        const w = (this.state.watchlistItems || []).find((x) => x.provider_key === pk);
        return { code: (w && w.code_label) || String(pk).split(':')[1] || '', provider: String(pk).split(':')[0] };
      }).filter((x) => x.code && x.code.length >= 2);
      await fetch(this.market.syncApiBase + '/api/push/subscribe', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub.toJSON ? sub.toJSON() : sub, codes: codes.slice(0, 100) }),
      });
    },

    async sendTestPush() {
      try {
        const reg = await this._getSwRegistrationSafe();
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (!sub) { this.toast('info', '请先点上方“开启净值更新推送”完成订阅'); return false; }
        const r = await fetch(this.market.syncApiBase + '/api/push/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subscription: sub.toJSON() }) });
        if (!r.ok) throw new Error('测试推送返回 HTTP ' + r.status);
        this.toast('ok', '测试推送已发送，稍等几秒看锁屏/通知中心（若未弹出请检查系统通知权限）');
        return true;
      } catch (e) { this.toast('error', '测试推送失败：' + (e.message || e)); return false; }
    },

    openAddModal(query = '') {
      this.openModal('addProduct', { query });
      if (query && query.trim()) {
        const p = this.state.modal.payload;
        p.searching = true;
        this.market.search(query.trim(), { limit: 20 }).then((r) => {
          if (this.state.modal.type === 'addProduct' && this.state.modal.payload === p) { p.searchResults = r.items || []; p.hint = r.hint || ''; }
        }).catch(() => {}).finally(() => { p.searching = false; });
      }
    },

    dangerConfirm(title, desc, confirmText, fn) {
      this.state.dangerDraft = { title, desc, confirmText: confirmText || '确认执行', fn };
      this.openModal('danger', { title, desc, confirmText: this.state.dangerDraft.confirmText });
    },

    async runDanger() {
      const fn = this.state.dangerDraft.fn;
      if (!fn) { this.closeModal(true); return; }
      this.state.modal.busy = true; this.state.modal.error = '';
      try {
        await fn();
        this.state.modal.busy = false;
        this.closeModal(true);
      } catch (e) { this.state.modal.busy = false; this.state.modal.error = (e && e.message) || String(e); }
    },

    async getCalendarMonth(yearMonth) {
      const ym = String(yearMonth || todayLocalIso().slice(0, 7));
      const parts = ym.split('-').map(Number);
      const y = parts[0], m = parts[1];
      const first = `${y}-${String(m).padStart(2, '0')}-01`;
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      const today = todayLocalIso();
      let last = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
      if (last > today) last = today;
      const ls = await this.storage.getState();
      const instruments = await this.market.buildInstrumentsForLedger(ls);
      const res = this.core.computePortfolio({
        anchor_date: last, start_date: first, accounts: ls.accounts || [], instruments,
        transactions: ls.transactions || [], balances: ls.balances || [], quotas: ls.quotas || [], rules: [],
      });
      const mp = {};
      (res.series || []).forEach((s) => { mp[s.date] = s.gain; });
      return mp;
    },

    formatMoney(v, digits = 2) {
      const n = Number(v || 0);
      return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
    },

    formatMoneySigned(v) {
      const n = Number(v || 0);
      return (n >= 0 ? '+' : '') + moneyFmt(n);
    },

    assetLabel: assetLabelOf,
  };

  return runtime;
}

const DEFAULT_SYNC_ENDPOINT = 'https://navpulse-sync-web.pages.dev';

function ensureEntityUidsCopy(state) {
  const copy = JSON.parse(JSON.stringify(state));
  ensureEntityUids(copy);
  return copy;
}
