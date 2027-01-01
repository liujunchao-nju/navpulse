/* NavPulse 双模式统一数据通道。
 * live 模式：调用本机 FastAPI（数据落 SQLite）。
 * snapshot 模式：公开数据来自 data/snapshot.json，个人账本/自选/额度/规则只写当前浏览器 localStorage。
 * UI 组件只调用 NavApi 的同名方法，并仅使用对象上的 .ref 作为资产引用，不感知底层差异。
 */
(function (root) {
  "use strict";
  var LS_KEY = "navpulse_local_v1";
  var SYNC_CFG_KEY = "navpulse_sync_cfg_v1";
  var Domain = root.NavDomain;

  function pad(n) { return String(n).padStart(2, "0"); }
  function addDaysIso(iso, delta) {
    return Domain.fromDayNum(Domain.dparse(iso) + delta);
  }
  function todayIso() { return Domain.todayIso(); }

  var QUOTA_LABELS = { ample: "额度充足", available: "有额度", limited: "额度紧张/限额", sold_out: "已售罄", closed: "未开放/暂停", unknown: "未知" };
  function enrichQuota(q, instName) {
    var now = Date.now();
    var cap = Date.parse(String(q.captured_at).replace("T", " ").slice(0, 19).replace(/-/g, "/"));
    var ageMin = isFinite(cap) ? Math.max(0, (now - cap) / 60000) : 99999;
    var stale = ageMin > Number(q.ttl_minutes || 60);
    var label = QUOTA_LABELS[q.status] || q.status;
    return Object.assign({}, q, {
      fresh_status_label: label,
      status_label: stale ? label + "（已过期）" : label,
      stale: stale, age_minutes: Math.round(ageMin * 10) / 10,
      captured_at: String(q.captured_at).replace("T", " ").slice(0, 19),
        instrument_name: instName || q.instrument_name || "",
      instrument_key: q.instrument_key || String(q.instrument_id),
    });
  }

  function defaultLocalState() {
    return {
      version: 1,
      _rev: 0,
      accounts: [],
      watchlist: [],
      instruments_extra: [],
      custom_navs: {},
      custom_incomes: {},
      transactions: [],
      balances: [],
      quotas: [],
      rules: [],
      alert_events: [],
      settings: { notify_channel: "inapp", theme: "light", color_scheme: "cn" },
      onboarding_dismissed: false,
      next_id: 1,
      meta_overrides: {},
    };
  }

  function allocId(s) {
    var id = Number(s.next_id) || 1;
    s.next_id = id + 1;
    return id;
  }

  function cleanSettings(s) {
    s = s || {};
    return {
      theme: s.theme !== undefined && s.theme !== null ? s.theme : "light",
      color_scheme: s.color_scheme !== undefined && s.color_scheme !== null ? s.color_scheme : "cn",
      notify_channel: "inapp",
    };
  }

  function normDateIso(v) {
    if (v === null || v === undefined) return "";
    var s = String(v).trim().replace(/[年月/.]/g, "-").replace(/日/g, "");
    var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) {
      var mm = pad(Number(m[2])), dd = pad(Number(m[3]));
      if (Number(m[2]) < 1 || Number(m[2]) > 12 || Number(m[3]) < 1 || Number(m[3]) > 31) return "";
      return m[1] + "-" + mm + "-" + dd;
    }
    var m8 = s.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (m8) return m8[1] + "-" + m8[2] + "-" + m8[3];
    return "";
  }

  function parseCsvRecords(text) {
    var s = String(text || "");
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1);
    var rows = [], row = [], field = "", inQuotes = false;
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      if (inQuotes) {
        if (ch === '"') {
          if (s[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ",") { row.push(field); field = ""; }
        else if (ch === "\r") {
          if (s[i + 1] === "\n") i++;
          row.push(field); rows.push(row); row = []; field = "";
        } else if (ch === "\n") {
          row.push(field); rows.push(row); row = []; field = "";
        } else field += ch;
      }
    }
    if (field !== "" || row.length > 0) { row.push(field); rows.push(row); }
    return rows.filter(function (r) {
      return r.some(function (c) { return String(c).trim() !== ""; });
    });
  }

  function parseCsvNum(v, label, defaultVal) {
    if (v === null || v === undefined || String(v).trim() === "") return defaultVal;
    var cleaned = String(v).replace(/[,，\s]/g, "");
    if (cleaned === "") return defaultVal;
    var n = Number(cleaned);
    if (!isFinite(n)) throw new Error((label || "数值") + "格式无效：" + v);
    return n;
  }

  function hashSig(str) {
    var h = 2166136261 >>> 0;
    for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  function resolveSide(raw) {
    if (raw === null || raw === undefined || String(raw).trim() === "") return "BUY";
    var s = String(raw).trim(), u = s.toUpperCase();
    var map = { BUY: "BUY", SELL: "SELL", DIVIDEND: "DIVIDEND" };
    if (map[u]) return map[u];
    if (s === "买入" || s === "申购") return "BUY";
    if (s === "卖出" || s === "赎回") return "SELL";
    if (s === "分红" || s === "现金分红") return "DIVIDEND";
    throw new Error("无法识别方向: " + raw);
  }

  var Api = {
    mode: "live",
    snapshot: null,
    bocCatalog: null,
    state: null,
    token: (function () { try { return sessionStorage.getItem("navpulse_token") || ""; } catch (e) { return ""; } })(),
    _initPromise: null,

    init: function () {
      var self = this;
      if (this._initPromise) return this._initPromise;
      this._initPromise = (async function () {
        self.state = self._loadLocal();
        var params = new URLSearchParams(location.search);
        var forceSnap = params.get("mode") === "snapshot";
        var forceLive = params.get("mode") === "live";
        // 已知静态托管域名直接进快照模式，避免无意义请求 /api/health 产生 404 拖慢首屏；
        // 局域网 IP / Tailscale IP 访问家中电脑时仍会正常探测后端。
        var host = (location.hostname || "").toLowerCase();
        var isKnownStaticHost = /\.(github\.io|pages\.dev|workers\.dev|workbuddy\.host)$/.test(host) || host === "pages.dev";
        var liveOk = false;
        if (!forceSnap && (!isKnownStaticHost || forceLive)) {
          try {
            var ctrl = new AbortController();
            var timer = setTimeout(function () { ctrl.abort(); }, 2200);
            var r = await fetch("api/health", { signal: ctrl.signal, headers: self._headers() });
            clearTimeout(timer);
            if (r.ok) {
              var j = await r.json();
              liveOk = !!(j && j.mode === "live");
            }
          } catch (e) { liveOk = false; }
        }
        if (liveOk && !forceSnap) {
          self.mode = "live";
        } else {
          self.mode = "snapshot";
          var sr = await fetch("data/snapshot.json", { cache: "no-cache" });
          if (!sr.ok) throw new Error("公开快照 data/snapshot.json 加载失败（HTTP " + sr.status + "）");
          self.snapshot = await sr.json();
          // 给静态资产加稳定 ref = provider_key
          (self.snapshot.instruments || []).forEach(function (it) { it.ref = it.uid || it.provider_key; it.id = it.provider_key; });
        }
        return self.mode;
      })();
      return this._initPromise;
    },

    setToken: function (t) {
      this.token = t || "";
      try { sessionStorage.setItem("navpulse_token", this.token); } catch (e) {}
    },

    _headers: function () {
      var h = { "Content-Type": "application/json" };
      if (this.token) h["Authorization"] = "Bearer " + this.token;
      return h;
    },

    _req: async function (method, url, body) {
      var opts = { method: method, headers: this._headers() };
      if (body !== undefined) opts.body = JSON.stringify(body);
      var r = await fetch(url, opts);
      if (r.status === 401) {
        var err = new Error("需要访问令牌，请在顶部状态处输入本机访问口令");
        err.code = 401;
        throw err;
      }
      var ct = r.headers.get("content-type") || "";
      var data = ct.indexOf("json") >= 0 ? await r.json() : await r.text();
      if (!r.ok) {
        var msg = typeof data === "object" && data ? (data.detail || data.message || JSON.stringify(data)) : String(data);
        throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
      }
      return data;
    },

    _loadLocal: function () {
      try {
        var raw = localStorage.getItem(LS_KEY);
        if (!raw) return defaultLocalState();
        var s = JSON.parse(raw);
        return Object.assign(defaultLocalState(), s);
      } catch (e) { return defaultLocalState(); }
    },
    _saveLocal: function () {
      localStorage.setItem(LS_KEY, JSON.stringify(this.state));
    },
    _nextId: function () {
      return allocId(this.state);
    },
    _mutateLocal: function (mutatorFn) {
      var prevState = this.state;
      var fresh = this._loadLocal();
      this.state = fresh;
      try {
        var result = mutatorFn(fresh);
        fresh._rev = (Number(fresh._rev) || 0) + 1;
        if (this.mode !== "live" && typeof window !== "undefined" && window.NavSyncCore && !this._syncApplying) {
          try {
            var _norm = window.NavSyncCore.normalizeStateForSync(fresh, prevState, Date.now());
            if (_norm && _norm.state) { fresh = _norm.state; this.state = fresh; }
          } catch (eNorm) {}
        }
        this._saveLocal();
        if (this.mode !== "live" && !this._syncApplying && this._getSyncCfg && this._getSyncCfg()) this._scheduleSyncPush();
        return result;
      } catch (e) {
        try { this.state = this._loadLocal(); } catch (err) { this.state = prevState; }
        throw e;
      }
    },
    _getSyncCfg: function () {
      try { return JSON.parse(localStorage.getItem(SYNC_CFG_KEY) || "null"); } catch (e) { return null; }
    },
    _setSyncCfg: function (cfg) {
      try { if (cfg) localStorage.setItem(SYNC_CFG_KEY, JSON.stringify(cfg)); else localStorage.removeItem(SYNC_CFG_KEY); } catch (e) {}
    },
    _scheduleSyncPush: function () {
      var self = this;
      if (this._syncPushTimer) clearTimeout(this._syncPushTimer);
      this._syncPushTimer = setTimeout(function () { self.syncNow({ silent: true }).catch(function () {}); }, 1200);
    },
    syncStatus: function () {
      var c = this._getSyncCfg();
      return {
        enabled: !!(c && c.enabled && c.endpoint && c.passphrase),
        endpoint: (c && c.endpoint) || "",
        vaultId: (c && c.vaultId) || "",
        lastSyncAt: (c && c.lastSyncAt) || "",
        lastError: (c && c.lastError) || "",
        rev: (c && c.rev) || 0,
      };
    },
    syncConfigure: async function (endpoint, passphrase, opts) {
      opts = opts || {};
      if (this.mode === "live") return { ok: false, message: "自动多端同步用于静态公开站；本机实时版的账本保存在本地数据库。" };
      endpoint = String(endpoint || "").trim().replace(/\/+$/, "");
      passphrase = String(passphrase || "").trim();
      if (!/^https?:\/\//.test(endpoint)) return { ok: false, message: "请填写同步服务地址（https:// 开头，例如 https://navpulse-sync.xxx.workers.dev）" };
      if (passphrase.length < 6) return { ok: false, message: "同步口令至少 6 位（建议字母+数字，用于端到端加密，忘记无法找回）" };
      var SC = (typeof window !== "undefined") ? window.NavSyncCore : null;
      if (!SC) return { ok: false, message: "同步加密模块尚未加载，请刷新页面重试" };
      var vaultId = await SC.deriveVaultId(passphrase);
      var old = this._getSyncCfg();
      // 预检：云端是否已有该口令对应的密文库；若空库且本机也暂无账本数据，多半是口令输错，避免静默建空库
      try {
        var pre = await fetch(endpoint + "/v/" + encodeURIComponent(vaultId), { cache: "no-store" });
        if (pre.status === 404) {
          var loc0 = this._loadLocal();
          var hasData = (loc0.transactions || []).length > 0 || (loc0.watchlist || []).length > 0 || Object.keys(loc0.custom_navs || {}).length > 0 || (loc0.balances || []).length > 0 || (loc0.rules || []).length > 0;
          if (!hasData) {
            return { ok: false, code: "EMPTY_VAULT", message: "未找到该同步口令对应的云端账本：请检查口令是否输错（如果是首次开启同步，请先录入或导入账本后再开启）" };
          }
        } else if (pre.status !== 200) {
          return { ok: false, message: "同步服务连接失败 HTTP " + pre.status + "，请检查地址是否正确" };
        }
      } catch (ePre) {
        return { ok: false, message: "无法连接同步服务，请检查地址与网络：" + ((ePre && ePre.message) || ePre) };
      }
      this._setSyncCfg({ enabled: true, endpoint: endpoint, passphrase: passphrase, vaultId: vaultId, rev: 0, lastSyncAt: "", lastError: "" });
      var r = await this.syncNow({ silent: true, forceInit: true });
      if (!r || r.ok === false) {
        if (old) this._setSyncCfg(old); else this._setSyncCfg(null);
        return { ok: false, message: (r && r.message) || "连接同步服务失败，请检查地址与网络" };
      }
      return { ok: true, message: r.message || "多端自动同步已开启", status: this.syncStatus() };
    },
    syncDisable: function () {
      if (this._syncPushTimer) { clearTimeout(this._syncPushTimer); this._syncPushTimer = null; }
      this._setSyncCfg(null);
      return { ok: true, message: "已关闭自动同步（云端密文保留，本地账本不受影响）" };
    },
    syncNow: async function (opts) {
      opts = opts || {};
      if (this.mode === "live") return { ok: false, message: "live mode" };
      var cfg = this._getSyncCfg();
      if (!cfg || !cfg.enabled || !cfg.endpoint || !cfg.passphrase) return { ok: false, message: "尚未开启多端同步" };
      var SC = (typeof window !== "undefined") ? window.NavSyncCore : null;
      if (!SC) return { ok: false, message: "同步加密模块未加载" };
      if (this._syncing) return { ok: false, message: "同步进行中", busy: true };
      this._syncing = true;
      try {
        var localNow = this._loadLocal();
        var normL = SC.normalizeStateForSync(localNow, localNow, Date.now());
        var merged = normL.state;
        var loop = 0;
        while (loop < 3) {
          loop++;
          var remoteRev = 0, remoteDoc = null;
          var gr = await fetch(cfg.endpoint + "/v/" + encodeURIComponent(cfg.vaultId), { cache: "no-store" });
          if (gr.status === 200) {
            var gj = await gr.json();
            remoteRev = Number(gj.rev || 0);
            remoteDoc = gj.doc || null;
          } else if (gr.status !== 404) {
            throw new Error("同步服务读取失败 HTTP " + gr.status);
          }
          if (remoteDoc) {
            var remoteState = null;
            try { remoteState = await SC.decryptState(remoteDoc, cfg.passphrase); }
            catch (de) { throw new Error("同步口令与此前设备不一致（无法解密云端账本），请核对口令"); }
            var mg = SC.mergeStates(merged, remoteState);
            merged = mg.merged;
            this._applyMergedLocal(merged, !!mg.changedFromRemote);
            if (!mg.changedFromLocal && !mg.changedFromRemote) {
              cfg.rev = remoteRev;
              cfg.lastSyncAt = new Date().toISOString();
              cfg.lastError = "";
              this._setSyncCfg(cfg);
              this._emitSyncStatus(true, "已是最新");
              return { ok: true, message: "已是最新", changed: false };
            }
          } else {
            this._applyMergedLocal(merged, false);
          }
          var enc = await SC.encryptState(merged, cfg.passphrase);
          var pr = await fetch(cfg.endpoint + "/v/" + encodeURIComponent(cfg.vaultId), {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ base_rev: remoteRev, doc: enc }),
          });
          if (pr.status === 409) continue;
          if (!pr.ok) throw new Error("同步服务写入失败 HTTP " + pr.status);
          var pj = await pr.json();
          cfg.rev = Number(pj.rev || remoteRev + 1);
          cfg.lastSyncAt = new Date().toISOString();
          cfg.lastError = "";
          this._setSyncCfg(cfg);
          this._emitSyncStatus(true, "已同步");
          return { ok: true, message: "同步完成", changed: true };
        }
        throw new Error("多设备同时写入冲突，请稍后重试");
      } catch (e) {
        cfg.lastError = String((e && e.message) || e);
        this._setSyncCfg(cfg);
        this._emitSyncStatus(false, cfg.lastError);
        if (!opts.silent) return { ok: false, message: cfg.lastError };
        return { ok: false, message: cfg.lastError, silent: true };
      } finally {
        this._syncing = false;
      }
    },
    _applyMergedLocal: function (merged, changedFromRemote) {
      try {
        var doc = JSON.parse(JSON.stringify(merged));
        this._syncApplying = true;
        this.state = doc;
        localStorage.setItem(LS_KEY, JSON.stringify(doc));
        if (changedFromRemote && typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("navpulse-sync-applied", { detail: { changed: true } }));
        }
      } finally { this._syncApplying = false; }
    },
    _emitSyncStatus: function (ok, msg) {
      if (typeof window !== "undefined") {
        try {
          window.dispatchEvent(new CustomEvent("navpulse-sync-status", { detail: { ok: !!ok, message: msg || "", at: new Date().toISOString(), status: this.syncStatus() } }));
        } catch (e) {}
      }
    },
    _runLocal: function (fn) {
      var self = this;
      return Promise.resolve().then(function () { return self._mutateLocal(fn); });
    },

    // 供界面给任何资产/持仓取唯一引用：live 返回数字库主键，static 返回 provider_key
    refOf: function (obj) {
      if (!obj) return null;
      function toNumId(v) {
        if (v === null || v === undefined || v === "" || typeof v === "boolean") return null;
        if (typeof v === "number") return isFinite(v) ? v : null;
        if (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) { var n = Number(v); return isFinite(n) ? n : null; }
        return null;
      }
      if (this.mode === "live") {
        var cands = obj.side !== undefined
          ? [obj.db_id, obj.instrument_id, obj.id]
          : [obj.db_id, obj.id, obj.instrument_id, obj.ref];
        for (var i = 0; i < cands.length; i++) { var n = toNumId(cands[i]); if (n !== null) return n; }
        return obj.provider_key || obj.instrument_key || obj.ref || obj.instrument_id || obj.id || obj.uid || null;
      }
      return obj.provider_key || obj.instrument_key || obj.uid || obj.id || obj.ref || obj.instrument_id || null;
    },

    // 快照/本地内存状态快照（用于无损撤销）
    captureLocalSlice: function () {
      return JSON.parse(JSON.stringify(this.state));
    },
    restoreLocalSlice: function (snapshotState) {
      this.state = JSON.parse(JSON.stringify(snapshotState));
      this._saveLocal();
    },

    _localInstrumentsFull: function () {
      var st = this.state, snapInsts = (this.snapshot && this.snapshot.instruments) || [];
      var map = {};
      snapInsts.forEach(function (it) {
        var pm = {}, inc = {};
        (it.series || []).forEach(function (s) {
          if (s.unit_nav !== undefined) pm[s.date] = s.unit_nav;
          if (s.wanshou !== undefined) inc[s.date] = { wanshou: s.wanshou, yield7d_pct: s.yield7d_pct };
        });
        var c = Object.assign({}, it, { price_map: pm, income_map: inc, id: it.provider_key, watchlisted: st.watchlist.indexOf(it.provider_key) >= 0 });
        map[it.provider_key] = c;
      });
      (st.instruments_extra || []).forEach(function (it) {
        if (!it.provider_key) return;
        if (map[it.provider_key]) {
          // 已在公开快照里的产品：保留快照字段与行情优先级，快照缺失的历史日期可由本地副本补充
          var base = map[it.provider_key];
          base.price_map = Object.assign({}, it.price_map || {}, base.price_map);
          base.income_map = Object.assign({}, it.income_map || {}, base.income_map);
          if (!base.channel_org && it.channel_org) base.channel_org = it.channel_org;
          return;
        }
        map[it.provider_key] = Object.assign({}, it, {
          id: it.provider_key,
          price_map: Object.assign({}, it.price_map || {}),
          income_map: Object.assign({}, it.income_map || {}),
          watchlisted: st.watchlist.indexOf(it.provider_key) >= 0,
        });
      });
      // 合并用户在 localStorage 手动补录的净值
      Object.keys(st.custom_navs || {}).forEach(function (k) {
        if (map[k]) Object.assign(map[k].price_map, st.custom_navs[k]);
      });
      Object.keys(st.custom_incomes || {}).forEach(function (k) {
        if (map[k]) Object.assign(map[k].income_map, st.custom_incomes[k]);
      });
      var list = Object.keys(map).map(function (k) { return map[k]; });
      list.forEach(function (x) {
        x.ref = x.provider_key;
        var mo = (st.meta_overrides || {})[x.provider_key] || {};
        x.meta = Object.assign({}, x.meta || {}, mo);
        if (mo.unit_kind === "income" || mo.unit_kind === "nav") x.unit_kind = mo.unit_kind;
      });
      return list;
    },

    _buildLocalOverview: function (start, anchor) {
      var st = this.state, snap = this.snapshot || {};
      var anchorD = anchor || todayIso(), startD = start || addDaysIso(anchorD, -29);
      var insts = this._localInstrumentsFull();
      var accs = st.accounts.length ? st.accounts : [{ id: 1, name: "本机默认账本", channel_org: "本机浏览器" }];
      var txNormalized = st.transactions.map(function (t) {
        return Object.assign({}, t, { instrument_id: String(t.instrument_id) });
      });
      var pureInput = {
        anchor_date: anchorD, start_date: startD, now: Domain.nowLocalIso(),
        accounts: accs, instruments: insts, transactions: txNormalized,
        balances: (st.balances || []).map(function (b) { return Object.assign({}, b, { instrument_id: String(b.instrument_id) }); }),
        quotas: (st.quotas || []).map(function (q) { return Object.assign({}, q, { instrument_id: String(q.instrument_id) }); }),
        rules: st.rules || [],
      };
      var pres = Domain.computePortfolio(pureInput);
      var metricsMap = {};
      insts.forEach(function (i) {
        var m = Domain.computeInstrumentMetrics(i, anchorD);
        m.recent_estimates = i.recent_estimates || [];
        metricsMap[i.provider_key] = m;
      });
      var imap = {};
      insts.forEach(function (i) { imap[i.provider_key] = i; });
      pres.positions.forEach(function (p) {
        p.ref = p.instrument_id; // static 模式下 position.ref = provider_key
        p.db_id = p.instrument_id;
        p.provider_key = p.instrument_id;
        p.metrics = metricsMap[p.instrument_id] || {};
      });
      var watchlistMetrics = insts.filter(function (i) { return st.watchlist.indexOf(i.provider_key) >= 0; }).map(function (i) {
        var w = {};
        Object.keys(i).forEach(function (k) { if (k !== "price_map" && k !== "income_map") w[k] = i[k]; });
        w.metrics = metricsMap[i.provider_key];
        return w;
      });
      pres.watchlist_metrics = watchlistMetrics;
      var nameMap = {};
      insts.forEach(function (i) { nameMap[i.provider_key] = i.name; });
      pres.quotas_enriched = (st.quotas || []).slice().reverse().map(function (q) {
        return enrichQuota(q, nameMap[String(q.instrument_id)] || "未关联产品");
      });
      pres.transactions = txNormalized.slice().reverse().map(function (t) {
        var acc = accs.find(function (a) { return a.id === Number(t.account_id); });
        return Object.assign({}, t, {
          instrument_name: nameMap[String(t.instrument_id)] || String(t.instrument_id),
          account_name: acc ? acc.name : "未指定账户",
        });
      });
      pres.accounts = accs;
      pres.unread_alerts = (st.alert_events || []).filter(function (e) { return !e.ack; }).length;
      pres.provider_summary = (snap.provider_health || []).map(function (p) {
        return { provider: p.provider, status: p.status, checked_at: p.checked_at, source_as_of: p.source_as_of, message: p.message };
      });
      pres.provider_health = snap.provider_health || [];
      pres.snapshot_generated_at = snap.generated_at || "";
      pres.pending_count = pres.transactions.filter(function (t) { return t.status === "pending"; }).length;
      return pres;
    },

    /* ==================== 统一业务接口 ==================== */

    getOverview: function (start, anchor) {
      if (this.mode === "live") return this._req("GET", "api/overview" + (start ? "?start=" + encodeURIComponent(start) : "") + (anchor ? (start ? "&" : "?") + "anchor=" + encodeURIComponent(anchor) : ""));
      return Promise.resolve(this._buildLocalOverview(start, anchor));
    },

    listAccounts: function () {
      if (this.mode === "live") return this._req("GET", "api/accounts");
      return Promise.resolve(this.state.accounts.slice());
    },
    addAccount: function (p) {
      if (this.mode === "live") return this._req("POST", "api/accounts", p);
      var self = this;
      return this._runLocal(function (s) {
        var ex = s.accounts.find(function (a) { return a.name === p.name; });
        if (ex) return ex;
        var a = Object.assign({ account_type: "mixed", note: "" }, p, { id: allocId(s) });
        s.accounts.push(a);
        return a;
      });
    },

    listInstruments: function () {
      if (this.mode === "live") return this._req("GET", "api/instruments");
      var anchor = todayIso();
      return Promise.resolve(this._localInstrumentsFull().map(function (i) {
        var o = {};
        Object.keys(i).forEach(function (k) { if (k !== "price_map" && k !== "income_map") o[k] = i[k]; });
        o.metrics = Domain.computeInstrumentMetrics(i, anchor);
        return o;
      }));
    },
    addInstrument: function (p) {
      p = p || {};
      if (this.mode === "live") return this._req("POST", "api/instruments", p);
      var self = this;
      return this._runLocal(function (s) {
        var assetType = p.asset_type || "fund";
        var unitKind = p.unit_kind || (assetType === "money_fund" ? "income" : (assetType === "fixed_deposit" || assetType === "demand_deposit" ? "balance" : "nav"));
        var name = p.name || p.share_code || p.fund_code || "未命名产品";
        var fc = p.fund_code || (assetType === "fund" && /^\d{6}$/.test(p.share_code || "") ? p.share_code : "");
        var key = p.provider_key || ("manual:" + (p.share_code || p.name || "item") + ":" + allocId(s));
        var watchlisted = p.watchlisted !== false;
        var obj = {
          id: key, ref: key, provider_key: key,
          asset_type: assetType, unit_kind: unitKind, name: name,
          share_code: p.share_code || "", fund_code: fc,
          channel_org: p.channel_org || "", manager_org: p.manager_org || "",
          confirm_t: p.confirm_t !== undefined && p.confirm_t !== null ? Number(p.confirm_t) : 1,
          risk_level: p.risk_level || "", provider: p.provider || "manual",
          currency: p.currency || "CNY", watchlisted: watchlisted,
          term_text: p.term_text || "",
          meta: Object.assign({}, p.meta || {}),
          price_map: Object.assign({}, p.price_map || {}), income_map: Object.assign({}, p.income_map || {}),
          series: [], metrics: {},
        };
        s.instruments_extra.push(obj);
        if (watchlisted && s.watchlist.indexOf(key) < 0) s.watchlist.push(key);
        return obj;
      });
    },
    updateInstrument: function (ref, patch) {
      if (this.mode === "live") return this._req("PATCH", "api/instruments/" + encodeURIComponent(ref), patch);
      return this._runLocal(function (s) {
        var key = String(ref);
        var wi = s.watchlist.indexOf(key);
        if (patch.watchlisted === true && wi < 0) s.watchlist.push(key);
        if (patch.watchlisted === false && wi >= 0) s.watchlist.splice(wi, 1);
        var extra = s.instruments_extra.find(function (i) { return i.provider_key === key; });
        s.meta_overrides = s.meta_overrides || {};
        if (patch.monitor_quota !== undefined || patch.quota_threshold !== undefined || patch.maturity_date !== undefined) {
          s.meta_overrides[key] = s.meta_overrides[key] || {};
          if (patch.monitor_quota !== undefined) s.meta_overrides[key].monitor_quota = patch.monitor_quota;
          if (patch.quota_threshold !== undefined) s.meta_overrides[key].quota_threshold = patch.quota_threshold;
          if (patch.maturity_date !== undefined) s.meta_overrides[key].maturity_date = patch.maturity_date;
        }
        if (extra) {
          ["name", "channel_org", "confirm_t", "risk_level", "term_text"].forEach(function (f) { if (patch[f] !== undefined) extra[f] = patch[f]; });
        }
        return { ok: true };
      });
    },
    deleteInstrument: function (ref, force) {
      if (this.mode === "live") return this._req("DELETE", "api/instruments/" + encodeURIComponent(ref) + "?force=" + (force ? "true" : "false"));
      return this._runLocal(function (s) {
        var key = String(ref);
        s.transactions = s.transactions.filter(function (t) { return String(t.instrument_id) !== key; });
        s.balances = (s.balances || []).filter(function (b) { return String(b.instrument_id) !== key; });
        s.quotas = s.quotas.filter(function (q) { return String(q.instrument_id) !== key; });
        s.watchlist = s.watchlist.filter(function (k) { return k !== key; });
        s.instruments_extra = s.instruments_extra.filter(function (i) { return i.provider_key !== key; });
        return { ok: true };
      });
    },

    getSeries: function (ref, days) {
      if (this.mode === "live") return this._req("GET", "api/instruments/" + encodeURIComponent(ref) + "/series?days=" + (days || 120));
      var self = this;
      var inst = this._localInstrumentsFull().find(function (i) { return i.provider_key === ref; });
      if (!inst) return Promise.reject(new Error("该产品不在当前公开快照中；如在你本机有账本，请使用本地实时模式查看。"));
      var m = Domain.computeInstrumentMetrics(inst, todayIso());
      if (inst.unit_kind === "income") {
        var inc = inst.income_map || {};
        var s1 = Object.keys(inc).sort().map(function (k) { return { date: k, wanshou: inc[k].wanshou, yield7d_pct: inc[k].yield7d_pct }; });
        return Promise.resolve({ instrument: inst, series_kind: "income", series: s1, metrics: m });
      }
      var pm = inst.price_map || {};
      var s2 = Object.keys(pm).sort().map(function (k) { return { date: k, unit_nav: pm[k], acc_nav: pm[k] }; });
      return Promise.resolve({ instrument: inst, series_kind: "nav", series: s2, metrics: m });
    },
    getTop10: function (ref) {
      if (this.mode === "live") return this._req("GET", "api/instruments/" + encodeURIComponent(ref) + "/top10");
      var inst = (this.snapshot.instruments || []).find(function (i) { return i.provider_key === ref || i.id === ref; });
      if (inst && inst.top10_holdings && inst.top10_holdings.length) {
        return Promise.resolve({
          source: "snapshot_top10", quarter_label: inst.top10_quarter || "季报持仓", as_of: (inst.own_top10_estimate || {}).as_of,
          priced_coverage_pct: (inst.own_top10_estimate || {}).priced_coverage_pct,
          conservative_change_pct: (inst.own_top10_estimate || {}).conservative_change_pct,
          est_nav: (inst.own_top10_estimate || {}).est_nav,
          holdings: inst.top10_holdings, from_snapshot: true,
        });
      }
      return Promise.reject(new Error("静态模式仅展示快照已保存的重仓数据；实时穿透估值请使用本机实时模式。"));
    },

    // 纯同步、不读写 localStorage 的内部落账函数；只能在 _mutateLocal 内调用（此时 this.state === s）
    _addTxInner: function (s, p) {
      p = p || {};
      var side = p.side;
      if (["BUY", "SELL", "DIVIDEND"].indexOf(side) < 0) throw new Error("不支持的交易方向：" + side);
      var orderDate = normDateIso(p.order_date);
      if (!orderDate) throw new Error("申请日期格式无效");
      var fee = p.fee !== undefined && p.fee !== null && p.fee !== "" ? Number(p.fee) : 0;
      if (!isFinite(fee) || fee < 0) throw new Error("手续费必须是非负数字");

      var inst = this._localInstrumentsFull().find(function (i) { return String(i.provider_key) === String(p.instrument_id); });
      if (!inst) throw new Error("找不到该资产，请先添加产品");

      var acc = null;
      if (p.account_id !== undefined && p.account_id !== null && p.account_id !== "") {
        acc = s.accounts.find(function (a) { return Number(a.id) === Number(p.account_id); }) || null;
      }
      var chName = String(p.channel_org || "默认平台").trim() || "默认平台";
      if (!acc && p.channel_org) {
        acc = s.accounts.find(function (a) { return a.channel_org === p.channel_org; }) || null;
      }
      if (!acc) {
        acc = s.accounts.find(function (a) { return a.channel_org === chName; }) || null;
      }
      if (!acc) {
        acc = { id: allocId(s), name: chName, channel_org: chName, account_type: "mixed" };
        s.accounts.push(acc);
      }

      if (Domain.isBalanceBased(inst)) {
        var amtRaw = p.amount !== undefined && p.amount !== null && p.amount !== "" ? p.amount : p.net_amount;
        var amt = Number(amtRaw);
        if (!isFinite(amt) || amt <= 0) throw new Error("金额必须大于 0");
        var cdB = normDateIso(p.confirm_date) || orderDate;
        var candB = {
          account_id: acc.id, instrument_id: inst.provider_key, side: side, status: "confirmed",
          order_date: orderDate, confirm_date: cdB, expected_confirm_date: cdB,
          amount: amt, shares: null, nav: null, fee: fee, net_amount: amt,
          note: p.note || "", external_ref: p.external_ref || "", is_transfer: !!p.is_transfer,
        };
        var groupTxsB = s.transactions.filter(function (t) { return String(t.instrument_id) === inst.provider_key && Number(t.account_id || 0) === Number(acc.id); });
        var snapsB = (s.balances || []).filter(function (b) { return String(b.instrument_id) === inst.provider_key && Number(b.account_id || 0) === Number(acc.id); });
        var endB = Math.max(Domain.dparse(todayIso()), Domain.dparse(cdB));
        groupTxsB.forEach(function (t) { if (t.confirm_date && Domain.dparse(t.confirm_date) > endB) endB = Domain.dparse(t.confirm_date); });
        snapsB.forEach(function (b) { if (b.snapshot_date && Domain.dparse(b.snapshot_date) > endB) endB = Domain.dparse(b.snapshot_date); });
        var rb = Domain.replayBalanceTimeline(groupTxsB.concat([candB]), snapsB, Domain.dparse(cdB), endB);
        var cdDayB = Domain.dparse(cdB);
        var over = rb.records.some(function (r) { return r.date >= cdDayB && r.mv < -0.01; });
        if (over) throw new Error("取出金额超过当日可用余额（余额型资产取出后余额不能为负）");
        candB.id = allocId(s);
        s.transactions.push(candB);
        return { transaction: candB, mode: "balance_snapshot", deduplicated: false };
      }

      var hasNav = p.nav !== undefined && p.nav !== null && p.nav !== "" && Number(p.nav) > 0 && isFinite(Number(p.nav));
      var hasSh = p.shares !== undefined && p.shares !== null && p.shares !== "" && Number(p.shares) > 0;
      var hasAmt = p.amount !== undefined && p.amount !== null && p.amount !== "" && Number(p.amount) > 0;
      var isConfirmed = side === "DIVIDEND" || (hasNav && (hasSh || hasAmt));
      var status, cd = null, exp = null, sh = null, nav = null, net = 0;

      if (isConfirmed) {
        var rf = Domain.resolveConfirmedFields(side, p.amount, p.shares, p.nav, fee);
        sh = rf.shares; net = rf.net_amount; nav = rf.nav; status = "confirmed";
        cd = normDateIso(p.confirm_date) || orderDate;
        exp = cd;
      } else {
        status = "pending";
        sh = p.shares !== undefined && p.shares !== null && p.shares !== "" ? Number(p.shares) : null;
        net = p.amount !== undefined && p.amount !== null && p.amount !== "" ? Number(p.amount) : 0;
        if (side === "BUY") {
          if (!isFinite(net) || net <= 0) throw new Error("请填写申购金额，或勾选已确认并填写净值与份额");
        } else {
          if ((sh === null || !isFinite(sh) || sh <= 0) && (!isFinite(net) || net <= 0)) throw new Error("请填写赎回份额或有效金额");
        }
        exp = Domain.addTradingDays(orderDate, Number(inst.confirm_t || 1) + (p.after_cutoff ? 1 : 0));
      }
      var tx = {
        account_id: acc.id, instrument_id: inst.provider_key, side: side, status: status,
        order_date: orderDate, confirm_date: cd, expected_confirm_date: exp,
        amount: p.amount !== undefined && p.amount !== null && p.amount !== "" ? Number(p.amount) : null,
        shares: sh, nav: nav, fee: fee, net_amount: net,
        note: p.note || "", external_ref: p.external_ref || "", is_transfer: !!p.is_transfer,
      };
      if (side === "SELL" && sh !== null && sh > 0) {
        var checkTx = Object.assign({}, tx, { status: "confirmed", confirm_date: cd || exp });
        var existingConf = s.transactions.filter(function (t) { return String(t.instrument_id) === inst.provider_key && Number(t.account_id || 0) === Number(acc.id); });
        var chk = Domain.checkNoOversell(existingConf, checkTx);
        if (!chk.ok) throw new Error(chk.message);
      }
      tx.id = allocId(s);
      s.transactions.push(tx);
      return { transaction: tx, mode: "share_tx" };
    },

    addTx: function (p) {
      if (this.mode === "live") return this._req("POST", "api/transactions", p);
      var self = this;
      return this._runLocal(function (s) { return self._addTxInner(s, p); });
    },

    confirmTx: function (id, p) {
      if (this.mode === "live") return this._req("POST", "api/transactions/" + id + "/confirm", p);
      p = p || {};
      var self = this;
      return this._runLocal(function (s) {
        var tx = s.transactions.find(function (t) { return Number(t.id) === Number(id); });
        if (!tx) throw new Error("流水不存在");
        if (tx.status === "cancelled") throw new Error("已取消的流水不能确认");
        var inst = self._localInstrumentsFull().find(function (i) { return String(i.provider_key) === String(tx.instrument_id); });
        var fee = p.fee !== undefined && p.fee !== null && p.fee !== "" ? Number(p.fee) : Number(tx.fee || 0);
        var cd = normDateIso(p.confirm_date) || tx.expected_confirm_date || tx.order_date;

        if (inst && Domain.isBalanceBased(inst)) {
          var amt = p.amount !== undefined && p.amount !== null && p.amount !== "" ? Number(p.amount) : Number(tx.amount !== null && tx.amount !== undefined ? tx.amount : tx.net_amount);
          if (!isFinite(amt) || amt <= 0) throw new Error("金额必须大于 0");
          var candB = Object.assign({}, tx, { status: "confirmed", confirm_date: cd, amount: amt, net_amount: amt });
          var groupTxsB = s.transactions.filter(function (t) { return Number(t.id) !== Number(tx.id) && String(t.instrument_id) === String(tx.instrument_id) && Number(t.account_id || 0) === Number(tx.account_id || 0); });
          var snapsB = (s.balances || []).filter(function (b) { return String(b.instrument_id) === String(tx.instrument_id) && Number(b.account_id || 0) === Number(tx.account_id || 0); });
          var rb = Domain.replayBalanceTimeline(groupTxsB.concat([candB]), snapsB, Domain.dparse(cd), Math.max(Domain.dparse(todayIso()), Domain.dparse(cd)));
          if (rb.records.some(function (r) { return r.date >= Domain.dparse(cd) && r.mv < -0.01; })) throw new Error("取出金额超过当日可用余额");
          Object.assign(tx, { status: "confirmed", confirm_date: cd, expected_confirm_date: cd, amount: amt, net_amount: amt, shares: null, nav: null, fee: fee });
          return tx;
        }

        var amountIn = p.amount !== undefined && p.amount !== null && p.amount !== "" ? p.amount : tx.amount;
        var sharesIn = p.shares !== undefined && p.shares !== null && p.shares !== "" ? p.shares : tx.shares;
        var navIn = p.nav !== undefined && p.nav !== null && p.nav !== "" ? p.nav : tx.nav;
        var rf = Domain.resolveConfirmedFields(tx.side, amountIn, sharesIn, navIn, fee);
        var updated = {
          status: "confirmed", confirm_date: cd, expected_confirm_date: cd,
          amount: p.amount !== undefined && p.amount !== null && p.amount !== "" ? Number(p.amount) : tx.amount,
          shares: rf.shares, nav: rf.nav, fee: fee, net_amount: rf.net_amount,
        };
        if (tx.side === "SELL") {
          var candS = Object.assign({}, tx, updated);
          var chk = Domain.checkNoOversell(s.transactions.filter(function (t) { return Number(t.id) !== Number(tx.id); }), candS);
          if (!chk.ok) throw new Error(chk.message);
        }
        Object.assign(tx, updated);
        return tx;
      });
    },
    cancelTx: function (id) {
      if (this.mode === "live") return this._req("POST", "api/transactions/" + id + "/cancel");
      return this._runLocal(function (s) {
        var tx = s.transactions.find(function (t) { return Number(t.id) === Number(id); });
        if (tx) tx.status = "cancelled";
        return tx;
      });
    },
    deleteTx: function (id) {
      if (this.mode === "live") return this._req("DELETE", "api/transactions/" + id);
      return this._runLocal(function (s) {
        s.transactions = s.transactions.filter(function (t) { return Number(t.id) !== Number(id); });
        return { ok: true };
      });
    },
    restoreDeletedTx: function (txSnapshot) {
      if (this.mode === "live") return this._req("POST", "api/transactions/restore", txSnapshot);
      return this._runLocal(function (s) {
        var copy = JSON.parse(JSON.stringify(txSnapshot || {}));
        if (copy.external_ref) {
          var ex = s.transactions.find(function (t) { return t.external_ref && t.external_ref === copy.external_ref; });
          if (ex) return { ok: true, deduplicated: true, transaction: ex };
        }
        copy.id = allocId(s);
        s.transactions.push(copy);
        return { ok: true, transaction: copy };
      });
    },

    addBalance: function (p) {
      if (this.mode === "live") return this._req("POST", "api/balances", p);
      return this._runLocal(function (s) {
        var key = String(p.instrument_id);
        var bal = Number(p.balance);
        if (!isFinite(bal) || bal < 0) throw new Error("余额快照金额无效");
        var sd = normDateIso(p.snapshot_date);
        if (!sd) throw new Error("快照日期无效");
        var accId = p.account_id !== undefined && p.account_id !== null && p.account_id !== "" ? Number(p.account_id) : null;
        var ex = s.balances.find(function (b) { return String(b.instrument_id) === key && b.snapshot_date === sd && Number(b.account_id || 0) === Number(accId || 0); });
        if (ex) { ex.balance = bal; ex.flow_amount = p.flow_amount || 0; ex.account_id = accId; }
        else s.balances.push({ id: allocId(s), instrument_id: key, account_id: accId, snapshot_date: sd, balance: bal, flow_amount: p.flow_amount || 0 });
        return { ok: true };
      });
    },

    listQuotas: function (dbId) {
      if (this.mode === "live") return this._req("GET", "api/quotas" + (dbId ? "?instrument_id=" + dbId : ""));
      var self = this;
      var im = this._localInstrumentsFull();
      var out = this.state.quotas.map(function (q) {
        var inst = im.find(function (i) { return i.provider_key === String(q.instrument_id); });
        return enrichQuota(q, inst ? inst.name : String(q.instrument_id));
      });
      if (dbId) out = out.filter(function (q) { return q.instrument_id === dbId; });
      return Promise.resolve(out);
    },
    deleteQuota: function (id) {
      if (this.mode === "live") return this._req("DELETE", "api/quotas/" + id);
      return this._runLocal(function (s) {
        s.quotas = s.quotas.filter(function (q) { return Number(q.id) !== Number(id); });
        return { ok: true };
      });
    },
    addQuota: function (p) {
      if (this.mode === "live") return this._req("POST", "api/quotas", p);
      return this._runLocal(function (s) {
        var q = Object.assign({
          captured_at: Domain.nowLocalIso(), source: "manual", ttl_minutes: 240,
          quota_amount: null, raw_text: "", note: "",
        }, p, { id: allocId(s) });
        q.instrument_id = String(q.instrument_id);
        s.quotas.push(q);
        return enrichQuota(q);
      });
    },

    parseText: function (text, channel) {
      if (this.mode === "live") return this._req("POST", "api/import/parse-text", { text: text, channel: channel || "" });
      return Promise.resolve(Domain.parsePasteText(text, channel || ""));
    },

    listRules: function () {
      if (this.mode === "live") return this._req("GET", "api/rules");
      var self = this, im = this._localInstrumentsFull();
      return Promise.resolve(this.state.rules.map(function (r) {
        var inst = im.find(function (i) { return i.provider_key === r.instrument_id; });
        return Object.assign({}, r, { instrument_name: r.instrument_id ? (inst ? inst.name : r.instrument_id) : "全部适用产品" });
      }));
    },
    addRule: function (p) {
      if (this.mode === "live") return this._req("POST", "api/rules", p);
      return this._runLocal(function (s) {
        var r = Object.assign({ enabled: true, cooldown_minutes: 360 }, p, { id: allocId(s) });
        if (r.metric === "quota_status_ok") { r.operator = "eq"; r.threshold = 1; }
        s.rules.push(r);
        return r;
      });
    },
    updateRule: function (id, patch) {
      if (this.mode === "live") return this._req("PATCH", "api/rules/" + id, patch);
      return this._runLocal(function (s) {
        var r = s.rules.find(function (x) { return Number(x.id) === Number(id); });
        if (r) {
          Object.assign(r, patch);
          if (r.metric === "quota_status_ok") { r.operator = "eq"; r.threshold = 1; }
        }
        return { ok: true };
      });
    },
    deleteRule: function (id) {
      if (this.mode === "live") return this._req("DELETE", "api/rules/" + id);
      return this._runLocal(function (s) {
        s.rules = s.rules.filter(function (x) { return Number(x.id) !== Number(id); });
        return { ok: true };
      });
    },
    evaluateRules: function () {
      if (this.mode === "live") return this._req("POST", "api/rules/evaluate");
      var self = this;
      return this._runLocal(function (s) {
        var pres = self._buildLocalOverview();
        var inp = { instruments: self._localInstrumentsFull(), quotas: s.quotas, rules: s.rules, transactions: s.transactions, now: Domain.nowLocalIso() };
        var hits = Domain.evaluateRules(inp, pres, Domain.nowLocalIso());
        var now = Date.now(), created = 0, suppressed = 0;
        hits.forEach(function (h) {
          var r = s.rules.find(function (x) { return Number(x.id) === Number(h.rule_id); });
          if (!r) return;
          var cdMin = Number(r.cooldown_minutes || 360);
          var last = s.alert_events.find(function (e) { return e.rule_id === r.id && e.dedup_key === ("r" + r.id + ":" + h.dedup_suffix); });
          if (last && (now - Date.parse(last.triggered_at)) < cdMin * 60000) { suppressed++; return; }
          var ev = {
            id: allocId(s), rule_id: r.id, title: h.title, message: h.message, severity: h.severity, category: h.category,
            dedup_key: "r" + r.id + ":" + h.dedup_suffix, triggered_at: new Date().toISOString(), delivered: false, ack: false,
          };
          s.alert_events.unshift(ev);
          created++;
        });
        return { created: created, suppressed_by_cooldown: suppressed, delivered: 0 };
      });
    },

    listAlerts: function () {
      if (this.mode === "live") return this._req("GET", "api/alerts?limit=100");
      return Promise.resolve(this.state.alert_events.slice(0, 100).map(function (e) {
        return Object.assign({}, e, { triggered_at: String(e.triggered_at).replace("T", " ").slice(0, 19) });
      }));
    },
    ackAlert: function (id) {
      if (this.mode === "live") return this._req("POST", "api/alerts/" + id + "/ack");
      return this._runLocal(function (s) {
        var e = s.alert_events.find(function (x) { return Number(x.id) === Number(id); });
        if (e) e.ack = true;
        return { ok: true };
      });
    },
    ackAllAlerts: function () {
      if (this.mode === "live") return this._req("POST", "api/alerts/ack-all");
      return this._runLocal(function (s) {
        s.alert_events.forEach(function (e) { e.ack = true; });
        return { ok: true };
      });
    },

    getSignals: function () {
      if (this.mode === "live") return this._req("GET", "api/signals");
      var today = todayIso(), cards = [], groupVals = {};
      this._localInstrumentsFull().forEach(function (inst) {
        var m = Domain.computeInstrumentMetrics(inst, today);
        var chg = m.wanshou_avg7_chg_pct;
        if (chg !== undefined && Math.abs(chg) >= 8) {
          cards.push({ instrument_id: inst.provider_key, ref: inst.provider_key, name: inst.name, asset_type: inst.asset_type, as_of: m.as_of, tag: "万份收益动量变化", tone: chg > 0 ? "amber" : "slate", text: "近 7 日平均万份收益较前 7 日均值变动 " + chg.toFixed(2) + "%。反映短期动能变化，不代表未来持续。", metrics: m });
        }
        if (m.yield7d_official_minus_calc_bp !== undefined && Math.abs(m.yield7d_official_minus_calc_bp) >= 10) {
          cards.push({ instrument_id: inst.provider_key, ref: inst.provider_key, name: inst.name, asset_type: inst.asset_type, as_of: m.as_of, tag: "口径交叉核对", tone: "blue", text: "披露 7 日年化 " + m.yield7d_pct + "% 与近 7 日万份收益复利折算 " + m.calc_yield7d_compound_pct + "% 存在差异，可点开查看计算口径。", metrics: m });
        }
        if (m.zero_days_7d !== undefined && m.zero_days_7d >= 2) {
          cards.push({ instrument_id: inst.provider_key, ref: inst.provider_key, name: inst.name, asset_type: inst.asset_type, as_of: m.as_of, tag: "挂0观察", tone: "amber", text: "最近 7 个披露点出现 " + m.zero_days_7d + " 天万份收益≈0（截至 " + m.as_of + "）。", metrics: m });
        }
        if (m.drawdown_60d_pct !== undefined && m.drawdown_60d_pct <= (inst.asset_type === "bank_wealth" ? -1.5 : -8)) {
          cards.push({ instrument_id: inst.provider_key, ref: inst.provider_key, name: inst.name, asset_type: inst.asset_type, as_of: m.as_of, tag: "区间回撤观察", tone: "slate", text: "近 60 个披露点最大回撤为 " + m.drawdown_60d_pct.toFixed(2) + "%（按披露净值测算，非预测）。", metrics: m });
        }
        var yv = inst.unit_kind === "income" ? m.yield7d_pct : m["ann_7d_simple_pct"];
        if (yv !== null && yv !== undefined && m.stale_days !== null && m.stale_days <= 10) {
          (groupVals[inst.asset_type] = groupVals[inst.asset_type] || []).push(yv);
        }
      });
      var labels = { bank_wealth: "银行理财样本", fund: "场外基金样本", money_fund: "货币基金样本", etf: "场内ETF样本" };
      var thermos = Object.keys(groupVals).filter(function (k) { return groupVals[k].length >= 5; }).map(function (k) {
        var s = groupVals[k].slice().sort(function (a, b) { return a - b; });
        return { asset_type: k, label: labels[k] || k, sample_n: s.length, median_pct: Math.round(s[Math.floor(s.length / 2)] * 10000) / 10000, p25_pct: s[Math.floor(s.length * 0.25)], p75_pct: s[Math.min(s.length - 1, Math.floor(s.length * 0.75))], metric_basis: "公开样本区间分布统计，非产品推荐" };
      });
      return Promise.resolve({ generated_at: (this.snapshot || {}).generated_at || Domain.nowLocalIso(), signals: cards, thermometers: thermos, estimate_accuracy: [] });
    },

    searchUnified: async function (q) {
      if (this.mode === "live") return this._req("GET", "api/search/unified?q=" + encodeURIComponent(q) + "&limit=14");
      var kw = String(q || "").trim().toLowerCase();
      var rawKw = String(q || "").replace(/\s+/g, "").toUpperCase();
      function codeAliasHit(code, aliases) {
        var c = String(code || "").toUpperCase();
        if (!c || !rawKw) return false;
        if (c.indexOf(rawKw) >= 0) return true;
        if (rawKw.indexOf(c) >= 0 && rawKw.length - c.length <= 2) return true;
        return (aliases || []).some(function (a) {
          var sa = String(a || "").toUpperCase();
          return sa && (sa.indexOf(rawKw) >= 0 || (rawKw.indexOf(sa) >= 0 && rawKw.length - sa.length <= 2));
        });
      }
      var items = [], seen = {};
      (this.snapshot.instruments || []).forEach(function (it) {
        var aliases = it.search_aliases || (it.meta || {}).search_aliases || [];
        if (it.provider === "icbc" && it.share_code === "WFDY1D1A" && aliases.indexOf("WFDY1D1A01") < 0) aliases = aliases.concat(["WFDY1D1A01"]);
        if (!kw || it.name.toLowerCase().indexOf(kw) >= 0 || String(it.fund_code || "").toLowerCase().indexOf(kw) >= 0 || String(it.share_code || "").toLowerCase().indexOf(kw) >= 0 || String(it.manager_org || "").toLowerCase().indexOf(kw) >= 0 || codeAliasHit(it.share_code, aliases)) {
          var viaAlias = rawKw && String(it.share_code || "").toUpperCase().indexOf(rawKw) < 0;
          items.push({
            candidate_type: it.fund_code ? "fund" : (it.secid ? "market" : "bank_wealth"),
            provider: it.provider || "manual",
            title: it.name, subtitle: (it.share_code || it.fund_code || it.secid) + " · 已在公开净值快照池（" + (it.manager_org || it.channel_org || it.provider) + "）" + (viaAlias ? " · 已按 App 展示代码自动匹配份额代码" : ""),
            code_label: it.share_code || it.fund_code || it.secid, provider_key: it.provider_key, unit_kind: it.unit_kind,
            in_snapshot: true, action_label: "加入自选",
          });
          seen[it.provider_key] = true;
        }
      });
      // 静态模式同时检索懒加载的建行精选目录池（只含目录索引，不重复拉银行服务器）
      try {
        var ccbData = await this.ccbCatalog({ keyword: q, limit: 12 });
        (ccbData.items || []).forEach(function (x) {
          var key = "ccb:" + x.product_code;
          if (!seen[key] && items.length < 18) {
            seen[key] = true;
            items.push({
              candidate_type: "bank_wealth", provider: "ccb", title: x.name,
              subtitle: "建行代码 " + x.product_code + " · " + (x.manager_short || "理财机构") + "（建行在售目录精选）",
              code_label: x.product_code, provider_key: key, unit_kind: x.unit_kind, in_snapshot: false, action_label: "加入自选",
            });
          }
        });
      } catch (e) {}
      if (kw && !this.bocCatalog) {
        try {
          var r = await fetch("data/bocwm_catalog.json");
          this.bocCatalog = r.ok ? await r.json() : [];
        } catch (e) { this.bocCatalog = []; }
      }
      (this.bocCatalog || []).forEach(function (row) {
        var sc = row[0], name = row[1], key = "bocwm:" + sc;
        if (sc.toLowerCase().indexOf(kw) >= 0 || name.toLowerCase().indexOf(kw) >= 0) {
          if (!seen[key] && items.length < 14) {
            seen[key] = true;
            items.push({ candidate_type: "bank_wealth", title: name, subtitle: "份额代码 " + sc + " · 中银目录", code_label: sc, provider_key: key, in_snapshot: false, action_label: "加入自选" });
          }
        }
      });
      // 全市场公募基金目录（约 3.2 万只）与招行全平台产品目录（约 2 千只）静态检索
      try {
        var kwLower = String(q || "").trim().toLowerCase();
        if (kwLower && items.length < 14) {
          var fcat = await this._ensureFundCatalog();
          for (var fi = 0; fi < fcat.length && items.length < 14; fi++) {
            var frow = fcat[fi], fc = String(frow[0] || ""), fn = String(frow[1] || ""), ftp = String(frow[2] || "");
            if (fc.indexOf(String(q || "").trim()) >= 0 || fn.toLowerCase().indexOf(kwLower) >= 0) {
              var fk = "fund:" + fc;
              if (!seen[fk]) {
                seen[fk] = true;
                items.push({
                  candidate_type: "fund", provider: "eastmoney", title: fn,
                  subtitle: "代码 " + fc + " · " + ftp + " · 天天基金全市场目录",
                  code_label: fc, fund_code: fc, unit_kind: ftp.indexOf("货币") >= 0 ? "income" : "nav",
                  in_snapshot: false, action_label: "加入自选",
                });
              }
            }
          }
        }
        if (kwLower && items.length < 18) {
          var cpool = await this._ensureCmbPool();
          for (var ci = 0; ci < cpool.length && items.length < 18; ci++) {
            var cr = cpool[ci], ccode = String(cr.c || "");
            if (ccode.toLowerCase().indexOf(kwLower) >= 0 || String(cr.n || "").toLowerCase().indexOf(kwLower) >= 0 || String(cr.m || "").toLowerCase().indexOf(kwLower) >= 0) {
              var ckey = "cmb:" + ccode;
              if (!seen[ckey]) {
                seen[ckey] = true;
                items.push({
                  candidate_type: "bank_wealth", provider: "cmb", title: cr.n || ccode,
                  subtitle: "份额代码 " + ccode + " · " + (cr.m || "理财机构") + (cr.r ? " · 风险 " + cr.r : "") + (cr.nav ? " · 最新净值 " + cr.nav : ""),
                  code_label: ccode, share_code: ccode, provider_key: ckey, unit_kind: "nav", in_snapshot: false, action_label: "加入自选",
                });
              }
            }
          }
        }
      } catch (e) {}
      return Promise.resolve({ items: items.slice(0, 14), hint: items.length ? "静态模式：已在快照池的产品可直接自动更新净值。" : "未在公开快照中找到；静态托管页不支持实时抓源，可尝试本地实时模式或 CSV 导入净值。" });
    },

    _ensureBocCatalog: async function () {
      if (this.bocCatalog) return this.bocCatalog;
      try {
        var r = await fetch("data/bocwm_catalog.json", { cache: "no-cache" });
        this.bocCatalog = r.ok ? await r.json() : [];
      } catch (e) { this.bocCatalog = []; }
      if (!Array.isArray(this.bocCatalog)) this.bocCatalog = [];
      return this.bocCatalog;
    },

    quickAdd: async function (q, channelOrg, preferredKey, unitKind) {
      if (this.mode === "live") return this._req("POST", "api/quick-add", { q: q, channel_org: channelOrg || "", watchlisted: true, preferred_provider_key: preferredKey || "" });
      var self = this;
      function catCode(row) { return String(Array.isArray(row) ? row[0] : (row.share_code || row.code || "")); }
      function catName(row) { return String(Array.isArray(row) ? row[1] : (row.name || row.title || "")); }

      if (preferredKey) {
        var pkey = String(preferredKey);
        var snapIt = (this.snapshot.instruments || []).find(function (i) { return i.provider_key === pkey; });
        if (snapIt) {
          this._mutateLocal(function (s) { if (s.watchlist.indexOf(pkey) < 0) s.watchlist.push(pkey); });
          return {
            ok: true,
            added: { provider_key: pkey, name: snapIt.name, share_code: snapIt.share_code || snapIt.fund_code || "", as_of: "公开快照" },
            message: "已添加「" + snapIt.name + "」到自选（跟随公开快照自动更新）",
          };
        }
        await this._ensureBocCatalog();
        var catRow = this.bocCatalog.find(function (row) {
          var sc = catCode(row);
          return sc && ("bocwm:" + sc === pkey || (pkey.indexOf("bocwm:") === 0 && sc === pkey.split(":").pop()));
        });
        var sc = catRow ? catCode(catRow) : String(pkey.split(":").pop());
        var name = catRow ? catName(catRow) : (String(q || "") !== sc ? String(q || "") : sc);
        if (!name || name === pkey) name = sc;
        var isBoc = pkey.indexOf("bocwm:") === 0;
        var uk = (unitKind === "income" || unitKind === "nav") ? unitKind : (pkey.indexOf("cmb:") === 0 && String(sc).indexOf("7") === 0 ? "income" : "nav");
        var provShort = pkey.split(":")[0];
        var assetType = isBoc || ["icbc", "cmb", "ccb"].indexOf(provShort) >= 0 ? "bank_wealth" : (pkey.indexOf("fund:") === 0 ? "fund" : "bank_wealth");
        this._mutateLocal(function (s) {
          if (s.instruments_extra.every(function (i) { return i.provider_key !== pkey; })) {
            var dupSnap = (self.snapshot.instruments || []).some(function (i) { return i.provider_key === pkey; });
            if (!dupSnap) {
              s.instruments_extra.push({
                provider_key: pkey, id: pkey, ref: pkey, name: name || sc, share_code: sc,
                fund_code: assetType === "fund" && /^\d{6}$/.test(sc) ? sc : "",
                asset_type: assetType, unit_kind: uk, provider: ["bocwm", "icbc", "cmb", "ccb"].indexOf(provShort) >= 0 ? provShort : "manual",
                manager_org: isBoc ? "中银理财有限责任公司" : "", channel_org: channelOrg || "",
                confirm_t: 1, watchlisted: true, series: [], price_map: {}, income_map: {}, metrics: {}, meta: { unit_kind: uk },
              });
            }
          }
          if (s.watchlist.indexOf(pkey) < 0) s.watchlist.push(pkey);
        });
        return {
          ok: true,
          added: { provider_key: pkey, name: name || sc, share_code: sc, as_of: "待补净值" },
          message: "已添加「" + (name || sc) + "」（份额代码 " + sc + "）。它暂不在本次公开净值快照池，可在详情中补录净值，或在本地实时模式自动同步。",
        };
      }

      var res = await this.searchUnified(q);
      var items = res.items || [], kw = String(q || "").trim().toLowerCase();
      var chosen = items.find(function (it) {
        return String(it.code_label || "").toLowerCase() === kw || String(it.provider_key || "").toLowerCase() === kw;
      }) || items[0];
      if (!chosen) {
        return { ok: false, reason: res.hint || "未找到产品", next_action: "manual_csv" };
      }
      return this.quickAdd(chosen.code_label || q, channelOrg, chosen.provider_key || ("bocwm:" + chosen.code_label), chosen.unit_kind || chosen.unitKind || "");
    },

    syncFunds: function (codes, pages) {
      if (this.mode === "live") return this._req("POST", "api/sync/funds", { codes: codes, pages: pages || 1 });
      return Promise.resolve({ ok: false, message: "静态公开门户不支持后台抓源；公开净值由快照任务更新。" });
    },
    syncBocwm: function (codes, pages) {
      if (this.mode === "live") return this._req("POST", "api/sync/bocwm", { share_codes: codes, pages: pages || 1 });
      return Promise.resolve({ ok: false, message: "静态公开门户不支持后台抓源。" });
    },
    syncBocwmCatalog: function (force) {
      if (this.mode === "live") return this._req("POST", "api/sync/bocwm-catalog", { force: !!force });
      return Promise.resolve({ ok: true, count: (this.bocCatalog || []).length, message: "使用已打包的中银目录快照" });
    },
    syncBank: function (source, code, pages, channelOrg) {
      if (this.mode === "live") return this._req("POST", "api/sync/bank", { source: source, code: code, pages: pages || 1, channel_org: channelOrg || "" });
      return Promise.resolve({ ok: false, message: "静态公开门户不支持浏览器直接抓源（跨域限制）。已支持的产品可加入自选后跟随快照更新；其他产品可在详情中补录净值或用本地实时模式。" });
    },
    refreshInstrument: function (keyOrRef) {
      if (this.mode === "live") return this._req("POST", "api/instruments/" + String(keyOrRef).replace(/^\//, "") + "/refresh");
      return this.syncWatchlist().then(function (r) { return { ok: r.ok, message: r.message, static_refresh: true }; });
    },
    publicBankPool: function () {
      if (this.mode === "live") return this._req("GET", "api/public-bank-pool");
      var items = ((this.snapshot && this.snapshot.instruments) || []).filter(function (it) {
        return it.asset_type === "bank_wealth" || it.unit_kind === "income" || it.provider === "bocwm" || it.provider === "icbc" || it.provider === "cmb" || it.provider === "ccb";
      });
      return Promise.resolve({ items: items, seed_state: { running: false } });
    },
    seedPublicBankPool: function () {
      if (this.mode === "live") return this._req("POST", "api/public-bank-pool/seed", {});
      return Promise.resolve({ ok: false, message: "公开精选池随每日快照自动更新，无需手动拉取。" });
    },
    compareInstruments: function (keys) {
      var clean = (keys || []).filter(Boolean);
      if (!clean.length) return Promise.resolve({ items: [] });
      if (this.mode === "live") {
        return this._req("GET", "api/compare?keys=" + encodeURIComponent(clean.map(String).join(",")));
      }
      var all = this._localInstrumentsFull();
      var today = Domain.todayIso();
      var items = [];
      clean.forEach(function (k) {
        var it = all.find(function (x) { return x.provider_key === k || String(x.id) === String(k); });
        if (!it) return;
        var m = Domain.computeInstrumentMetrics(it, today);
        var series = it.series || [];
        if (!series.length) {
          var map = it.unit_kind === "income" ? it.income_map : it.price_map;
          series = Object.keys(map || {}).sort().slice(-90).map(function (d) {
            return it.unit_kind === "income" ? { date: d, wanshou: map[d].wanshou, yield7d_pct: map[d].yield7d_pct } : { date: d, unit_nav: map[d] };
          });
        }
        items.push({
          provider_key: it.provider_key, id: it.provider_key, db_id: it.db_id || null, ref: it.provider_key,
          name: it.name, share_code: it.share_code || it.fund_code || "", fund_code: it.fund_code || "",
          unit_kind: it.unit_kind, asset_type: it.asset_type, manager_org: it.manager_org || "", channel_org: it.channel_org || "",
          risk_level: it.risk_level || "", term_text: it.term_text || "", currency: it.currency || "CNY",
          metrics: m, series: series, income_disclosed: it.income_disclosed !== undefined ? it.income_disclosed : ((it.meta || {}).income_disclosed !== false),
          extra_metrics: (it.meta || {}).extra_metrics || it.extra_metrics || {}, detail_url: it.detail_url || (it.meta || {}).detail_url || "",
          fallback_from_previous: it.fallback_from_previous || false,
        });
      });
      return Promise.resolve({ items: items });
    },
    _ensureCcbPool: async function () {
      if (this.ccbPool) return this.ccbPool;
      try {
        var r = await fetch("data/ccb_pool.json", { cache: "no-cache" });
        var j = r.ok ? await r.json() : { items: [] };
        this.ccbPool = Array.isArray(j.items) ? j.items : (Array.isArray(j) ? j : []);
        this.ccbPoolMeta = j.meta || {};
      } catch (e) {
        this.ccbPool = [];
        this.ccbPoolMeta = {};
      }
      return this.ccbPool;
    },
    _filterCcbRows: function (rows, opts) {
      opts = opts || {};
      var kw = String(opts.keyword || "").trim().toLowerCase(), mgr = String(opts.manager || "").trim();
      var onlyIncome = !!opts.onlyIncome || !!opts.only_income, sortBy = opts.sort_by || opts.sortBy || "date";
      var arr = rows.filter(function (it) {
        if (mgr && String(it.manager || "").indexOf(mgr) < 0 && String(it.manager_short || "").indexOf(mgr) < 0) return false;
        if (onlyIncome && (it.unit_kind || it.k) !== "income") return false;
        if (!kw) return true;
        var name = String(it.name || it.n || "").toLowerCase(), code = String(it.product_code || it.c || "").toLowerCase(), m = String(it.manager_short || it.m || "").toLowerCase();
        return name.indexOf(kw) >= 0 || code.indexOf(kw) >= 0 || m.indexOf(kw) >= 0;
      }).map(function (x) {
        if (x.product_code) return x;
        return {
          product_code: x.c, name: x.n, manager_short: x.m, manager: x.m, nav_date: x.d, unit_nav: x.u, wanshou: x.w,
          yield7d_pct: x.y, unit_kind: x.k, sub_type: x.s, is_closed: x.s === "04",
          detail_url: "https://sinfo.ccb.com/cn/finance/products/net_value/detail.html?IvsmPd_ECD=" + encodeURIComponent(x.c),
        };
      });
      if (sortBy === "wanshou") arr.sort(function (a, b) { return (b.wanshou === null || b.wanshou === undefined ? -1 : b.wanshou) - (a.wanshou === null || a.wanshou === undefined ? -1 : a.wanshou); });
      else if (sortBy === "yield7d") arr.sort(function (a, b) { return (b.yield7d_pct || 0) - (a.yield7d_pct || 0); });
      else if (sortBy === "unit_nav") arr.sort(function (a, b) { return (b.unit_nav || 0) - (a.unit_nav || 0); });
      else arr.sort(function (a, b) { return String(b.nav_date || "").localeCompare(String(a.nav_date || "")); });
      return arr;
    },
    ccbCatalog: async function (opts) {
      opts = opts || {};
      if (this.mode === "live") {
        var qs = new URLSearchParams({
          keyword: opts.keyword || "", manager: opts.manager || "", only_income: opts.only_income || opts.onlyIncome ? "true" : "false",
          sort_by: opts.sort_by || opts.sortBy || "date", limit: String(opts.limit || 40), offset: String(opts.offset || 0),
        });
        return this._req("GET", "api/ccb/catalog?" + qs.toString());
      }
      var pool = await this._ensureCcbPool();
      var filtered = this._filterCcbRows(pool, opts);
      var lim = opts.limit || 40, off = opts.offset || 0;
      var managers = {};
      pool.forEach(function (raw) { var m = raw.m || raw.manager_short || "其他"; managers[m] = (managers[m] || 0) + 1; });
      return {
        items: filtered.slice(off, off + lim),
        total_filtered: filtered.length,
        state: {
          mode: "static", cached_count: pool.length, cache_updated_at: (this.ccbPoolMeta || {}).updated_at || (this.snapshot || {}).generated_at || "",
          total_reported: (this.ccbPoolMeta || {}).source_total || pool.length, complete: false, running: false,
          managers: Object.keys(managers).map(function (k) { return { manager: k, count: managers[k] }; }).sort(function (a, b) { return b.count - a.count; }).slice(0, 24),
        },
      };
    },
    ccbCatalogRefresh: function (opts) {
      if (this.mode === "live") return this._req("POST", "api/ccb/catalog/refresh", opts || {});
      return Promise.resolve({ ok: false, message: "静态公开站的建行精选目录随 GitHub Actions 快照每日自动更新，无需手动刷新。" });
    },
    ccbCatalogProgress: function () {
      if (this.mode === "live") return this._req("GET", "api/ccb/catalog/progress");
      return Promise.resolve({ mode: "static", running: false, cached_count: (this.ccbPool || []).length });
    },
    _ensureCmbPool: async function () {
      if (this.cmbPool) return this.cmbPool;
      try {
        var r = await fetch("data/cmb_pool.json", { cache: "no-cache" });
        var j = r.ok ? await r.json() : { items: [] };
        this.cmbPool = Array.isArray(j.items) ? j.items : [];
        this.cmbPoolMeta = j.meta || {};
      } catch (e) { this.cmbPool = []; this.cmbPoolMeta = {}; }
      return this.cmbPool;
    },
    cmbCatalog: async function (opts) {
      opts = opts || {};
      var pool = await this._ensureCmbPool();
      var kw = String(opts.keyword || "").trim().toLowerCase();
      var mgr = String(opts.manager || "").trim();
      var risk = String(opts.risk || "").trim();
      var openOnly = !!opts.openOnly;
      var sortBy = opts.sortBy || "default";
      var arr = pool.filter(function (x) {
        if (mgr && x.m !== mgr) return false;
        if (risk && x.r !== risk) return false;
        if (openOnly && String(x.st) !== "1") return false;
        if (!kw) return true;
        return String(x.n || "").toLowerCase().indexOf(kw) >= 0 || String(x.name || "").toLowerCase().indexOf(kw) >= 0 || String(x.c || "").toLowerCase().indexOf(kw) >= 0 || String(x.m || "").toLowerCase().indexOf(kw) >= 0;
      });
      if (sortBy === "code") arr.sort(function (a, b) { return String(a.c).localeCompare(String(b.c)); });
      var lim = Number(opts.limit || 30), off = Number(opts.offset || 0);
      var managersMap = {};
      pool.forEach(function (x) { var m = x.m || "其他"; managersMap[m] = (managersMap[m] || 0) + 1; });
      return {
        items: arr.slice(off, off + lim),
        total_filtered: arr.length,
        state: {
          mode: "static", cached_count: pool.length, total_reported: (this.cmbPoolMeta || {}).source_total || pool.length,
          updated_at: (this.cmbPoolMeta || {}).updated_at || "",
          managers: Object.keys(managersMap).map(function (k) { return { m: k, n: managersMap[k] }; }).sort(function (a, b) { return b.n - a.n; }).slice(0, 30),
        },
      };
    },
    _ensureFundCatalog: async function () {
      if (this._fundCatalogCache) return this._fundCatalogCache;
      try {
        var r = await fetch("data/fund_catalog.json", { cache: "no-cache" });
        this._fundCatalogCache = r.ok ? await r.json() : [];
      } catch (e) { this._fundCatalogCache = []; }
      return this._fundCatalogCache;
    },
    _ensureFundRank: async function () {
      if (this.fundRankDoc) return this.fundRankDoc;
      try {
        var r = await fetch("data/fund_rank.json", { cache: "no-cache" });
        this.fundRankDoc = r.ok ? await r.json() : { boards: [] };
      } catch (e) { this.fundRankDoc = { boards: [] }; }
      return this.fundRankDoc;
    },
    fundRank: async function (opts) {
      opts = opts || {};
      var doc = await this._ensureFundRank();
      var boards = doc.boards || [];
      var board = opts.board || "zq";
      var cur = boards.find(function (b) { return b.board === board; }) || boards[0] || { items: [], total: 0 };
      var kw = String(opts.keyword || "").trim().toLowerCase();
      var items = (cur.items || []).filter(function (x) {
        if (!kw) return true;
        return String(x.name || "").toLowerCase().indexOf(kw) >= 0 || String(x.code || "").indexOf(kw) >= 0;
      });
      var lim = Number(opts.limit || 60);
      return {
        board: cur.board, boards: boards.map(function (b) { return { board: b.board, label: b.label, total: b.total }; }),
        total: cur.total || items.length, items: items.slice(0, lim),
      };
    },
    fundCatalog: async function () { return this._ensureFundCatalog(); },
    ccbLookupCode: function (code, channelOrg) {
      if (this.mode === "live") return this._req("POST", "api/ccb/lookup-code", { code: code, channel_org: channelOrg || "建设银行" });
      var self = this;
      return this._ensureCcbPool().then(function () {
        var hit = self._filterCcbRows(self.ccbPool || [], { keyword: code }).find(function (x) { return x.product_code.toUpperCase() === String(code).toUpperCase(); });
        if (hit) {
          return self.quickAdd(hit.product_code, channelOrg || "建设银行", "ccb:" + hit.product_code, hit.unit_kind).then(function (r) { r.found_in_pool = true; return r; });
        }
        return { ok: false, reason: "该代码不在当前静态建行精选目录中（可能不在前批抓取的页内）。可点「手动补净值」按代码建档，或在本机实时模式一键精确拉取。" };
      });
    },
    syncQuotes: function (secids) {
      if (this.mode === "live") return this._req("POST", "api/sync/quotes", { secids: secids });
      return Promise.resolve({ ok: false });
    },
    repoRates: function (refresh) {
      if (this.mode === "live") return this._req("GET", "api/market/repo-rates?refresh=" + (refresh ? "true" : "false"));
      return Promise.resolve((this.snapshot && this.snapshot.repo_rates) || { as_of: (this.snapshot || {}).generated_at || "", items: [], notice: "快照未包含逆回购利率" });
    },
    syncWatchlist: function () {
      if (this.mode === "live") return this._req("POST", "api/sync/watchlist");
      var self = this;
      return (async function () {
        var refreshed = false, netErr = "";
        try {
          var r = await fetch("data/snapshot.json?t=" + Date.now(), { cache: "no-store" });
          if (r.ok) {
            var snap = await r.json();
            if (!snap || !Array.isArray(snap.instruments)) throw new Error("快照格式异常");
            (snap.instruments || []).forEach(function (it) { it.ref = it.uid || it.provider_key; it.id = it.provider_key; });
            self.snapshot = snap;
            refreshed = true;
          } else {
            netErr = "HTTP " + r.status;
          }
        } catch (e) { netErr = e.message || String(e); }
        self.ccbPool = null;
        if (refreshed) { try { await self._ensureCcbPool(); } catch (e) {} }
        var ov = await self.getOverview();
        return { ok: true, network_ok: refreshed, stale_used: !refreshed, network_error: netErr,
          message: refreshed ? "已重新读取最新公开快照（含建行目录）" : "网络读取最新快照失败，已沿用本机当前快照计算（可稍后重试）", overview: ov };
      })();
    },

    importCsv: function (csvText, accountId) {
      if (this.mode === "live") return this._req("POST", "api/import/csv", { csv_text: csvText, account_id: accountId ? Number(accountId) : null });
      var self = this;
      return this._runLocal(function (s) {
        var rows = parseCsvRecords(csvText);
        if (rows.length < 2) return { imported: 0, skipped: 0, skipped_duplicates: 0, errors: [{ row: 1, reason: "CSV 内容为空或缺少数据行" }], ok: false };
        var headers = rows[0].map(function (h) { return String(h).replace(/﻿/g, "").trim(); });
        function col(row, names) {
          for (var i = 0; i < names.length; i++) {
            var idx = headers.indexOf(names[i]);
            if (idx < 0) {
              var low = String(names[i]).toLowerCase();
              for (var j = 0; j < headers.length; j++) { if (headers[j].toLowerCase() === low) { idx = j; break; } }
            }
            if (idx >= 0 && row[idx] !== undefined && String(row[idx]).trim() !== "") return String(row[idx]).trim();
          }
          return null;
        }

        var acc = (accountId !== null && accountId !== undefined && accountId !== "")
          ? (s.accounts.find(function (a) { return Number(a.id) === Number(accountId); }) || null) : null;
        if (!acc) acc = s.accounts.find(function (a) { return a.name === "CSV 导入账户"; }) || null;
        if (!acc) {
          acc = { id: allocId(s), name: "CSV 导入账户", channel_org: "CSV 导入", account_type: "mixed" };
          s.accounts.push(acc);
        }
        var accId = Number(acc.id);

        var imported = 0, skipped = 0, errors = [], sigCounts = {};
        var atMap = { money_fund: "money_fund", fund: "fund", bank_wealth: "bank_wealth", etf: "etf", fixed_deposit: "fixed_deposit", demand_deposit: "demand_deposit", custom_nav: "custom_nav" };

        for (var r = 1; r < rows.length; r++) {
          var row = rows[r], rowNum = r + 1;
          var txLenBefore = s.transactions.length, rowExtraKeys = [];
          try {
            var code = col(row, ["代码", "fund_code", "share_code", "份额代码", "产品代码"]);
            var name = col(row, ["产品名称", "名称", "name"]) || code;
            if (!code) throw new Error("缺少代码");
            var side = resolveSide(col(row, ["方向", "side", "交易方向", "业务类型"]));
            var od = normDateIso(col(row, ["申请日", "order_date", "交易日期", "日期"]));
            if (!od) throw new Error("申请日缺失或格式无效");
            var cdRaw = col(row, ["确认日", "confirm_date"]);
            var cd = cdRaw ? normDateIso(cdRaw) : "";
            if (cdRaw && !cd) throw new Error("确认日格式无效：" + cdRaw);

            var amt = parseCsvNum(col(row, ["金额", "amount"]), "金额", null);
            var sh = parseCsvNum(col(row, ["份额", "shares"]), "份额", null);
            var nav = parseCsvNum(col(row, ["净值", "nav"]), "净值", null);
            var fee = parseCsvNum(col(row, ["手续费", "fee"]), "手续费", 0) || 0;

            var sig = [String(accId), code, side, od, cd || "", amt === null ? "" : String(amt), sh === null ? "" : String(sh), nav === null ? "" : String(nav), String(fee)].join("|");
            var k = sigCounts[sig] || 0;
            sigCounts[sig] = k + 1;
            var extRef = "csv:" + hashSig(sig) + ":" + k;
            if (s.transactions.some(function (t) { return t.external_ref === extRef; })) { skipped++; continue; }

            var instObj = self._localInstrumentsFull().find(function (i) { return i.provider_key === code || i.share_code === code || i.fund_code === code; });
            var instKey;
            if (instObj) {
              instKey = instObj.provider_key;
            } else {
              var atRaw = (col(row, ["资产类型", "asset_type", "类型"]) || "").trim();
              var is6 = /^\d{6}$/.test(code);
              var isMoney = atRaw === "money_fund" || atRaw === "cash" || atRaw.indexOf("货币") >= 0 || /货币|余额宝/.test(name);
              var assetType, unitKind, fundCode;
              if (isMoney) {
                assetType = "money_fund"; unitKind = "income"; fundCode = is6 ? code : "";
              } else {
                var mappedAt = atMap[atRaw.toLowerCase()] || (atRaw === "银行理财" || atRaw === "理财" ? "bank_wealth" : (atRaw === "基金" ? "fund" : null));
                assetType = mappedAt || (is6 ? "fund" : "bank_wealth");
                unitKind = (assetType === "fixed_deposit" || assetType === "demand_deposit") ? "balance" : "nav";
                fundCode = (assetType === "fund" && is6) ? code : "";
              }
              instKey = (assetType === "fund" || assetType === "money_fund") && is6 ? "fund:" + code : "manual:" + code;
              if (s.instruments_extra.every(function (x) { return x.provider_key !== instKey; })) {
                s.instruments_extra.push({
                  id: instKey, ref: instKey, provider_key: instKey, name: name || code,
                  share_code: code, fund_code: fundCode, asset_type: assetType, unit_kind: unitKind,
                  channel_org: "", manager_org: "", confirm_t: 1, watchlisted: false, provider: "manual",
                  price_map: {}, income_map: {}, series: [], metrics: {}, meta: {},
                });
                rowExtraKeys.push(instKey);
              }
            }

            var navUse = nav;
            if ((navUse === null || navUse === undefined) && cd && amt !== null && sh !== null && amt > 0 && sh > 0) {
              navUse = Math.round((amt / sh) * 10000) / 10000;
            }
            self._addTxInner(s, {
              account_id: accId, channel_org: acc.channel_org || "CSV 导入", instrument_id: instKey, side: side,
              order_date: od, confirm_date: cd || null,
              amount: amt, shares: sh, nav: navUse, fee: fee,
              note: col(row, ["备注", "note"]) || "", external_ref: extRef,
            });
            imported++;
          } catch (e) {
            s.transactions.length = txLenBefore;
            if (rowExtraKeys.length) s.instruments_extra = s.instruments_extra.filter(function (x) { return rowExtraKeys.indexOf(x.provider_key) < 0; });
            errors.push({ row: rowNum, reason: e.message });
          }
        }
        return { imported: imported, skipped: skipped, skipped_duplicates: skipped, errors: errors, ok: errors.length === 0 };
      });
    },

    exportBackup: function () {
      if (this.mode === "live") return this._req("GET", "api/export/backup.json");
      var deepLocal = JSON.parse(JSON.stringify(this.state));
      deepLocal.settings = cleanSettings(deepLocal.settings);
      return Promise.resolve(JSON.parse(JSON.stringify({ app: "NavPulseLocal", exported_at: Domain.nowLocalIso(), local: deepLocal })));
    },

    // 零后端“账本口令”导出与预览/恢复：NP1.=gzip压缩Base64Url，NP0.=未压缩，NPE1.=PBKDF2+AES-GCM真加密
    exportLedgerToken: async function (password) {
      var payload = await this.exportBackup();
      var raw = new TextEncoder().encode(JSON.stringify(payload));
      var outBytes = raw, prefix = "NP0.";
      if (typeof CompressionStream !== "undefined") {
        try {
          var cs = new CompressionStream("gzip");
          var writer = cs.writable.getWriter();
          writer.write(raw); writer.close();
          var reader = cs.readable.getReader();
          var chunks = [], total = 0;
          while (true) {
            var r = await reader.read();
            if (r.done) break;
            chunks.push(r.value); total += r.value.length;
          }
          var merged = new Uint8Array(total), off = 0;
          chunks.forEach(function (c) { merged.set(c, off); off += c.length; });
          if (merged.length < raw.length) { outBytes = merged; prefix = "NP1."; }
        } catch (e) {}
      }
      if (password && String(password).length > 0) {
        if (!window.crypto || !crypto.subtle) throw new Error("当前环境不支持安全加密（请在 https 链接或本机 localhost 下使用加密口令）");
        var salt = crypto.getRandomValues(new Uint8Array(16));
        var iv = crypto.getRandomValues(new Uint8Array(12));
        var key = await crypto.subtle.deriveKey(
          { name: "PBKDF2", salt: salt, iterations: 100000, hash: "SHA-256" },
          await crypto.subtle.importKey("raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveKey"]),
          { name: "AES-GCM", length: 256 }, false, ["encrypt"]
        );
        var enc = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, outBytes));
        var packed = new Uint8Array(salt.length + iv.length + enc.length);
        packed.set(salt, 0); packed.set(iv, 16); packed.set(enc, 28);
        outBytes = packed; prefix = "NPE1.";
      }
      var binary = "";
      for (var i = 0; i < outBytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, Array.prototype.slice.call(outBytes, i, i + 0x8000));
      var b64 = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      return { token: prefix + b64, bytes: outBytes.length, rawBytes: raw.length, encrypted: prefix === "NPE1." };
    },
    decodeLedgerTokenPreview: async function (tokenText, password) {
      var m = String(tokenText || "").match(/NPE1\.[A-Za-z0-9_-]+|NP[01]\.[A-Za-z0-9_-]+/);
      if (!m) throw new Error("未识别到有效口令格式（应以 NPE1.、NP1. 或 NP0. 开头，请完整粘贴）");
      var token = m[0], isEnc = token.indexOf("NPE1.") === 0;
      var prefix = isEnc ? "NPE1." : token.slice(0, 4), bodyB64 = token.slice(prefix.length).replace(/-/g, "+").replace(/_/g, "/");
      while (bodyB64.length % 4) bodyB64 += "=";
      var bin = atob(bodyB64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      if (isEnc) {
        if (!password) throw new Error("这是一段加密口令（NPE1.），请输入备份密码后重试");
        var salt2 = bytes.slice(0, 16), iv2 = bytes.slice(16, 28), cipher2 = bytes.slice(28);
        var key2 = await crypto.subtle.deriveKey(
          { name: "PBKDF2", salt: salt2, iterations: 100000, hash: "SHA-256" },
          await crypto.subtle.importKey("raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveKey"]),
          { name: "AES-GCM", length: 256 }, false, ["decrypt"]
        );
        try {
          var dec = await crypto.subtle.decrypt({ name: "AES-GCM", iv: iv2 }, key2, cipher2);
          bytes = new Uint8Array(dec);
        } catch (e) {
          throw new Error("解密失败：密码不正确或口令不完整");
        }
      }
      if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
        if (typeof DecompressionStream === "undefined") throw new Error("当前浏览器不支持解压 NP1. 压缩口令，请换新版 Safari/Chrome 或在原设备导出文件备份");
        var ds = new DecompressionStream("gzip");
        var writer = ds.writable.getWriter();
        writer.write(bytes); writer.close();
        var reader = ds.readable.getReader();
        var chunks = [], total = 0;
        while (true) {
          var r = await reader.read();
          if (r.done) break;
          chunks.push(r.value); total += r.value.length;
        }
        var merged = new Uint8Array(total), off = 0;
        chunks.forEach(function (c) { merged.set(c, off); off += c.length; });
        bytes = merged;
      }
      var obj = JSON.parse(new TextDecoder("utf-8").decode(bytes));
      if (!obj || (!obj.local && !obj.transactions)) throw new Error("口令内容不是本应用的账本备份");
      var loc = obj.local || {};
      return {
        payload: obj,
        summary: {
          exportedAt: obj.exported_at || "未知时间",
          txCount: Array.isArray(loc.transactions) ? loc.transactions.length : (Array.isArray(obj.transactions) ? obj.transactions.length : 0),
          watchCount: Array.isArray(loc.watchlist) ? loc.watchlist.length : 0,
          ruleCount: Array.isArray(loc.rules) ? loc.rules.length : 0,
          sizeKb: Math.round(bytes.length / 1024 * 10) / 10,
        },
      };
    },
    importLedgerTokenPayload: async function (payload) {
      await this.importBackup(payload);
      return { ok: true };
    },
    importBackup: function (payload) {
      if (this.mode === "live") return this._req("POST", "api/import/backup", { payload: payload });
      if (!payload || !payload.local) return Promise.reject(new Error("备份文件格式不匹配"));
      return this._runLocal(function (s) {
        var next = Object.assign(defaultLocalState(), JSON.parse(JSON.stringify(payload.local)));
        next.settings = cleanSettings(next.settings);
        Object.keys(s).forEach(function (k) { delete s[k]; });
        Object.assign(s, next);
        return { ok: true };
      });
    },

    seedDemo: function () {
      if (this.mode === "live") return this._req("POST", "api/demo/seed");
      var self = this;
      return this._runLocal(function (s) {
        if (s.transactions.some(function (t) { return t.is_demo === true; })) {
          return { ok: true, already: true, message: "演示账本已存在（可在总览一键清除演示数据）" };
        }
        var snapInsts = (self.snapshot && self.snapshot.instruments) || [];
        var navInsts = snapInsts.filter(function (i) { return i.unit_kind === "nav"; });
        var pubInsts = navInsts.length ? navInsts : snapInsts.filter(function (i) { return i.unit_kind !== "income"; });
        var incInsts = snapInsts.filter(function (i) { return i.unit_kind === "income"; });
        var instA = pubInsts[0] || snapInsts[0];
        if (!instA) return { ok: false, message: "当前快照无演示资产" };

        var nextId = Number(s.next_id) || 1;
        function allocTmp() { return nextId++; }
        var demoMeta = [
          { name: "演示·招行渠道", channel_org: "招商银行" },
          { name: "演示·微众渠道", channel_org: "微众银行" },
          { name: "演示·支付宝活期", channel_org: "支付宝" },
        ];
        var accs = [], newAccs = [];
        demoMeta.forEach(function (dm) {
          var ex = s.accounts.find(function (a) { return a.name === dm.name; });
          if (ex) { accs.push(ex); return; }
          var a = { id: allocTmp(), name: dm.name, channel_org: dm.channel_org, account_type: "mixed", is_demo: true };
          accs.push(a); newAccs.push(a);
        });

        var today = todayIso(), t0 = addDaysIso(today, -28);
        var ser = instA.series || [];
        var navAtT0 = ser.length ? (ser[Math.max(0, ser.length - 21)].unit_nav || ser[ser.length - 1].unit_nav || 1.0) : 1.0;
        var buyShares = Math.round(10000 / (navAtT0 || 1) * 10000) / 10000;
        var buyNet = Math.round(buyShares * navAtT0 * 100) / 100;

        var newTxs = [
          { id: allocTmp(), account_id: accs[0].id, instrument_id: instA.provider_key, side: "BUY", status: "confirmed", order_date: t0, confirm_date: t0, expected_confirm_date: t0, amount: 10000, shares: buyShares, nav: navAtT0, fee: 0, net_amount: buyNet, note: "演示申购（可在账本清除演示）", is_demo: true },
          { id: allocTmp(), account_id: accs[1].id, instrument_id: instA.provider_key, side: "BUY", status: "pending", order_date: today, confirm_date: null, expected_confirm_date: Domain.addTradingDays(today, 1), amount: 8000, shares: null, nav: null, fee: 0, net_amount: 8000, note: "在途待确认演示", is_demo: true },
        ];
        var newBals = [];
        if (incInsts.length) {
          var mi = incInsts[0];
          newBals.push(
            { id: allocTmp(), instrument_id: mi.provider_key, account_id: accs[2].id, snapshot_date: addDaysIso(today, -10), balance: 20000, flow_amount: 20000, is_demo: true },
            { id: allocTmp(), instrument_id: mi.provider_key, account_id: accs[2].id, snapshot_date: addDaysIso(today, -1), balance: 20035, flow_amount: 0, is_demo: true }
          );
        }
        var newQuotas = [
          { id: allocTmp(), instrument_id: instA.provider_key, channel: "微众银行", status: "available", quota_amount: null, raw_text: "页面显示今日有额度（演示）", captured_at: Domain.nowLocalIso(), source: "manual", ttl_minutes: 240, note: "演示", is_demo: true },
          { id: allocTmp(), instrument_id: instA.provider_key, channel: "招商银行", status: "limited", quota_amount: 5000, raw_text: "历史快照剩余 5000 元（演示）", captured_at: new Date(Date.now() - 5 * 3600 * 1000).toISOString(), source: "manual", ttl_minutes: 30, note: "演示", is_demo: true },
        ];
        var newRules = [{ id: allocTmp(), name: "演示：万份收益阈值观察", metric: incInsts.length ? "wanshou" : "drawdown_60d_pct", operator: "lt", threshold: 0.21, instrument_id: incInsts.length ? incInsts[0].provider_key : instA.provider_key, cooldown_minutes: 120, enabled: true, is_demo: true }];

        newAccs.forEach(function (a) { s.accounts.push(a); });
        newTxs.forEach(function (t) { s.transactions.push(t); });
        newBals.forEach(function (b) { s.balances.push(b); });
        newQuotas.forEach(function (q) { s.quotas.push(q); });
        newRules.forEach(function (r) { s.rules.push(r); });
        s.next_id = nextId;
        return { ok: true, message: "已载入浏览器本地演示账本（只存在此浏览器，可随时清除）" };
      });
    },
    clearDemo: function () {
      if (this.mode === "live") return this._req("POST", "api/demo/clear");
      return this._runLocal(function (s) {
        s.transactions = s.transactions.filter(function (t) { return t.is_demo !== true; });
        s.balances = (s.balances || []).filter(function (b) { return b.is_demo !== true; });
        s.quotas = s.quotas.filter(function (q) { return q.is_demo !== true; });
        s.rules = s.rules.filter(function (r) { return r.is_demo !== true; });
        s.accounts = s.accounts.filter(function (a) {
          if (a.is_demo !== true && String(a.name || "").indexOf("演示·") !== 0) return true;
          var used = s.transactions.some(function (t) { return Number(t.account_id) === Number(a.id); }) ||
            (s.balances || []).some(function (b) { return Number(b.account_id || 0) === Number(a.id); });
          return used;
        });
        return { ok: true, message: "已清除演示数据，你的真实账本保持不变" };
      });
    },

    getSettings: function () {
      if (this.mode === "live") return this._req("GET", "api/settings");
      return Promise.resolve(cleanSettings(this.state.settings));
    },
    saveSettings: function (obj) {
      if (this.mode === "live") return this._req("PUT", "api/settings", obj);
      obj = obj || {};
      return this._runLocal(function (s) {
        s.settings = cleanSettings({
          theme: obj.theme !== undefined ? obj.theme : (s.settings || {}).theme,
          color_scheme: obj.color_scheme !== undefined ? obj.color_scheme : (s.settings || {}).color_scheme,
        });
        return { ok: true };
      });
    },
    testNotify: function () {
      if (this.mode === "live") return this._req("POST", "api/settings/test-notify");
      return this._runLocal(function (s) {
        s.alert_events.unshift({
          id: allocId(s), rule_id: null, title: "推送测试（站内演示）",
          message: "这是一条测试提醒，只写入当前浏览器的站内消息中心，不经过外部推送通道。",
          severity: "info", category: "system", dedup_key: "test:" + Date.now(),
          triggered_at: new Date().toISOString(), delivered: false, ack: false,
        });
        return { ok: true, message: "已写入本页站内消息（静态模式提醒规则保存在当前浏览器，打开页面时可检查触发）" };
      });
    },
    fetchLogs: function () {
      if (this.mode === "live") return this._req("GET", "api/fetch-logs?limit=60");
      return Promise.resolve(((this.snapshot || {}).provider_health || []).map(function (p, idx) {
        return { id: idx, provider: p.provider, action: "snapshot", status: p.status, latency_ms: p.latency_ms, records_count: p.records_count || 0, source_as_of: p.source_as_of || "", message: p.message || "", created_at: p.checked_at };
      }));
    },
    manualNavUpsert: function (instKey, date, unitNav, wanshou, yield7d) {
      if (this.mode === "live") {
        var inst = null;
        return this._req("GET", "api/instruments").then(function (list) {
          inst = list.find(function (i) { return String(i.id) === String(instKey) || i.provider_key === instKey; });
          if (!inst) throw new Error("找不到该资产");
          return this._req("POST", "api/navs/manual", { instrument_id: inst.id, date: date, unit_nav: unitNav || null, wanshou: (wanshou === "" || wanshou === undefined) ? null : wanshou, yield7d_pct: (yield7d === "" || yield7d === undefined) ? null : yield7d });
        }.bind(this));
      }
      var self = this;
      return this._runLocal(function (s) {
        var d = normDateIso(date);
        if (!d) throw new Error("净值日期格式无效");
        var before = self._localInstrumentsFull().find(function (i) { return i.provider_key === String(instKey) || String(i.id) === String(instKey); });
        var pkey = before ? before.provider_key : String(instKey);
        if (unitNav) {
          s.custom_navs[pkey] = s.custom_navs[pkey] || {};
          s.custom_navs[pkey][d] = Number(unitNav);
        }
        if (wanshou !== null && wanshou !== undefined && wanshou !== "") {
          s.custom_incomes[pkey] = s.custom_incomes[pkey] || {};
          s.custom_incomes[pkey][d] = { wanshou: Number(wanshou), yield7d_pct: yield7d !== null && yield7d !== "" && yield7d !== undefined ? Number(yield7d) : null };
        }

        // 本地补录净值后顺带尝试自动确认已到期待确认流水，超卖不硬崩
        var mergedInst = self._localInstrumentsFull().find(function (i) { return i.provider_key === pkey; });
        var pm = (mergedInst && mergedInst.price_map) || {};
        var autoConfirmed = 0;
        var pend = s.transactions.filter(function (t) { return t.status === "pending" && String(t.instrument_id) === pkey; })
          .sort(function (a, b) { return a.order_date < b.order_date ? -1 : (a.order_date > b.order_date ? 1 : Number(a.id) - Number(b.id)); });
        pend.forEach(function (t) {
          if (!t.expected_confirm_date) return;
          var navDate = Object.keys(pm).filter(function (k) { return k >= t.expected_confirm_date && k <= d && pm[k] !== null && Number(pm[k]) > 0; }).sort()[0];
          if (!navDate) return;
          var navPrice = Number(pm[navDate]);
          try {
            var rf = Domain.resolveConfirmedFields(t.side, t.amount, t.shares, navPrice, t.fee);
            if (t.side === "SELL") {
              var cand = Object.assign({}, t, { status: "confirmed", confirm_date: navDate, shares: rf.shares, net_amount: rf.net_amount, nav: rf.nav });
              var chk = Domain.checkNoOversell(s.transactions.filter(function (x) { return Number(x.id) !== Number(t.id); }), cand);
              if (!chk.ok) {
                s.alert_events.unshift({
                  id: allocId(s), rule_id: null, title: "自动确认跳过：超卖风险",
                  message: "流水 #" + t.id + " 在净值日 " + navDate + " 自动确认时跳过：" + chk.message,
                  severity: "warning", category: "ledger", dedup_key: "auto_skip_oversell:" + t.id + ":" + navDate,
                  triggered_at: Domain.nowLocalIso(), delivered: false, ack: false,
                });
                return;
              }
            }
            Object.assign(t, { status: "confirmed", confirm_date: navDate, shares: rf.shares, nav: rf.nav, net_amount: rf.net_amount });
            autoConfirmed++;
          } catch (e) {}
        });
        return { ok: true, auto_confirmed: autoConfirmed };
      });
    },
  };

  if (root && typeof root.addEventListener === "function") {
    root.addEventListener("storage", function (e) {
      if (e && e.key === LS_KEY) {
        try { Api.state = Api._loadLocal(); } catch (err) {}
      }
    });
  }

  root.NavApi = Api;
})(window);
