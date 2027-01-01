/* NavPulse 双模式统一数据通道。
 * live 模式：调用本机 FastAPI（数据落 SQLite）。
 * snapshot 模式：公开数据来自 data/snapshot.json，个人账本/自选/额度/规则只写当前浏览器 localStorage。
 * UI 组件只调用 NavApi 的同名方法，并仅使用对象上的 .ref 作为资产引用，不感知底层差异。
 */
(function (root) {
  "use strict";
  var LS_KEY = "navpulse_local_v1";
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
        var liveOk = false;
        if (!forceSnap) {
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
      var id = this.state.next_id || 1;
      this.state.next_id = id + 1;
      return id;
    },

    // 供界面给任何资产/持仓取唯一引用
    refOf: function (obj) {
      if (!obj) return null;
      if (obj.ref !== undefined && obj.ref !== null) return obj.ref;
      if (obj.instrument_key) return obj.instrument_key;
      if (obj.provider_key) return obj.provider_key;
      return obj.db_id || obj.instrument_id || obj.id;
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
        var pm = Object.assign({}, st.custom_navs[it.provider_key] || {});
        if (it.price_map) Object.assign(pm, it.price_map);
        var inc = Object.assign({}, st.custom_incomes[it.provider_key] || {});
        map[it.provider_key] = Object.assign({}, it, { id: it.provider_key, price_map: pm, income_map: inc, watchlisted: st.watchlist.indexOf(it.provider_key) >= 0 });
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
      var ex = this.state.accounts.find(function (a) { return a.name === p.name; });
      if (ex) return Promise.resolve(ex);
      var a = Object.assign({ id: this._nextId(), account_type: "mixed", note: "" }, p);
      this.state.accounts.push(a);
      this._saveLocal();
      return Promise.resolve(a);
    },

    listInstruments: function () {
      if (this.mode === "live") return this._req("GET", "api/instruments");
      return Promise.resolve(this._localInstrumentsFull().map(function (i) {
        var o = {};
        Object.keys(i).forEach(function (k) { if (k !== "price_map" && k !== "income_map") o[k] = i[k]; });
        return o;
      }));
    },
    addInstrument: function (p) {
      if (this.mode === "live") return this._req("POST", "api/instruments", p);
      return this.quickAdd(p.name || p.fund_code || p.share_code, p.channel_org || "");
    },
    updateInstrument: function (ref, patch) {
      if (this.mode === "live") return this._req("PATCH", "api/instruments/" + encodeURIComponent(ref), patch);
      var st = this.state, key = String(ref);
      var wi = st.watchlist.indexOf(key);
      if (patch.watchlisted === true && wi < 0) st.watchlist.push(key);
      if (patch.watchlisted === false && wi >= 0) st.watchlist.splice(wi, 1);
      var extra = st.instruments_extra.find(function (i) { return i.provider_key === key; });
      st.meta_overrides = st.meta_overrides || {};
      if (patch.monitor_quota !== undefined || patch.quota_threshold !== undefined || patch.maturity_date !== undefined) {
        st.meta_overrides[key] = st.meta_overrides[key] || {};
        if (patch.monitor_quota !== undefined) st.meta_overrides[key].monitor_quota = patch.monitor_quota;
        if (patch.quota_threshold !== undefined) st.meta_overrides[key].quota_threshold = patch.quota_threshold;
        if (patch.maturity_date !== undefined) st.meta_overrides[key].maturity_date = patch.maturity_date;
      }
      if (extra) {
        ["name", "channel_org", "confirm_t", "risk_level", "term_text"].forEach(function (f) { if (patch[f] !== undefined) extra[f] = patch[f]; });
      }
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
    deleteInstrument: function (ref, force) {
      if (this.mode === "live") return this._req("DELETE", "api/instruments/" + encodeURIComponent(ref) + "?force=" + (force ? "true" : "false"));
      var st = this.state, key = String(ref);
      st.transactions = st.transactions.filter(function (t) { return String(t.instrument_id) !== key; });
      st.balances = (st.balances || []).filter(function (b) { return String(b.instrument_id) !== key; });
      st.quotas = st.quotas.filter(function (q) { return String(q.instrument_id) !== key; });
      st.watchlist = st.watchlist.filter(function (k) { return k !== key; });
      st.instruments_extra = st.instruments_extra.filter(function (i) { return i.provider_key !== key; });
      this._saveLocal();
      return Promise.resolve({ ok: true });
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

    addTx: function (p) {
      if (this.mode === "live") return this._req("POST", "api/transactions", p);
      var st = this.state;
      var inst = this._localInstrumentsFull().find(function (i) { return i.provider_key === String(p.instrument_id); });
      if (!inst) return Promise.reject(new Error("找不到该资产，请先添加产品"));
      var acc = st.accounts.find(function (a) { return a.id === Number(p.account_id); }) ||
        st.accounts.find(function (a) { return a.channel_org === p.channel_org; });
      var chName = (p.channel_org || (acc && acc.channel_org) || "默认平台").trim();
      if (!acc) {
        acc = { id: this._nextId(), name: chName, channel_org: chName, account_type: "mixed" };
        st.accounts.push(acc);
      }
      var orderDate = p.order_date, side = p.side, fee = Number(p.fee || 0);
      var cd = p.confirm_date || orderDate, status = "pending";
      var sh = null, nav = null, net = 0;

      if (Domain.isBalanceBased(inst)) {
        var amt = Number(p.amount || 0);
        if (amt <= 0) return Promise.reject(new Error("金额必须大于 0"));
        this._localBalanceDelta(inst.provider_key, cd, side, amt, acc.id);
        net = amt; status = "confirmed";
      } else if (p.nav && (p.shares || p.amount)) {
        nav = Number(p.nav);
        if (side === "DIVIDEND") { sh = 0; net = Number(p.amount); }
        else if (side === "BUY") {
          sh = p.shares ? Number(p.shares) : Math.round((Number(p.amount) - fee) / nav * 100) / 100;
          net = p.amount !== null && p.amount !== undefined ? Number(p.amount) : Math.round((sh * nav + fee) * 100) / 100;
        } else {
          sh = Number(p.shares); net = Math.round((sh * nav - fee) * 100) / 100;
        }
        status = "confirmed";
      } else if (side === "DIVIDEND") {
        net = Number(p.amount || 0); sh = 0; status = "confirmed";
        if (net <= 0) return Promise.reject(new Error("分红金额必须大于 0"));
      } else {
        net = Number(p.amount || 0); sh = p.shares ? Number(p.shares) : null;
        if (side === "BUY" && net <= 0) return Promise.reject(new Error("请填写申购金额，或勾选已确认并填写净值与份额"));
      }
      var exp = Domain.addTradingDays(orderDate, Number(inst.confirm_t || 1) + (p.after_cutoff ? 1 : 0));
      var tx = {
        id: this._nextId(), account_id: acc.id, instrument_id: inst.provider_key, side: side, status: status,
        order_date: orderDate, confirm_date: status === "confirmed" ? cd : null, expected_confirm_date: status === "confirmed" ? cd : exp,
        amount: p.amount !== undefined ? p.amount : null, shares: sh, nav: nav, fee: fee, net_amount: net,
        note: p.note || "", external_ref: p.external_ref || "", is_transfer: !!p.is_transfer,
      };
      st.transactions.push(tx);
      this._saveLocal();
      return Promise.resolve({ transaction: tx, mode: Domain.isBalanceBased(inst) ? "balance_snapshot" : "share_tx" });
    },

    _localBalanceDelta: function (ikey, day, side, amount, accId) {
      var st = this.state;
      if (!st.balances) st.balances = [];
      var before = st.balances.filter(function (b) { return b.instrument_id === ikey && b.snapshot_date < day; })
        .sort(function (a, b) { return a.snapshot_date.localeCompare(b.snapshot_date); }).pop();
      var prev = before ? Number(before.balance) : 0;
      var cur = st.balances.find(function (b) { return b.instrument_id === ikey && b.snapshot_date === day; });
      if (!cur) { cur = { id: st.next_id++, instrument_id: ikey, account_id: accId, snapshot_date: day, balance: prev, flow_amount: 0, note: "" }; st.balances.push(cur); }
      var flow = side === "BUY" ? amount : (side === "SELL" ? -amount : 0);
      cur.balance = Math.round((cur.balance + (side === "SELL" ? -amount : amount)) * 100) / 100;
      if (cur.balance < 0) { cur.balance = 0; }
      cur.flow_amount = Math.round((cur.flow_amount + flow) * 100) / 100;
      cur.account_id = accId;
    },

    confirmTx: function (id, p) {
      if (this.mode === "live") return this._req("POST", "api/transactions/" + id + "/confirm", p);
      var tx = this.state.transactions.find(function (t) { return t.id === Number(id); });
      if (!tx) return Promise.reject(new Error("流水不存在"));
      var nav = Number(p.nav || tx.nav || 0), fee = p.fee !== undefined && p.fee !== null ? Number(p.fee) : Number(tx.fee || 0);
      var sh = p.shares || tx.shares || (p.amount || tx.amount ? (Number(p.amount || tx.amount) - fee) / nav : 0);
      sh = Math.round(sh * 10000) / 10000;
      var net = tx.side === "SELL" ? Math.round((sh * nav - fee) * 100) / 100 : (p.amount || tx.amount ? Number(p.amount || tx.amount) : Math.round((sh * nav + fee) * 100) / 100);
      Object.assign(tx, { status: "confirmed", confirm_date: p.confirm_date, shares: sh, nav: nav, fee: fee, net_amount: net });
      this._saveLocal();
      return Promise.resolve(tx);
    },
    cancelTx: function (id) {
      if (this.mode === "live") return this._req("POST", "api/transactions/" + id + "/cancel");
      var tx = this.state.transactions.find(function (t) { return t.id === Number(id); });
      if (tx) { tx.status = "cancelled"; this._saveLocal(); }
      return Promise.resolve(tx);
    },
    deleteTx: function (id) {
      if (this.mode === "live") return this._req("DELETE", "api/transactions/" + id);
      this.state.transactions = this.state.transactions.filter(function (t) { return t.id !== Number(id); });
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
    restoreDeletedTx: function (txSnapshot) {
      if (this.mode === "live") {
        var p = {
          account_id: txSnapshot.account_id, channel_org: txSnapshot.channel_org, instrument_id: txSnapshot.instrument_id,
          side: txSnapshot.side, order_date: txSnapshot.order_date, confirm_date: txSnapshot.status === "confirmed" ? txSnapshot.confirm_date : null,
          amount: txSnapshot.amount, shares: txSnapshot.shares, nav: txSnapshot.nav, fee: txSnapshot.fee,
          note: txSnapshot.note + (txSnapshot.note ? " | " : "") + "撤销删除恢复",
        };
        return this.addTx(p).then(function () { return { ok: true }; });
      }
      var copy = JSON.parse(JSON.stringify(txSnapshot));
      copy.id = this._nextId();
      this.state.transactions.push(copy);
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },

    addBalance: function (p) {
      if (this.mode === "live") return this._req("POST", "api/balances", p);
      var key = String(p.instrument_id);
      var ex = this.state.balances.find(function (b) { return b.instrument_id === key && b.snapshot_date === p.snapshot_date; });
      if (ex) { ex.balance = p.balance; ex.flow_amount = p.flow_amount || 0; }
      else this.state.balances.push({ id: this._nextId(), instrument_id: key, account_id: p.account_id || null, snapshot_date: p.snapshot_date, balance: p.balance, flow_amount: p.flow_amount || 0 });
      this._saveLocal();
      return Promise.resolve({ ok: true });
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
      this.state.quotas = this.state.quotas.filter(function (q) { return q.id !== Number(id); });
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
    addQuota: function (p) {
      if (this.mode === "live") return this._req("POST", "api/quotas", p);
      var q = Object.assign({
        id: this._nextId(), captured_at: Domain.nowLocalIso(), source: "manual", ttl_minutes: 240,
        quota_amount: null, raw_text: "", note: "",
      }, p);
      q.instrument_id = String(q.instrument_id);
      this.state.quotas.push(q);
      this._saveLocal();
      return Promise.resolve(enrichQuota(q));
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
      var r = Object.assign({ id: this._nextId(), enabled: true, cooldown_minutes: 360 }, p);
      this.state.rules.push(r);
      this._saveLocal();
      return Promise.resolve(r);
    },
    updateRule: function (id, patch) {
      if (this.mode === "live") return this._req("PATCH", "api/rules/" + id, patch);
      var r = this.state.rules.find(function (x) { return x.id === Number(id); });
      if (r) Object.assign(r, patch);
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
    deleteRule: function (id) {
      if (this.mode === "live") return this._req("DELETE", "api/rules/" + id);
      this.state.rules = this.state.rules.filter(function (x) { return x.id !== Number(id); });
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
    evaluateRules: function () {
      if (this.mode === "live") return this._req("POST", "api/rules/evaluate");
      var st = this.state, pres = this._buildLocalOverview();
      var inp = { instruments: this._localInstrumentsFull(), quotas: st.quotas, rules: st.rules, transactions: st.transactions };
      var hits = Domain.evaluateRules(inp, pres, Domain.nowLocalIso());
      var now = Date.now(), created = 0, suppressed = 0;
      hits.forEach(function (h) {
        var r = st.rules.find(function (x) { return x.id === h.rule_id; });
        if (!r) return;
        var cdMin = Number(r.cooldown_minutes || 360);
        var last = st.alert_events.find(function (e) { return e.rule_id === r.id && e.dedup_key === ("r" + r.id + ":" + h.dedup_suffix); });
        if (last && (now - Date.parse(last.triggered_at)) < cdMin * 60000) { suppressed++; return; }
        var ev = {
          id: st.next_id++, rule_id: r.id, title: h.title, message: h.message, severity: h.severity, category: h.category,
          dedup_key: "r" + r.id + ":" + h.dedup_suffix, triggered_at: new Date().toISOString(), delivered: false, ack: false,
        };
        st.alert_events.unshift(ev);
        created++;
      });
      this._saveLocal();
      return Promise.resolve({ created: created, suppressed_by_cooldown: suppressed, delivered: 0 });
    },

    listAlerts: function () {
      if (this.mode === "live") return this._req("GET", "api/alerts?limit=100");
      return Promise.resolve(this.state.alert_events.slice(0, 100).map(function (e) {
        return Object.assign({}, e, { triggered_at: String(e.triggered_at).replace("T", " ").slice(0, 19) });
      }));
    },
    ackAlert: function (id) {
      if (this.mode === "live") return this._req("POST", "api/alerts/" + id + "/ack");
      var e = this.state.alert_events.find(function (x) { return x.id === Number(id); });
      if (e) e.ack = true;
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
    ackAllAlerts: function () {
      if (this.mode === "live") return this._req("POST", "api/alerts/ack-all");
      this.state.alert_events.forEach(function (e) { e.ack = true; });
      this._saveLocal();
      return Promise.resolve({ ok: true });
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
      if (this.mode === "live") return this._req("GET", "api/search/unified?q=" + encodeURIComponent(q) + "&limit=10");
      var kw = String(q || "").trim().toLowerCase();
      var items = [], seen = {};
      (this.snapshot.instruments || []).forEach(function (it) {
        if (!kw || it.name.toLowerCase().indexOf(kw) >= 0 || String(it.fund_code || "").indexOf(kw) >= 0 || String(it.share_code || "").toLowerCase().indexOf(kw) >= 0) {
          items.push({
            candidate_type: it.fund_code ? "fund" : (it.secid ? "market" : "bank_wealth"),
            title: it.name, subtitle: (it.share_code || it.fund_code || it.secid) + " · 已在公开净值快照池",
            code_label: it.share_code || it.fund_code || it.secid, provider_key: it.provider_key,
            in_snapshot: true, action_label: "加入自选",
          });
          seen[it.provider_key] = true;
        }
      });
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
      return Promise.resolve({ items: items.slice(0, 14), hint: items.length ? "静态模式：已在快照池的产品可直接自动更新净值。" : "未在公开快照中找到；静态托管页不支持实时抓源，可尝试本地实时模式或 CSV 导入净值。" });
    },

    quickAdd: async function (q, channelOrg) {
      if (this.mode === "live") return this._req("POST", "api/quick-add", { q: q, channel_org: channelOrg || "", watchlisted: true });
      var res = await this.searchUnified(q);
      var chosen = (res.items || [])[0];
      if (!chosen) {
        return { ok: false, reason: res.hint || "未找到产品", next_action: "manual_csv" };
      }
      var key = chosen.provider_key || ("bocwm:" + chosen.code_label);
      if (this.state.watchlist.indexOf(key) < 0) this.state.watchlist.push(key);
      if (!chosen.in_snapshot) {
        var exists = this.state.instruments_extra.find(function (i) { return i.provider_key === key; });
        if (!exists) {
          this.state.instruments_extra.push({
            provider_key: key, id: key, name: chosen.title, share_code: chosen.code_label, fund_code: "",
            asset_type: chosen.candidate_type === "fund" ? "fund" : "bank_wealth", unit_kind: "nav", provider: "manual",
            manager_org: chosen.candidate_type === "bank_wealth" ? "中银理财有限责任公司" : "", channel_org: channelOrg || "",
            confirm_t: 1, watchlisted: true, series: [], price_map: {}, income_map: {}, metrics: {},
          });
        }
      }
      this._saveLocal();
      return {
        ok: true,
        added: { provider_key: key, name: chosen.title, as_of: (chosen.in_snapshot ? "公开快照" : "待补净值") },
        message: chosen.in_snapshot ? ("已添加「" + chosen.title + "」到自选（跟随公开快照自动更新）") : ("已添加「" + chosen.title + "」。它暂不在本次公开净值快照池，可在详情中用 CSV 导入历史净值，或在本地实时模式自动同步。"),
      };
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
      return this.getOverview().then(function (ov) { return { ok: true, message: "已重新读取最新公开快照（静态模式不执行后台抓源）", overview: ov }; });
    },

    importCsv: function (csvText, accountId) {
      if (this.mode === "live") return this._req("POST", "api/import/csv", { csv_text: csvText, account_id: accountId });
      // 静态模式本地解析 CSV（同样幂等）
      var self = this;
      var lines = csvText.replace(/^﻿/, "").split(/\r?\n/).filter(function (l) { return l.trim(); });
      if (lines.length < 2) return Promise.resolve({ imported: 0, errors: [{ row: 1, reason: "CSV 内容为空" }] });
      var headers = lines[0].split(",").map(function (h) { return h.trim(); });
      function col(row, names) { for (var i = 0; i < names.length; i++) { var idx = headers.indexOf(names[i]); if (idx >= 0 && row[idx]) return row[idx].trim(); } return null; }
      var imported = 0, errors = [];
      for (var r = 1; r < lines.length; r++) {
        var row = lines[r].split(",");
        try {
          var code = col(row, ["代码", "fund_code", "share_code"]);
          var name = col(row, ["产品名称", "名称", "name"]) || code;
          var dir = col(row, ["方向", "side"]) || "买入";
          var side = /卖|赎/.test(dir) ? "SELL" : (/分红/.test(dir) ? "DIVIDEND" : "BUY");
          var od = col(row, ["申请日", "order_date"]);
          if (!code || !od) throw new Error("缺少代码或申请日");
          var sig = side + "|" + code + "|" + od + "|" + col(row, ["金额", "amount"]) + "|" + col(row, ["份额", "shares"]) + "|" + col(row, ["净值", "nav"]);
          var exists = this.state.transactions.some(function (t) { return t.external_ref === sig; });
          if (exists) continue;
          var isFund = /^\d{6}$/.test(code);
          var isMoney = isFund && /货币|余额/.test(name);
          var instObj = this._localInstrumentsFull().find(function (i) { return i.provider_key === (isFund ? "fund:" + code : "manual:" + code); });
          if (!instObj) {
            var key = isFund ? "fund:" + code : "manual:" + code;
            instObj = { provider_key: key, name: name, asset_type: isMoney ? "money_fund" : (isFund ? "fund" : "custom_nav"), unit_kind: isMoney ? "income" : "nav", share_code: code, fund_code: isFund ? code : "", confirm_t: 1, price_map: {}, income_map: {}, metrics: {} };
            this.state.instruments_extra.push(instObj);
          }
          var exRef = "csvjs:" + sig;
          if (this.state.transactions.some(function (t) { return t.external_ref === exRef; })) continue;
          this.addTx({
            instrument_id: instObj.provider_key, channel_org: "CSV 导入", side: side,
            order_date: od.slice(0, 10), confirm_date: (col(row, ["确认日"]) || "").slice(0, 10) || null,
            amount: Number(col(row, ["金额", "amount"]) || 0) || null,
            shares: Number(col(row, ["份额", "shares"]) || 0) || null,
            nav: Number(col(row, ["净值", "nav"]) || 0) || null,
            fee: Number(col(row, ["手续费", "fee"]) || 0) || 0, note: col(row, ["备注"]) || "", external_ref: exRef,
          });
          imported++;
        } catch (e) { errors.push({ row: r + 1, reason: e.message }); }
      }
      this._saveLocal();
      return Promise.resolve({ imported: imported, errors: errors, ok: errors.length === 0 });
    },

    exportBackup: function () {
      if (this.mode === "live") return this._req("GET", "api/export/backup.json");
      return Promise.resolve({ app: "NavPulseLocal", exported_at: Domain.nowLocalIso(), local: this.state });
    },
    importBackup: function (payload) {
      if (this.mode === "live") return this._req("POST", "api/import/backup", { payload: payload });
      if (payload && payload.local) {
        this.state = Object.assign(defaultLocalState(), payload.local);
        this._saveLocal();
        return Promise.resolve({ ok: true });
      }
      return Promise.reject(new Error("备份文件格式不匹配"));
    },

    seedDemo: function () {
      if (this.mode === "live") return this._req("POST", "api/demo/seed");
      var st = this.state, self = this;
      if (!st.accounts.length) {
        st.accounts = [
          { id: st.next_id++, name: "演示·招行渠道", channel_org: "招商银行" },
          { id: st.next_id++, name: "演示·微众渠道", channel_org: "微众银行" },
          { id: st.next_id++, name: "演示·支付宝活期", channel_org: "支付宝" },
        ];
      }
      var accs = st.accounts;
      var pubInsts = (this.snapshot.instruments || []).filter(function (i) { return i.unit_kind !== "income"; }).slice(0, 2);
      var incInsts = (this.snapshot.instruments || []).filter(function (i) { return i.unit_kind === "income"; });
      var instA = pubInsts[0] || (this.snapshot.instruments || [])[0];
      if (!instA) return Promise.resolve({ ok: false, message: "当前快照无演示资产" });
      var t0 = addDaysIso(todayIso(), -28);
      var t1 = addDaysIso(todayIso(), -2);
      st.transactions.push(
        { id: st.next_id++, account_id: accs[0].id, instrument_id: instA.provider_key, side: "BUY", status: "confirmed", order_date: t0, confirm_date: t0, expected_confirm_date: t0, amount: 10000, shares: null, nav: null, fee: 0, net_amount: 10000, note: "演示申购（可在账本清除演示）", is_demo: true },
        { id: st.next_id++, account_id: accs[1].id, instrument_id: instA.provider_key, side: "BUY", status: "pending", order_date: todayIso(), confirm_date: null, expected_confirm_date: Domain.addTradingDays(todayIso(), 1), amount: 8000, shares: null, nav: null, fee: 0, net_amount: 8000, note: "在途待确认演示", is_demo: true }
      );
      if (instA.unit_kind === "nav") {
        var ser = instA.series || [];
        var navAtT0 = ser.length ? ser[Math.max(0, ser.length - 21)].unit_nav : 1.0;
        var tx = st.transactions[st.transactions.length - 2];
        tx.shares = Math.round(10000 / (navAtT0 || 1) * 100) / 100; tx.nav = navAtT0;
      }
      if (incInsts.length) {
        var mi = incInsts[0];
        st.balances.push({ id: st.next_id++, instrument_id: mi.provider_key, account_id: accs[2].id, snapshot_date: addDaysIso(todayIso(), -10), balance: 20000, flow_amount: 20000, is_demo: true });
        st.balances.push({ id: st.next_id++, instrument_id: mi.provider_key, account_id: accs[2].id, snapshot_date: addDaysIso(todayIso(), -1), balance: 20035, flow_amount: 0, is_demo: true });
      }
      st.quotas.push(
        { id: st.next_id++, instrument_id: instA.provider_key, channel: "微众银行", status: "available", quota_amount: null, raw_text: "页面显示今日有额度（演示）", captured_at: Domain.nowLocalIso(), source: "manual", ttl_minutes: 240, note: "演示", is_demo: true },
        { id: st.next_id++, instrument_id: instA.provider_key, channel: "招商银行", status: "limited", quota_amount: 5000, raw_text: "历史快照剩余 5000 元（演示）", captured_at: new Date(Date.now() - 5 * 3600 * 1000).toISOString(), source: "manual", ttl_minutes: 30, note: "演示", is_demo: true }
      );
      st.rules.push({ id: st.next_id++, name: "演示：份额收益阈值观察", metric: "wanshou", operator: "lt", threshold: 0.21, instrument_id: incInsts.length ? incInsts[0].provider_key : null, cooldown_minutes: 120, enabled: true, is_demo: true });
      this._saveLocal();
      return Promise.resolve({ ok: true, message: "已载入浏览器本地演示账本（只存在此浏览器，可随时清除）" });
    },
    clearDemo: function () {
      if (this.mode === "live") return this._req("POST", "api/demo/clear");
      // 只清理显式 is_demo=true 的条目，绝不靠金额/日期猜测用户数据
      this.state.transactions = this.state.transactions.filter(function (t) { return !t.is_demo; });
      this.state.balances = (this.state.balances || []).filter(function (b) { return !b.is_demo; });
      this.state.quotas = this.state.quotas.filter(function (q) { return !q.is_demo; });
      this.state.rules = this.state.rules.filter(function (r) { return !r.is_demo; });
      this._saveLocal();
      return Promise.resolve({ ok: true, message: "已清除演示数据，你的真实账本保持不变" });
    },

    getSettings: function () {
      if (this.mode === "live") return this._req("GET", "api/settings");
      return Promise.resolve(Object.assign({ notify_channel: "inapp", smtp_pass: "" }, this.state.settings));
    },
    saveSettings: function (obj) {
      if (this.mode === "live") return this._req("PUT", "api/settings", obj);
      this.state.settings = Object.assign({}, this.state.settings, obj);
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
    testNotify: function () {
      if (this.mode === "live") return this._req("POST", "api/settings/test-notify");
      return Promise.resolve({ ok: true, message: "已写入本页站内消息（静态模式提醒规则保存在当前浏览器，打开页面时可检查触发）" });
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
      if (unitNav) {
        this.state.custom_navs[instKey] = this.state.custom_navs[instKey] || {};
        this.state.custom_navs[instKey][date] = Number(unitNav);
      }
      if (wanshou !== null && wanshou !== undefined && wanshou !== "") {
        this.state.custom_incomes[instKey] = this.state.custom_incomes[instKey] || {};
        this.state.custom_incomes[instKey][date] = { wanshou: Number(wanshou), yield7d_pct: yield7d !== null && yield7d !== "" ? Number(yield7d) : null };
      }
      this._saveLocal();
      return Promise.resolve({ ok: true });
    },
  };

  root.NavApi = Api;
})(window);
