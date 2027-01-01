/* NavPulse 主应用（Vue 3 全局构建，字符串模板编译，双模式统一逻辑） */
(function () {
  "use strict";
  var Vue = window.Vue;
  var Api = window.NavApi;
  var Domain = window.NavDomain;
  var M = window.NavMotion || {};

  var { createApp, ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick, provide, inject } = Vue;

  function safeCall(name, ...args) {
    try { return typeof M[name] === "function" ? M[name](...args) : undefined; } catch (e) { return undefined; }
  }
  function fmtNum(v, d) {
    if (v === null || v === undefined || v === "" || isNaN(Number(v))) return "--";
    return Number(v).toLocaleString("zh-CN", { minimumFractionDigits: d === undefined ? 2 : d, maximumFractionDigits: d === undefined ? 2 : d });
  }
  function fmtPct(v, digits) {
    if (v === null || v === undefined || v === "" || isNaN(Number(v))) return "--";
    var n = Number(v);
    return (n > 0 ? "+" : "") + n.toFixed(digits === undefined ? 2 : digits) + "%";
  }
  function todayIso() { return Domain.todayIso(); }
  function addDays(iso, n) { return Domain.fromDayNum(Domain.dparse(iso) + n); }
  function downloadText(filename, text, mime) {
    var blob = new Blob([text], { type: (mime || "text/plain") + ";charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 200);
  }
  function humanSecondsAgo(isoStr) {
    if (!isoStr) return "尚无记录";
    return String(isoStr).replace("T", " ").slice(0, 16);
  }

  var ICONS = {
    overview: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/></svg>',
    ledger: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M5 4h14v16H5z"/><path d="M9 8h6M9 12h6M9 16h4"/></svg>',
    products: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/></svg>',
    quota: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 3v3M12 18v3M3 12h3M18 12h3"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/></svg>',
    signals: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17l5-5 4 3 7-8"/><path d="M15 7h5v5"/></svg>',
    tools: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M19 12a7 7 0 0 0-.1-1.2l2-1.5-2-3.4-2.3 1a7 7 0 0 0-2-1.2L14.2 3h-4l-.4 2.7a7 7 0 0 0-2 1.2l-2.3-1-2 3.4 2 1.5A7 7 0 0 0 5 12c0 .4 0 .8.1 1.2l-2 1.5 2 3.4 2.3-1a7 7 0 0 0 2 1.2l.4 2.7h4l.4-2.7a7 7 0 0 0 2-1.2l2.3 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2z"/></svg>',
    eye: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    bell: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/></svg>',
    refresh: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2 6"/><path d="M20 5v6h-6"/></svg>',
    star: '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.2 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/></svg>',
    close: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg>',
    sun: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
    moon: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a7 7 0 1 0 10.5 10.5z"/></svg>',
  };

  var ASSET_LABELS = {
    bank_wealth: "银行理财", money_fund: "货币/货基", fund: "公募基金", etf: "场内ETF",
    stock: "股票", reverse_repo: "逆回购", fixed_deposit: "定期/封闭", demand_deposit: "活期现金", custom_nav: "净值产品",
  };
  var METRIC_LABELS = {
    wanshou: "当日万份收益（元）", yield7d_pct: "7 日年化（%）", wanshou_avg7_chg_pct: "万份收益周均动量（%）",
    zero_days_7d: "近 7 个披露点挂0天数", zero_days_month: "本月挂0天数", nav_change_pct: "最新净值日涨跌（%）",
    drawdown_60d_pct: "近 60 点最大回撤（%）", nav_stale_days: "净值未更新自然日数", holding_pnl_pct: "持仓浮动收益率（%）",
    quota_status_ok: "渠道额度变为可买", quota_amount_gte: "渠道剩余额度金额（元）", maturity_days: "距记录到期日自然天数",
  };
  var OP_LABELS = { gt: "高于", gte: "达到或高于", lt: "低于", lte: "低于或等于", eq: "等于/变为" };
  var STATUS_OPTS = [
    { value: "ample", label: "额度充足" }, { value: "available", label: "有额度" },
    { value: "limited", label: "额度紧张/限购" }, { value: "sold_out", label: "已售罄" },
    { value: "closed", label: "暂停/未开放" }, { value: "unknown", label: "状态未知" },
  ];

  /* ==================== 通用子组件 ==================== */

  var AnimNumber = {
    props: { value: { type: Number, default: 0 }, decimals: { type: Number, default: 2 }, prefix: { type: String, default: "" }, suffix: { type: String, default: "" }, isMoney: { type: Boolean, default: false } },
    template: '<span ref="el" class="num anim-number">{{ text }}</span>',
    setup(props) {
      var el = ref(null);
      var hide = inject("hideAmounts", ref(false));
      function format(v) {
        if (props.isMoney && hide.value) return "••••";
        var base = Number.isFinite(v) ? fmtNum(v, props.decimals) : "--";
        return props.prefix + base + props.suffix;
      }
      var text = ref(format(Number(props.value)));
      var initialized = false;
      watch(function () { return [props.value, hide.value, props.decimals, props.prefix, props.suffix]; }, function (arr, oldArr) {
        var nv = Number(arr[0]) || 0, ov = oldArr && oldArr[0] !== undefined ? (Number(oldArr[0]) || 0) : nv;
        if (!initialized) { initialized = true; text.value = format(nv); return; }
        if (props.isMoney && hide.value) {
          if (el.value && typeof el.value._cancelRaf === "function") el.value._cancelRaf();
          text.value = "••••";
          if (el.value) el.value.textContent = "••••";
          return;
        }
        if (el.value && Math.abs(nv - ov) > 1e-9 && safeCall("animateNumber", el.value, ov, nv, { format: format })) {
          text.value = format(nv); // animateNumber 驱动 textContent，同步兜底 text ref 保证隐藏时一致
        } else {
          text.value = format(nv);
        }
      });
      return { el: el, text: text };
    },
  };

  var VChart = {
    props: { option: { type: Object, required: true }, height: { type: [String, Number], default: 280 } },
    template: '<div ref="box" class="vchart-box" :style="{ height: typeof height === \'number\' ? height + \'px\' : height, width: \'100%\' }"></div>',
    setup(props) {
      var box = ref(null), chart = null, ro = null, raf = 0;
      var themeRef = inject("theme", ref("light"));
      var hideAmountsRef = inject("hideAmounts", ref(false));
      function baseColors() {
        var dark = themeRef.value === "dark";
        var cs = document.documentElement.dataset.colorScheme || "cn";
        var up = cs === "us" ? "#2AA876" : "#C8372D", down = cs === "us" ? "#C8372D" : "#1D8A63";
        return {
          text: dark ? "#B7C0CE" : "#5E6673", line: dark ? "rgba(255,255,255,0.08)" : "rgba(20,30,50,0.08)",
          tooltipBg: dark ? "#1D232E" : "#FFFFFF", tooltipText: dark ? "#F2F4F8" : "#1D1D1F",
          up: up, down: down,
          palette: [dark ? "#5B8DEF" : "#2C4B75", "#D98A2B", "#3C9A78", "#8E6AD8", "#C8372D", "#6C7A89"],
        };
      }
      function render() {
        if (!box.value || !window.echarts) return;
        if (!chart) chart = window.echarts.init(box.value, null, { renderer: "canvas" });
        var bc = baseColors();
        var opt = Object.assign({
          animation: true, animationDuration: 340, animationDurationUpdate: 260,
          animationEasing: "cubicOut", animationEasingUpdate: "cubicOut",
          textStyle: { fontFamily: '-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif', color: bc.text },
          color: bc.palette,
          tooltip: Object.assign({ backgroundColor: bc.tooltipBg, borderWidth: 0, textStyle: { color: bc.tooltipText, fontSize: 12 } }, props.option.tooltip || {}),
        }, props.option);
        function normAxis(ax, isY) {
          if (!ax) return ax;
          var a = Object.assign({}, ax);
          a.axisLabel = Object.assign({ color: bc.text }, ax.axisLabel || {});
          a.nameTextStyle = Object.assign({ color: bc.text }, ax.nameTextStyle || {});
          a.axisLine = Object.assign({ lineStyle: { color: bc.line } }, ax.axisLine || {});
          if (ax.axisLine && ax.axisLine.lineStyle) a.axisLine.lineStyle = Object.assign({ color: bc.line }, ax.axisLine.lineStyle);
          if (isY) {
            a.splitLine = Object.assign({ lineStyle: { color: bc.line } }, ax.splitLine || {});
            if (ax.splitLine && ax.splitLine.lineStyle) a.splitLine.lineStyle = Object.assign({ color: bc.line }, ax.splitLine.lineStyle);
          }
          return a;
        }
        if (props.option.xAxis) opt.xAxis = Array.isArray(props.option.xAxis) ? props.option.xAxis.map(function (a) { return normAxis(a, false); }) : normAxis(props.option.xAxis, false);
        if (props.option.yAxis) opt.yAxis = Array.isArray(props.option.yAxis) ? props.option.yAxis.map(function (a) { return normAxis(a, true); }) : normAxis(props.option.yAxis, true);
        opt.legend = props.option.legend ? Object.assign({}, props.option.legend, { textStyle: Object.assign({ color: bc.text }, props.option.legend.textStyle || {}) }) : opt.legend;
        if (hideAmountsRef.value) {
          var bt = Array.isArray(opt.tooltip) ? (opt.tooltip[0] || {}) : (opt.tooltip || {});
          opt.tooltip = Object.assign({}, bt, {
            formatter: function (params) {
              var arr = Array.isArray(params) ? params : [params];
              var t = arr.length && arr[0] && arr[0].axisValue !== undefined ? String(arr[0].axisValue) : (arr.length && arr[0] && arr[0].name !== undefined ? String(arr[0].name) : "");
              return (t ? t + "<br/>" : "") + "••••";
            },
          });
        }
        chart.setOption(opt, true);
      }
      onMounted(function () {
        render();
        if (window.ResizeObserver && box.value) {
          ro = new ResizeObserver(function () {
            cancelAnimationFrame(raf);
            raf = requestAnimationFrame(function () { if (chart) chart.resize(); });
          });
          ro.observe(box.value);
        }
      });
      watch(function () { return props.option; }, function () { render(); }, { deep: true });
      watch([themeRef, hideAmountsRef], function () { nextTick(render); });
      onBeforeUnmount(function () {
        if (ro) ro.disconnect();
        cancelAnimationFrame(raf);
        if (chart) { chart.dispose(); chart = null; }
      });
      return { box: box };
    },
  };

  /* ==================== 主应用 ==================== */

  var App = {
    components: { AnimNumber: AnimNumber, VChart: VChart },
    setup() {
      var ready = ref(false), bootError = ref("");
      var mode = ref("live");
      var view = ref("overview");
      var theme = ref(localStorage.getItem("navpulse_theme") || "light");
      var colorScheme = ref(localStorage.getItem("navpulse_scheme") || "cn");
      var hideAmounts = ref(localStorage.getItem("navpulse_hide") === "1");
      provide("hideAmounts", hideAmounts);
      provide("theme", theme);
      var menuOpen = ref("");
      var needToken = ref(false), tokenInput = ref("");

      var navItems = [
        { key: "overview", label: "总览", short: "总览", icon: ICONS.overview },
        { key: "ledger", label: "持仓账本", short: "持仓", icon: ICONS.ledger },
        { key: "products", label: "选品与对比", short: "选品对比", icon: ICONS.products },
        { key: "quota", label: "额度监控", short: "额度", icon: ICONS.quota },
        { key: "signals", label: "信号与提醒", short: "提醒", icon: ICONS.signals },
        { key: "tools", label: "工具与数据", short: "工具", icon: ICONS.tools },
      ];
      var viewTitles = {
        overview: ["资产与收益总览", "你的跨平台持仓全景、收益归属日历与最新条件信号"],
        ledger: ["持仓账本", "份额与在途分开记，系统替你跟踪确认、口径与对账"],
        products: ["选品与换品对比台", "建行/工行/招行/中银在售理财的万份收益与净值并列筛选、多产品并排对比"],
        quota: ["渠道额度监控", "额度快照按渠道记录并计时；过期快照永不触发“有额度”提醒"],
        signals: ["条件信号、提醒与区间复盘", "只呈现客观事实与阈值条件，买卖决策留给你"],
        tools: ["工具箱、数据与备份", "收益速算、来源健康度、导入导出与免费公开部署"],
      };

      // 应用主题与涨跌配色立即生效
      function applyTheme() {
        document.documentElement.dataset.theme = theme.value;
        document.documentElement.dataset.colorScheme = colorScheme.value;
        try {
          localStorage.setItem("navpulse_theme", theme.value);
          localStorage.setItem("navpulse_scheme", colorScheme.value);
          localStorage.setItem("navpulse_hide", hideAmounts.value ? "1" : "0");
        } catch (e) {}
      }
      applyTheme();
      watch([theme, colorScheme, hideAmounts], applyTheme);
      var pickerViewHook = true; // 选品页进入时按需懒加载银行精选池（见下方 watch view）

      function toggleTheme(ev) { theme.value = theme.value === "dark" ? "light" : "dark"; if (ev && ev.currentTarget) safeCall("pulseOnce", ev.currentTarget, "pop-once", 280); }
      function toggleColorScheme() { colorScheme.value = colorScheme.value === "cn" ? "us" : "cn"; pushToast("info", colorScheme.value === "cn" ? "已切换为中国习惯：红涨绿跌" : "已切换为欧美习惯：绿涨红跌"); }
      function toggleHideAmounts() { hideAmounts.value = !hideAmounts.value; }

      /* ---------- Toast 与撤销（悬停暂停倒计时） ---------- */
      var toasts = ref([]);
      function dismissToast(id) { toasts.value = toasts.value.filter(function (t) { return t.id !== id; }); }
      function pushToast(type, text, opts) {
        opts = opts || {};
        var id = Date.now() + Math.random();
        var life = opts.life || (opts.actionLabel ? 7000 : (type === "error" ? 5200 : 3200));
        var item = reactive({
          id: id, type: type, text: text, life: life, remaining: life, startedAt: Date.now(),
          actionLabel: opts.actionLabel || "", actionFn: opts.onAction || null, timer: null,
        });
        function arm(ms) {
          item.remaining = ms; item.startedAt = Date.now();
          item.timer = setTimeout(function () { dismissToast(id); }, ms);
        }
        item.arm = arm;
        item.pause = function () { clearTimeout(item.timer); item.remaining = Math.max(400, item.remaining - (Date.now() - item.startedAt)); };
        item.resume = function () { arm(item.remaining); };
        toasts.value.push(item);
        if (toasts.value.length > 4) {
          var oldest = toasts.value.shift();
          if (oldest && oldest.timer) clearTimeout(oldest.timer);
        }
        arm(life);
        return item;
      }
      async function runToastAction(t) {
        var fn = t.actionFn;
        dismissToast(t.id);
        if (fn) { try { await fn(); } catch (e) { pushToast("error", "撤销失败：" + e.message); } }
      }

      /* ---------- 核心数据状态 ---------- */
      var ov = ref({ totals: {}, positions: [], series: [], by_asset_type: [], by_channel: [], watchlist_metrics: [], quotas_enriched: [], transactions: [], accounts: [] });
      var instruments = ref([]);
      var rules = ref([]);
      var alerts = ref([]);
      var signalsData = ref({ signals: [], thermometers: [], estimate_accuracy: [] });
      var repoRates = ref({ items: [], as_of: "" });
      var logs = ref([]);
      var settings = ref({ notify_channel: "inapp" });
      var _settingsLoaded = false;
      var overviewLoading = ref(false), syncing = ref(false), lastRefreshAt = ref("");
      var periodPreset = ref("30");
      var overviewError = ref("");
      var searchBannerToken = ref("");

      function periodRange() {
        var anchor = todayIso(), start;
        if (periodPreset.value === "7") start = addDays(anchor, -6);
        else if (periodPreset.value === "90") start = addDays(anchor, -89);
        else if (periodPreset.value === "month") start = anchor.slice(0, 8) + "01";
        else if (periodPreset.value === "year") start = anchor.slice(0, 4) + "-01-01";
        else start = addDays(anchor, -29);
        return { start: start, anchor: anchor };
      }

      async function loadAll(silent) {
        if (!silent) overviewLoading.value = true;
        overviewError.value = "";
        try {
          var range = periodRange();
          var results = await Promise.all([
            Api.getOverview(range.start, range.anchor),
            Api.listInstruments(), Api.listRules(), Api.listAlerts(), Api.getSignals(),
          ]);
          ov.value = results[0] || ov.value;
          instruments.value = results[1] || [];
          rules.value = results[2] || [];
          alerts.value = results[3] || [];
          signalsData.value = results[4] || signalsData.value;
          lastRefreshAt.value = new Date().toLocaleTimeString("zh-CN", { hour12: false });
          if (!_settingsLoaded) {
            try {
              var s = await Api.getSettings();
              if (s) Object.assign(settings.value, s);
              _settingsLoaded = true;
            } catch (e) {}
          }
          if (Api.mode === "live") {
            try { repoRates.value = await Api.repoRates(false); } catch (e) {}
          } else if (Api.snapshot && Api.snapshot.repo_rates) {
            repoRates.value = Api.snapshot.repo_rates;
          }
          loadCalendar(true);
        } catch (e) {
          if (e && e.code === 401) { needToken.value = true; }
          if (!silent) { overviewError.value = e.message || String(e); pushToast("error", "加载数据失败：" + (e.message || e)); }
        } finally {
          overviewLoading.value = false;
        }
      }

      function setPeriod(k) { periodPreset.value = k; loadAll(false); }

      /* ---------- 收益日历（独立月份数据切片，不影响上方 KPI 区间） ---------- */
      var calMonth = ref(todayIso().slice(0, 7));
      var calMap = ref({}), calPositions = ref([]), calLoading = ref(false), calSelectedDay = ref("");
      async function loadCalendar(keepSelection) {
        calLoading.value = true;
        try {
          var y = Number(calMonth.value.slice(0, 4)), m = Number(calMonth.value.slice(5, 7));
          var first = new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10);
          var last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
          if (last > todayIso()) last = todayIso();
          var data = await Api.getOverview(first, last);
          var mp = {};
          (data.series || []).forEach(function (s) { mp[s.date] = s.gain; });
          calMap.value = mp;
          calPositions.value = data.positions || [];
          if (!keepSelection || !Object.prototype.hasOwnProperty.call(calMap.value, calSelectedDay.value)) calSelectedDay.value = "";
        } catch (e) { /* 静默保留旧月份 */ } finally { calLoading.value = false; }
      }
      function shiftMonth(step) {
        var y = Number(calMonth.value.slice(0, 4)), m = Number(calMonth.value.slice(5, 7));
        var d = new Date(Date.UTC(y, m - 1 + step, 1));
        calMonth.value = d.toISOString().slice(0, 7);
        calSelectedDay.value = "";
        loadCalendar(false);
      }
      var calendarCells = computed(function () {
        var y = Number(calMonth.value.slice(0, 4)), m = Number(calMonth.value.slice(5, 7));
        var firstDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // 周一开头
        var daysCount = new Date(Date.UTC(y, m, 0)).getUTCDate();
        var vals = Object.values(calMap.value).map(Number).filter(function (v) { return v !== 0; });
        var maxAbs = vals.length ? Math.max.apply(null, vals.map(Math.abs)) : 1;
        var cells = [];
        for (var i = 0; i < firstDow; i++) cells.push({ blank: true, key: "b" + i });
        for (var d = 1; d <= daysCount; d++) {
          var ds = calMonth.value + "-" + String(d).padStart(2, "0");
          var has = Object.prototype.hasOwnProperty.call(calMap.value, ds);
          var v = Number(calMap.value[ds] || 0), cls = "lv-zero";
          if (has && Math.abs(v) > 0.005 && maxAbs > 0) {
            var ratio = Math.abs(v) / maxAbs, lvl = ratio > 0.66 ? 3 : (ratio > 0.33 ? 2 : 1);
            cls = (v > 0 ? "lv-pos-" : "lv-neg-") + lvl;
          }
          cells.push({ blank: false, date: ds, day: d, gain: has ? v : null, has: has, cls: cls, future: ds > todayIso() });
        }
        return cells;
      });
      var selectedDayItems = computed(function () {
        if (!calSelectedDay.value) return [];
        return calPositions.value.map(function (p) {
          var s = (p.series || []).find(function (x) { return x.date === calSelectedDay.value; });
          return s ? { name: p.name, account_name: p.account_name, gain: s.gain } : null;
        }).filter(Boolean);
      });

      /* ---------- 图表配置（统一曲线与主题色） ---------- */
      function paletteColors() {
        var cs = colorScheme.value;
        return {
          pos: cs === "cn" ? "#C8372D" : "#1D8A63",
          neg: cs === "cn" ? "#1D8A63" : "#C8372D",
          main: theme.value === "dark" ? "#6E9BF5" : "#2C4B75",
          amber: "#D98A2B",
        };
      }
      var trendChartOption = computed(function () {
        var s = ov.value.series || [], c = paletteColors();
        return {
          grid: { left: 12, right: 16, top: 34, bottom: 26, containLabel: true },
          legend: { data: ["累计区间收益", "持仓市值"], right: 0, top: 0, textStyle: { fontSize: 11 } },
          tooltip: { trigger: "axis" },
          xAxis: { type: "category", boundaryGap: false, data: s.map(function (x) { return x.date.slice(5); }) },
          yAxis: [{ type: "value", scale: true, name: "收益(元)", nameTextStyle: { fontSize: 10 } }, { type: "value", scale: true, name: "市值", nameTextStyle: { fontSize: 10 }, splitLine: { show: false } }],
          series: [
            { name: "累计区间收益", type: "line", smooth: 0.3, showSymbol: false, yAxisIndex: 0, lineStyle: { width: 2.4, color: c.main }, itemStyle: { color: c.main }, areaStyle: { opacity: 0.09, color: c.main }, data: s.map(function (x) { return x.cum_gain; }) },
            { name: "持仓市值", type: "line", smooth: 0.3, showSymbol: false, yAxisIndex: 1, lineStyle: { width: 1.5, type: "dashed", color: c.amber }, itemStyle: { color: c.amber }, data: s.map(function (x) { return x.mv; }) },
          ],
        };
      });
      var allocChartOption = computed(function () {
        var arr = ov.value.by_asset_type || [];
        return {
          tooltip: { trigger: "item", formatter: "{b}<br/>¥{c}（{d}%）" },
          legend: { bottom: 0, type: "scroll", textStyle: { fontSize: 11 } },
          series: [{
            type: "pie", radius: ["52%", "74%"], center: ["50%", "45%"],
            itemStyle: { borderRadius: 8, borderWidth: 3, borderColor: theme.value === "dark" ? "#171B22" : "#FFFFFF" },
            label: { show: false },
            data: arr.map(function (x) { return { name: ASSET_LABELS[x.key] || x.key, value: x.market_value }; }),
          }],
        };
      });

      /* ---------- 新手引导：按真实状态自动完成，可关闭 ---------- */
      var guideDismissed = ref(localStorage.getItem("navpulse_guide_off") === "1");
      var guideSteps = computed(function () {
        return [
          { text: "粘贴代码添加自选", done: (ov.value.watchlist_metrics || []).length > 0 || (ov.value.positions || []).length > 0, view: "products" },
          { text: "记下第一笔或导入 CSV", done: (ov.value.positions || []).length > 0 || (ov.value.transactions || []).length > 0, view: "ledger" },
          { text: "设一个额度监控或提醒", done: rules.value.length > 0 || (ov.value.quotas_enriched || []).length > 0, view: "quota" },
        ];
      });
      var allGuideDone = computed(function () { return guideSteps.value.every(function (s) { return s.done; }); });
      watch(allGuideDone, function (v) {
        if (v && !guideDismissed.value) {
          setTimeout(function () { guideDismissed.value = true; try { localStorage.setItem("navpulse_guide_off", "1"); } catch (e) {} pushToast("ok", "三步上手已完成，引导条已自动收起。一切就绪！"); }, 700);
        }
      });
      function dismissGuide() { guideDismissed.value = true; try { localStorage.setItem("navpulse_guide_off", "1"); } catch (e) {} }

      /* ---------- 全局轻量动作 ---------- */
      async function doSyncAll() {
        if (syncing.value) return;
        syncing.value = true;
        try {
          if (Api.mode === "live") {
            var r = await Api.syncWatchlist();
            var s = r.sync || {};
            var fOk = s.funds ? s.funds.succeeded : 0, bOk = s["bank_wealth"] ? s["bank_wealth"].succeeded : 0;
            pushToast("ok", "自选同步完成：基金成功 " + fOk + " 只、银行理财成功 " + bOk + " 只" + (r.alerts && r.alerts.created ? "，新触发 " + r.alerts.created + " 条提醒" : ""));
          } else {
            var sr = await Api.syncWatchlist();
            pushToast("info", (sr && sr.message) || ("已重新读取公开快照（快照更新时间为 " + ((Api.snapshot || {}).generated_at || "--") + "）"));
          }
          await loadAll(true);
        } catch (e) { pushToast("error", "同步未完成：" + e.message); } finally { syncing.value = false; }
      }

      function saveToken() {
        Api.setToken(tokenInput.value.trim());
        needToken.value = false; tokenInput.value = "";
        loadAll(false);
      }

      /* ---------- 视图与键盘 ---------- */
      function go(v) {
        menuOpen.value = "";
        if (view.value === v) return;
        view.value = v;
        try { history.replaceState(null, "", "#/" + v); } catch (e) {}
        if (v === "products" && typeof picker !== "undefined" && !picker.poolLoaded) {
          loadBankPool();
          if (picker.channel === "ccb") loadCcbCatalog();
        }
      }
      function syncHash() {
        var h = (location.hash || "").replace(/^#\/?/, "");
        if (navItems.some(function (n) { return n.key === h; })) view.value = h;
      }
      function onKeydown(e) {
        if (e.key === "Escape") {
          if (menuOpen.value) { menuOpen.value = ""; return; }
          if (modal.type) { if (!modal.busy) closeModal(); return; }
          if (drawer.type) closeDrawer();
        }
      }

      /* ---------- 顶栏全局快速添加框（不中断当前页） ---------- */
      var quickQuery = ref(""), quickResults = ref([]), quickSearching = ref(false), quickOpen = ref(false), addingKey = ref("");
      var _quickTimer = null;
      watch(quickQuery, function (q) {
        clearTimeout(_quickTimer);
        if (!q || !q.trim()) { quickResults.value = []; return; }
        _quickTimer = setTimeout(async function () {
          quickSearching.value = true;
          try {
            var r = await Api.searchUnified(q.trim());
            quickResults.value = r.items || [];
            quickOpen.value = true;
          } catch (e) { /* 输入过程不弹错误打断 */ } finally { quickSearching.value = false; }
        }, 280);
      });

      async function quickAddFromItem(item) {
        var q = item.fund_code || item.share_code || item.code_label || item.title;
        addingKey.value = q;
        try {
          var r = await Api.quickAdd(q, "", item.provider_key || undefined);
          if (r.ok) {
            pushToast("ok", r.message || "已添加并同步", { actionLabel: "记一笔", onAction: function () { return openTxModalByKey(r.added && r.added.provider_key); } });
            await loadAll(true);
            return true;
          }
          pushToast("error", r.reason || "自动匹配未成功", { life: 6000 });
          return false;
        } catch (e) { pushToast("error", "添加失败：" + e.message); return false; } finally { addingKey.value = ""; }
      }
      async function quickAddFromTopBar(it) {
        var ok = await quickAddFromItem(it);
        if (ok) { quickQuery.value = ""; quickOpen.value = false; }
        return ok;
      }
      function submitQuickBar() {
        var q = quickQuery.value.trim();
        if (!q) return;
        openAddModal(q);
      }

      /* ---------- 弹窗与抽屉统一状态 ---------- */
      var modal = reactive({ type: null, busy: false, error: "" });
      var drawer = reactive({ type: null, busy: false, data: null, title: "" });
      function closeModal(force) {
        if (force === true || !modal.busy) { modal.type = null; modal.error = ""; menuOpen.value = ""; }
      }
      function closeDrawer() { drawer.type = null; drawer.data = null; }

      /* ---------- 统一产品搜索与添加弹窗（也支持一键开始额度监控） ---------- */
      var addState = reactive({ q: "", items: [], searching: false, hint: "", filter: "all", forQuota: false, manualOpen: false, manualName: "", manualCode: "", manualKind: "bank_wealth_nav", manualChannel: "", manualError: "" });
      var _addTimer = null;
      watch(function () { return addState.q; }, function (q) {
        clearTimeout(_addTimer);
        if (!q || !q.trim()) { addState.items = []; addState.hint = ""; return; }
        _addTimer = setTimeout(async function () {
          addState.searching = true;
          try {
            var r = await Api.searchUnified(q.trim());
            addState.items = r.items || [];
            addState.hint = r.hint || "";
          } catch (e) { addState.hint = e.message; } finally { addState.searching = false; }
        }, 260);
      });
      var filteredAddItems = computed(function () {
        if (addState.filter === "all") return addState.items;
        if (addState.filter === "fund") return addState.items.filter(function (i) { return i.candidate_type === "fund"; });
        if (addState.filter === "bank_wealth") return addState.items.filter(function (i) { return i.candidate_type === "bank_wealth"; });
        return addState.items.filter(function (i) { return i.candidate_type === "market"; });
      });

      function openAddModal(prefill, forQuota) {
        addState.q = prefill || "";
        addState.items = []; addState.hint = ""; addState.filter = "all";
        addState.forQuota = !!forQuota; addState.manualOpen = false;
        addState.manualName = ""; addState.manualCode = ""; addState.manualKind = "bank_wealth_nav"; addState.manualChannel = ""; addState.manualError = "";
        modal.type = "addProduct"; modal.error = ""; modal.busy = false;
      }

      async function addCandidate(item) {
        var q = item.fund_code || item.share_code || item.secid || item.code_label || item.title;
        item._adding = true;
        try {
          var r = await Api.quickAdd(q, addState.manualChannel || "", item.provider_key || undefined);
          if (!r.ok) { pushToast("error", r.reason || "暂时未能自动同步该产品"); return false; }
          item.added_ok = true;
          if (addState.forQuota && r.added) {
            var ref = Api.mode === "live" ? (r.added.db_id || r.added.id || r.added.instrument_id || r.added.provider_key) : (r.added.provider_key || Api.refOf(r.added));
            if (ref !== undefined && ref !== null && ref !== "") await Api.updateInstrument(ref, { monitor_quota: true });
          }
          pushToast("ok", r.message || "已添加", { actionLabel: "记一笔", onAction: function () { return openTxModalByKey(r.added && r.added.provider_key); } });
          await loadAll(true);
          return true;
        } catch (e) { pushToast("error", e.message); return false; } finally { item._adding = false; }
      }

      async function manualAddProduct() {
        if (!addState.manualName.trim()) { modal.error = "请填写产品名称（按银行 App 里的名称抄即可）"; addState.manualError = modal.error; return; }
        modal.busy = true; modal.error = ""; addState.manualError = "";
        try {
          var mapKind = {
            bank_wealth_nav: { asset_type: "bank_wealth", unit_kind: "nav", provider: "manual" },
            money: { asset_type: "money_fund", unit_kind: "income", provider: "manual" },
            fixed: { asset_type: "fixed_deposit", unit_kind: "balance", provider: "manual" },
            fund: { asset_type: "fund", unit_kind: "nav", provider: "manual" },
          };
          var m = mapKind[addState.manualKind] || mapKind.bank_wealth_nav;
          var p = { name: addState.manualName.trim(), channel_org: addState.manualChannel.trim(), watchlisted: true, unit_kind: m.unit_kind, asset_type: m.asset_type, provider: m.provider, share_code: addState.manualCode.trim() };
          if (m.asset_type === "fund" && /^\d{6}$/.test(addState.manualCode.trim())) p.fund_code = addState.manualCode.trim();
          await Api.addInstrument(p);
          pushToast("ok", "已创建「" + addState.manualName.trim() + "」，可继续记一笔或补录历史净值");
          modal.busy = false; closeModal(true);
          await loadAll(true);
        } catch (e) { modal.error = e.message; addState.manualError = e.message; modal.busy = false; }
      }

      /* ---------- 记一笔弹窗（自动识别类型、互算、自动确认规则） ---------- */
      var txForm = reactive({
        instrument: null, instQuery: "", instResults: [], instSearching: false,
        side: "BUY", channel_org: "", account_id: null, order_date: todayIso(), amount: "", shares: "", nav: "", fee: "", feeTouched: false,
        confirmedMode: "pending", is_transfer: false, after_cutoff_override: null, note: "",
      });
      var _txInstTimer = null;
      watch(function () { return txForm.instQuery; }, function (q) {
        if (modal.type !== "tx" || (txForm.instrument && txForm.instrument.name === q)) { txForm.instResults = []; return; }
        clearTimeout(_txInstTimer);
        if (!q || !q.trim()) { txForm.instResults = []; return; }
        _txInstTimer = setTimeout(async function () {
          txForm.instSearching = true;
          try {
            var r = await Api.searchUnified(q.trim());
            txForm.instResults = r.items || [];
          } catch (e) { txForm.instResults = []; } finally { txForm.instSearching = false; }
        }, 250);
      });

      var selectedPositionForTx = computed(function () {
        if (!txForm.instrument) return null;
        var t = txForm.instrument;
        var refs = [t.provider_key, t.id, t.db_id, t.instrument_id, Api.refOf(t)].filter(function (x) { return x !== undefined && x !== null && x !== ""; }).map(String);
        var cands = (ov.value.positions || []).filter(function (p) {
          return refs.indexOf(String(p.instrument_id)) >= 0 || (p.instrument_key !== undefined && refs.indexOf(String(p.instrument_key)) >= 0);
        });
        if (!cands.length) return null;
        if (txForm.account_id !== null && txForm.account_id !== undefined && txForm.account_id !== "") {
          return cands.find(function (p) { return Number(p.account_id) === Number(txForm.account_id); }) || null;
        }
        if (txForm.channel_org) {
          var byCh = cands.find(function (p) { return (p.channel_org || "") === txForm.channel_org; });
          if (byCh) return byCh;
        }
        return cands[0];
      });
      var txIsBalance = computed(function () { return txForm.instrument ? Domain.isBalanceBased(txForm.instrument) : false; });
      var txExpectedDate = computed(function () {
        if (!txForm.instrument) return "--";
        var ct = Number(txForm.instrument.confirm_t || 1);
        var after = txForm.after_cutoff_override !== null ? txForm.after_cutoff_override : (txForm.order_date === todayIso() && new Date().getHours() >= 15);
        return Domain.addTradingDays(txForm.order_date, ct + (after ? 1 : 0));
      });
      var txAfterCutoffAuto = computed(function () { return txForm.after_cutoff_override !== null ? txForm.after_cutoff_override : (txForm.order_date === todayIso() && new Date().getHours() >= 15); });

      function defaultFeeFor(inst, channel) {
        try {
          var saved = JSON.parse(localStorage.getItem("navpulse_last_fee") || "null");
          if (saved && saved.key === ((inst && inst.fund_code) || (channel || ""))) return saved.fee;
        } catch (e) {}
        if (inst && inst.fund_code && inst.unit_kind === "nav") return "7.50"; // 1万元约 0.075% 示例默认值，可改，旁边有提示
        return "0";
      }

      function openTxModalFor(instOrPos, side) {
        var inst = null, accId = null;
        var isPos = instOrPos && instOrPos.instrument_id !== undefined && instOrPos.account_id !== undefined && instOrPos.market_value !== undefined;
        if (isPos) {
          accId = instOrPos.account_id !== null && instOrPos.account_id !== undefined ? Number(instOrPos.account_id) : null;
          inst = instruments.value.find(function (i) {
            return i.provider_key === instOrPos.instrument_id || String(i.provider_key) === String(instOrPos.instrument_id) || i.id === instOrPos.db_id || (instOrPos.db_id && i.id === instOrPos.instrument_id);
          }) || {
            id: instOrPos.db_id || instOrPos.instrument_id, provider_key: instOrPos.instrument_id, name: instOrPos.name, unit_kind: instOrPos.unit_kind || "nav",
            asset_type: instOrPos.asset_type, confirm_t: 1, channel_org: instOrPos.channel_org, share_code: instOrPos.share_code, fund_code: instOrPos.fund_code,
          };
        } else if (instOrPos && instOrPos.provider_key !== undefined && instOrPos.asset_type !== undefined) {
          inst = instOrPos;
        } else if (instOrPos && instOrPos.instrument_id !== undefined) {
          inst = instruments.value.find(function (i) { return i.id === instOrPos.db_id || i.provider_key === instOrPos.instrument_id; }) || null;
        }
        var ch = (isPos && instOrPos.channel_org) || (inst && inst.channel_org) || (instOrPos && instOrPos.channel_org) || "";
        txForm.instrument = inst;
        txForm.instQuery = inst ? inst.name : "";
        txForm.instResults = [];
        txForm.side = side || "BUY";
        txForm.confirmedMode = (side === "SELL" || side === "DIVIDEND") ? "confirmed" : "pending";
        if (Domain.isBalanceBased(inst || {})) txForm.confirmedMode = "confirmed";
        txForm.channel_org = ch;
        txForm.account_id = accId;
        txForm.order_date = todayIso();
        txForm.amount = ""; txForm.shares = ""; txForm.nav = "";
        txForm.fee = defaultFeeFor(inst, ch); txForm.feeTouched = false;
        txForm.is_transfer = false; txForm.after_cutoff_override = null; txForm.note = "";
        modal.type = "tx"; modal.error = ""; modal.busy = false;
      }
      async function openTxModalByKey(keyOrUid) {
        if (!keyOrUid) { openTxModalFor(null); return; }
        var inst = instruments.value.find(function (i) { return i.provider_key === keyOrUid || i.id === keyOrUid || i.fund_code === keyOrUid || i.share_code === keyOrUid; });
        if (!inst) {
          // 静态或刚 quickAdd 尚未刷新列表时直接从最新列表拉
          instruments.value = await Api.listInstruments();
          inst = instruments.value.find(function (i) { return i.provider_key === keyOrUid || i.id === keyOrUid || i.fund_code === keyOrUid; });
        }
        openTxModalFor(inst || { provider_key: keyOrUid, name: String(keyOrUid), unit_kind: "nav", confirm_t: 1 });
      }
      function selectTxInst(candidate) {
        txForm.instrument = candidate.db_id ? { ...candidate, id: candidate.db_id, provider_key: candidate.provider_key || ("fund:" + candidate.fund_code), unit_kind: "nav", confirm_t: 1 } : candidate;
        if (candidate.candidate_type === "bank_wealth" && !candidate.in_db) {
          // 未入库的中银候选需先 quickAdd 建档再同步，自动替用户做完
          txForm.instSearching = true;
          Api.quickAdd(candidate.share_code, txForm.channel_org, candidate.provider_key || undefined).then(async function (r) {
            txForm.instSearching = false;
            if (r.ok) {
              instruments.value = await Api.listInstruments();
              var inst = instruments.value.find(function (i) { return i.provider_key === r.added.provider_key; });
              txForm.instrument = inst || { id: r.added.db_id, name: r.added.name, provider_key: r.added.provider_key, unit_kind: r.added.unit_kind || "nav", confirm_t: 1, channel_org: txForm.channel_org };
              txForm.instQuery = txForm.instrument.name;
            } else {
              pushToast("error", r.reason || "该产品自动同步未完成，请改用手动录入");
            }
          });
        } else if (!candidate.id && candidate.db_id) {
          txForm.instrument.id = candidate.db_id;
        }
        txForm.instQuery = txForm.instrument.name || candidate.title;
        txForm.instResults = [];
        if (txForm.instrument.fund_code && txForm.instrument.unit_kind !== "income" && txForm.fee === "0") txForm.fee = defaultFeeFor(txForm.instrument, txForm.channel_org);
      }
      function chooseTxResult(item) {
        if (item.in_db || item.db_id) {
          txForm.instrument = instruments.value.find(function (i) { return i.id === item.db_id; }) || { id: item.db_id, name: item.title, provider_key: "fund:" + item.fund_code, unit_kind: item.candidate_type === "bank_wealth" ? "nav" : "nav", confirm_t: 1 };
          txForm.instQuery = item.title; txForm.instResults = [];
          Api.listInstruments().then(function (list) {
            instruments.value = list;
            var real = list.find(function (i) { return i.id === item.db_id; });
            if (real) txForm.instrument = real;
          });
        } else {
          txForm.instResults = [];
          selectTxInst(item);
        }
      }

      // 金额 / 份额 / 净值联动（直接赋值不触发原生 input 事件，天然无递归）
      function recalcFrom(target) {
        var nav = parseFloat(txForm.nav), fee = parseFloat(txForm.fee) || 0;
        if (!nav || nav <= 0 || isNaN(nav)) return;
        if (target === "shares") {
          var s = parseFloat(txForm.shares);
          if (s > 0) txForm.amount = String(Math.round((txForm.side === "BUY" ? s * nav + fee : s * nav - fee) * 100) / 100);
        } else if (target === "amount" || target === "nav") {
          var a = parseFloat(txForm.amount);
          if (a > 0 && txForm.side === "BUY" && !isNaN(a)) {
            txForm.shares = String(Math.round(Math.max(0, a - fee) / nav * 100) / 100);
          }
        }
      }
      function fillAllSell() {
        var pos = selectedPositionForTx.value;
        if (pos && pos.shares > 0) {
          txForm.shares = String(pos.shares);
          recalcFrom("shares");
        } else {
          pushToast("info", "当前持仓份额为 0 或尚未确认，请手动输入赎回份额");
        }
      }

      var txSubmitHint = computed(function () {
        if (!txForm.instrument) return "请先选择产品（输入代码或名称搜索）";
        if (!txForm.channel_org.trim() && !txForm.instrument.channel_org) return "请选择或输入存放平台（如 微众银行、支付宝）";
        if (txForm.side === "DIVIDEND" && !(parseFloat(txForm.amount) > 0)) return "请填写分红金额";
        if (txIsBalance.value) return parseFloat(txForm.amount) > 0 ? "" : "请填写金额";
        if (txForm.confirmedMode === "pending") {
          if (txForm.side === "BUY") return parseFloat(txForm.amount) > 0 ? "" : "待确认申购需填写申购金额";
          return (parseFloat(txForm.shares) > 0 || parseFloat(txForm.amount) > 0) ? "" : "待确认赎回建议填写赎回份额";
        }
        if (!(parseFloat(txForm.nav) > 0)) return "请填写确认净值";
        if (!(parseFloat(txForm.shares) > 0 || parseFloat(txForm.amount) > 0)) return "请填写确认份额或金额（另一项会自动互算）";
        return "";
      });

      async function submitTx() {
        if (txSubmitHint.value || modal.busy) return;
        modal.busy = true; modal.error = "";
        try {
          var inst = txForm.instrument;
          var instRef = Api.refOf(inst);
          // live 模式需要数字 instrument_id
          var instId = Api.mode === "live" ? (inst.id || inst.db_id || (inst.in_db && inst.db_id) || instRef) : inst.provider_key || instRef;
          if (typeof instId !== "number") {
            var found = instruments.value.find(function (i) { return i.provider_key === instId; });
            if (found && found.id) instId = found.id;
          }
          var payload = {
            instrument_id: instId, channel_org: txForm.channel_org.trim(), side: txForm.side,
            order_date: txForm.order_date,
            amount: txForm.amount !== "" ? Number(txForm.amount) : null,
            shares: txForm.shares !== "" ? Number(txForm.shares) : null,
            fee: parseFloat(txForm.fee) || 0,
            is_transfer: txForm.is_transfer, note: txForm.note.trim(),
            after_cutoff: txAfterCutoffAuto.value,
          };
          if (txForm.confirmedMode === "confirmed" || txForm.side === "DIVIDEND") {
            payload.confirm_date = payload.order_date;
            payload.nav = txForm.nav !== "" ? Number(txForm.nav) : null;
          }
          if (txForm.account_id !== null && txForm.account_id !== undefined && txForm.account_id !== "") payload.account_id = Number(txForm.account_id);
          var r = await Api.addTx(payload);
          try { localStorage.setItem("navpulse_last_fee", JSON.stringify({ key: inst.fund_code || txForm.channel_org, fee: payload.fee })); } catch (e) {}
          var msg = (r.mode === "balance_snapshot") ? "已记入余额账本" : (r.transaction && r.transaction.status === "confirmed" ? "已确认入账" : "已记入在途，预计 " + (r.transaction ? r.transaction.expected_confirm_date : txExpectedDate.value) + " 确认（净值公布后自动处理）");
          pushToast("ok", msg);
          modal.busy = false; closeModal(true);
          await loadAll(true);
        } catch (e) { modal.error = e.message; modal.busy = false; }
      }

      /* ---------- 在途确认弹窗 ---------- */
      var confirmForm = reactive({ tx: null, confirm_date: todayIso(), nav: "", shares: "", amount: "", fee: "" });
      function openConfirmTx(tx) {
        confirmForm.tx = tx;
        confirmForm.confirm_date = tx.expected_confirm_date || todayIso();
        confirmForm.nav = tx.nav || ""; confirmForm.shares = tx.shares || ""; confirmForm.amount = tx.amount || ""; confirmForm.fee = tx.fee || 0;
        modal.type = "confirmTx"; modal.error = "";
      }
      async function submitConfirmTx() {
        modal.busy = true; modal.error = "";
        try {
          await Api.confirmTx(confirmForm.tx.id, { confirm_date: confirmForm.confirm_date, nav: parseFloat(confirmForm.nav) || null, shares: parseFloat(confirmForm.shares) || null, amount: parseFloat(confirmForm.amount) || null, fee: parseFloat(confirmForm.fee) || 0 });
          pushToast("ok", "已按确认结果入账");
          modal.busy = false; closeModal(true);
          await loadAll(true);
        } catch (e) { modal.error = e.message; modal.busy = false; }
      }

      /* ---------- 流水删除 / 取消（带撤销，不打断） ---------- */
      async function removeTxWithUndo(tx) {
        var backupCopy = JSON.parse(JSON.stringify(tx));
        if (!backupCopy.status) backupCopy.status = "confirmed";
        try {
          await Api.deleteTx(tx.id);
          await loadAll(true);
          pushToast("info", "已删除一笔流水", {
            actionLabel: "撤销",
            onAction: async function () {
              await Api.restoreDeletedTx(backupCopy);
              await loadAll(true);
              pushToast("ok", "已恢复原流水");
            },
          });
        } catch (e) { pushToast("error", "删除失败：" + e.message); }
      }

      /* ---------- 账本筛选与分段 ---------- */
      var ledgerTab = ref("holdings"), ledgerAssetFilter = ref("all"), ledgerQuery = ref("");
      var ledgerTabs = computed(function () {
        var txs = ov.value.transactions || [];
        return [
          { key: "holdings", label: "当前持仓" },
          { key: "pending", label: "在途待确认", count: (ov.value.positions || []).filter(function (p) { return p.in_transit > 0; }).length || txs.filter(function (t) { return t.status === "pending"; }).length },
          { key: "closed", label: "已清仓/复盘" },
          { key: "txs", label: "全部流水" },
          { key: "byChannel", label: "按平台汇总" },
        ];
      });
      var positionsFiltered = computed(function () {
        var list = ov.value.positions || [];
        if (ledgerTab.value === "closed") list = list.filter(function (p) { return p.shares <= 1e-6 && Math.abs(p.realized_pnl) + Math.abs(p.dividend_income) > 0.001; });
        else list = list.filter(function (p) { return p.shares > 1e-6 || p.market_value > 0; });
        if (ledgerAssetFilter.value !== "all") list = list.filter(function (p) { return p.asset_type === ledgerAssetFilter.value; });
        if (ledgerQuery.value.trim()) {
          var q = ledgerQuery.value.trim().toLowerCase();
          list = list.filter(function (p) { return (p.name || "").toLowerCase().indexOf(q) >= 0 || (p.share_code || "").toLowerCase().indexOf(q) >= 0 || (p.channel_org || "").toLowerCase().indexOf(q) >= 0; });
        }
        return list;
      });
      var pendingTxs = computed(function () { return (ov.value.transactions || []).filter(function (t) { return t.status === "pending"; }); });

      /* ---------- 自选与产品页 ---------- */
      var watchFilter = ref("all"), watchSort = ref("default"), watchQuery = ref("");
      var watchListView = computed(function () {
        var list = (ov.value.watchlist_metrics || []).slice();
        if (watchFilter.value !== "all") list = list.filter(function (i) { return i.asset_type === watchFilter.value; });
        if (watchQuery.value.trim()) {
          var q = watchQuery.value.trim().toLowerCase();
          list = list.filter(function (i) { return (i.name || "").toLowerCase().indexOf(q) >= 0 || (i.fund_code || i.share_code || "").toLowerCase().indexOf(q) >= 0; });
        }
        if (watchSort.value === "yield") list.sort(function (a, b) { return (b.metrics.yield7d_pct || b.metrics.ann_7d_simple_pct || -999) - (a.metrics.yield7d_pct || a.metrics.ann_7d_simple_pct || -999); });
        if (watchSort.value === "chg") list.sort(function (a, b) { return (b.metrics.nav_change_pct || b.metrics.wanshou_avg7_chg_pct || -999) - (a.metrics.nav_change_pct || a.metrics.wanshou_avg7_chg_pct || -999); });
        if (watchSort.value === "name") list.sort(function (a, b) { return a.name.localeCompare(b.name, "zh"); });
        return list;
      });

      async function toggleWatch(inst) {
        var next = !inst.watchlisted;
        inst.watchlisted = next; // 乐观更新
        try {
          await Api.updateInstrument(Api.refOf(inst), { watchlisted: next });
          if (!next) pushToast("info", "已从自选移除（资产历史账本不受影响）", { actionLabel: "撤销", onAction: async function () { await Api.updateInstrument(Api.refOf(inst), { watchlisted: true }); await loadAll(true); } });
          await loadAll(true);
        } catch (e) { inst.watchlisted = !next; pushToast("error", "自选状态更新失败：" + e.message); }
      }

      /* ---------- 详情抽屉（ECharts 走势图 + 口径卡 + 重仓穿透） ---------- */
      var detailState = reactive({ data: null, days: 90, top10: null, top10Loading: false });
      async function openDetail(instOrPos) {
        var ref = Api.refOf(instOrPos);
        if (instOrPos.instrument_id && instOrPos.db_id && Api.mode === "live") ref = instOrPos.db_id;
        drawer.type = "detail"; drawer.data = null; drawer.busy = true;
        detailState.data = null; detailState.top10 = null;
        detailState.title = instOrPos.name || "产品详情";
        try {
          var data = await Api.getSeries(ref, 150);
          detailState.data = data;
          detailState.title = (data.instrument && data.instrument.name) || detailState.title;
          if (data.instrument && data.instrument.fund_code) loadTop10For(ref);
        } catch (e) { pushToast("error", "加载详情失败：" + e.message); closeDrawer(); } finally { drawer.busy = false; }
      }
      async function loadTop10For(ref) {
        detailState.top10Loading = true;
        try { detailState.top10 = await Api.getTop10(ref); } catch (e) { detailState.top10 = { error: e.message }; } finally { detailState.top10Loading = false; }
      }
      var detailChartOption = computed(function () {
        var d = detailState.data;
        if (!d || !d.series || !d.series.length) return null;
        var c = paletteColors();
        if (d.series_kind === "income") {
          return {
            grid: { left: 12, right: 12, top: 38, bottom: 26, containLabel: true },
            legend: { data: ["每万份收益", "7日年化(%)"], top: 0 },
            tooltip: { trigger: "axis" },
            xAxis: { type: "category", data: d.series.map(function (x) { return x.date.slice(5); }) },
            yAxis: [{ type: "value", scale: true, name: "元/万份" }, { type: "value", scale: true, name: "%", splitLine: { show: false } }],
            series: [
              { name: "每万份收益", type: "bar", barMaxWidth: 10, itemStyle: { color: c.main, borderRadius: [3, 3, 0, 0] }, data: d.series.map(function (x) { return x.wanshou; }) },
              { name: "7日年化(%)", type: "line", yAxisIndex: 1, smooth: 0.3, showSymbol: false, itemStyle: { color: c.amber }, data: d.series.map(function (x) { return x.yield7d_pct; }) },
            ],
          };
        }
        return {
          grid: { left: 12, right: 16, top: 28, bottom: 26, containLabel: true },
          tooltip: { trigger: "axis" },
          xAxis: { type: "category", data: d.series.map(function (x) { return x.date.slice(5); }) },
          yAxis: { type: "value", scale: true },
          series: [{ type: "line", smooth: 0.25, showSymbol: false, lineStyle: { width: 2.4, color: c.main }, areaStyle: { color: c.main, opacity: 0.1 }, itemStyle: { color: c.main }, data: d.series.map(function (x) { return x.unit_nav; }) }],
        };
      });

      /* ---------- 额度监控 ---------- */
      var quotaOpenNew = ref(false), quotaDraft = reactive({ amounts: {}, rulesBusy: {} });
      function findInstrumentByAnyKey(k) {
        return (ov.value.watchlist_metrics || []).concat(instruments.value).find(function (i) { return i.provider_key === k || i.id === k || i.fund_code === k || i.share_code === k; });
      }
      var quotaCards = computed(function () {
        var cardsMap = {};
        var quotas = ov.value.quotas_enriched || [];
        quotas.forEach(function (q) {
          var key = (q.instrument_key || q.instrument_id) + "||" + q.channel;
          if (!cardsMap[key]) cardsMap[key] = { key: key, instKey: q.instrument_key || q.instrument_id, dbInstId: q.db_instrument_id || q.instrument_id, name: q.instrument_name, channel: q.channel, snapshots: [], latest: null };
          cardsMap[key].snapshots.push(q);
          if (!cardsMap[key].latest) cardsMap[key].latest = q;
        });
        // 已开启“额度监控”标记但尚无快照的产品也建卡，引导打卡
        instruments.value.forEach(function (inst) {
          if (inst.meta && inst.meta.monitor_quota) {
            var ch = inst.channel_org || "默认渠道";
            var key = inst.provider_key + "||" + ch;
            if (!cardsMap[key]) {
              cardsMap[key] = { key: key, instKey: inst.provider_key, dbInstId: Api.refOf(inst), name: inst.name, channel: ch, snapshots: [], latest: null };
            }
          }
        });
        return Object.values(cardsMap).map(function (c) {
          var l = c.latest;
          var freshPct = 0, ageText = "尚未记录快照";
          if (l) {
            freshPct = Math.max(0, Math.min(100, 100 - (Number(l.age_minutes || 0) / Number(l.ttl_minutes || 60)) * 100));
            ageText = (l.age_minutes < 1 ? "刚刚更新" : Math.round(l.age_minutes) + " 分钟前更新");
          }
          var stClass = !l ? "st-unknown" : (l.stale ? "st-stale" : "st-" + l.status);
          var hasRule = rules.value.some(function (r) { return r.metric === "quota_status_ok" && r.channel === c.channel && r.enabled && (String(r.instrument_id) === String(c.dbInstId) || r.instrument_name === c.name || r.instrument_id === c.instKey); });
          return Object.assign({}, c, { freshPct: freshPct, ageText: ageText, stClass: stClass, hasQuotaRule: hasRule });
        });
      });

      function openQuotaMonitorAdd() { openAddModal("", true); }

      async function quickQuotaStamp(card, status) {
        var amtRaw = quotaDraft.amounts[card.key];
        var qAmt = amtRaw !== undefined && amtRaw !== "" && !isNaN(Number(amtRaw)) ? Number(amtRaw) : null;
        // 手动极速打卡默认有效 4 小时（240 分钟），比自动公开页 30~60 分钟更宽容且清楚标注
        try {
          var q = await Api.addQuota({
            instrument_id: card.dbInstId, channel: card.channel, status: status,
            quota_amount: status === "sold_out" ? 0 : qAmt, ttl_minutes: 240, source: "manual",
            raw_text: "一键打卡：" + (STATUS_OPTS.find(function (s) { return s.value === status; }) || {}).label,
          });
          quotaDraft.amounts[card.key] = "";
          pushToast("ok", "已记录「" + card.channel + "」快照，4 小时内有效", {
            actionLabel: "撤销",
            onAction: async function () { await Api.deleteQuota(q.id); await loadAll(true); },
          });
          await loadAll(true);
        } catch (e) { pushToast("error", "打卡失败：" + e.message); }
      }

      var quotaTextForm = reactive({ card: null, text: "", preview: null, channel: "", instRef: "", status: "available", quota_amount: "", ttl_minutes: 240 });
      function openQuotaTextModal(card) {
        quotaTextForm.card = card || null;
        quotaTextForm.text = ""; quotaTextForm.preview = null;
        quotaTextForm.channel = card ? card.channel : "";
        quotaTextForm.instRef = "";
        quotaTextForm.status = "available"; quotaTextForm.quota_amount = ""; quotaTextForm.ttl_minutes = card ? 240 : 240;
        modal.type = "quotaText"; modal.error = ""; modal.busy = false;
      }
      async function parseQuotaTextNow() {
        if (!quotaTextForm.text.trim()) return;
        try {
          var p = await Api.parseText(quotaTextForm.text, quotaTextForm.channel);
          quotaTextForm.preview = p;
          if (p.quota_suggestion) {
            quotaTextForm.status = p.quota_suggestion.status;
            quotaTextForm.quota_amount = p.quota_suggestion.quota_amount !== null ? p.quota_suggestion.quota_amount : "";
            if (!quotaTextForm.channel || quotaTextForm.channel.indexOf("请核对") >= 0) quotaTextForm.channel = p.quota_suggestion.channel;
          }
        } catch (e) { modal.error = e.message; }
      }
      async function saveQuotaFromModal() {
        if (!quotaTextForm.channel.trim()) { modal.error = "请填写对应代销渠道（如 微众银行 / 招商银行）"; return; }
        var instId = quotaTextForm.card ? quotaTextForm.card.dbInstId : quotaTextForm.instRef;
        if (instId === undefined || instId === null || instId === "") { modal.error = "请选择关联产品"; return; }
        modal.busy = true; modal.error = "";
        try {
          await Api.addQuota({
            instrument_id: instId, channel: quotaTextForm.channel.trim(), status: quotaTextForm.status,
            quota_amount: quotaTextForm.quota_amount !== "" ? Number(quotaTextForm.quota_amount) : null,
            raw_text: quotaTextForm.text.slice(0, 300), ttl_minutes: Number(quotaTextForm.ttl_minutes) || 240, source: "manual",
          });
          pushToast("ok", "额度快照已保存");
          modal.busy = false; closeModal(true);
          await loadAll(true);
        } catch (e) { modal.error = e.message; modal.busy = false; }
      }

      async function toggleQuotaRule(card) {
        if (card.hasQuotaRule) {
          var existing = rules.value.find(function (r) { return r.metric === "quota_status_ok" && r.channel === card.channel && r.enabled && (String(r.instrument_id) === String(card.dbInstId) || r.instrument_name === card.name); });
          if (existing) {
            try { await Api.updateRule(existing.id, { enabled: false }); pushToast("info", "已关闭该渠道额度提醒"); await loadAll(true); } catch (e) { pushToast("error", e.message); }
          }
          return;
        }
        var numDbId = Api.mode === "live" ? Number(card.dbInstId) : card.instKey;
        try {
          await Api.addRule({
            name: "有额度提醒 · " + card.name.slice(0, 14) + "@" + card.channel,
            scope: "quota", instrument_id: numDbId, channel: card.channel,
            metric: "quota_status_ok", operator: "eq", threshold: 1, cooldown_minutes: 30,
            note: "只触发有效期内的额度快照；过期快照自动忽略",
          });
          pushToast("ok", "已开启「" + card.channel + "」有额度提醒（30 分钟去重）");
          await loadAll(true);
        } catch (e) { pushToast("error", "开启提醒失败：" + e.message); }
      }

      /* ---------- 信号与规则 ---------- */
      var signalTab = ref("signals"), signalToneFilter = ref("all");
      var filteredSignals = computed(function () {
        var list = (signalsData.value.signals || []);
        if (signalToneFilter.value !== "all") list = list.filter(function (s) { return s.tone === signalToneFilter.value; });
        return list;
      });

      var RULE_PRESETS = {
        wanshou: { operator: "lt", threshold: 0.25, text: "万份收益较低（留意收益走弱，非买卖建议）" },
        yield7d_pct: { operator: "lt", threshold: 1.5, text: "7 日年化低于参考线" },
        wanshou_avg7_chg_pct: { operator: "lt", threshold: -10, text: "周均万份收益环比下降超 10%" },
        zero_days_7d: { operator: "gte", threshold: 2, text: "近期挂0天数偏多" },
        drawdown_60d_pct: { operator: "lte", threshold: -1.5, text: "区间回撤超过观察线（数值为负）" },
        nav_stale_days: { operator: "gte", threshold: 5, text: "净值披露长时间未更新" },
        holding_pnl_pct: { operator: "lt", threshold: -5, text: "持仓浮盈率低于自定义阈值" },
        quota_status_ok: { operator: "eq", threshold: 1, text: "渠道额度在有效期内可买" },
        quota_amount_gte: { operator: "gte", threshold: 10000, text: "渠道剩余额度达到金额门槛" },
      };
      var ruleForm = reactive({ name: "", scopeInst: "specific", instrument_id: null, metric: "wanshou", operator: "lt", threshold: 0.25, channel: "", cadence: "normal", note: "" });
      var isQuotaMetric = computed(function () { return ruleForm.metric.indexOf("quota") === 0; });

      function openRuleModal(prefillInstRef, presetMetric, presetChannel) {
        var m = presetMetric || "wanshou", pr = RULE_PRESETS[m] || { operator: "lt", threshold: 1 };
        ruleForm.name = ""; ruleForm.scopeInst = prefillInstRef ? "specific" : "all";
        ruleForm.instrument_id = prefillInstRef || null;
        ruleForm.metric = m; ruleForm.operator = pr.operator; ruleForm.threshold = pr.threshold;
        ruleForm.channel = presetChannel || ""; ruleForm.cadence = "normal"; ruleForm.note = "";
        modal.type = "rule"; modal.error = ""; modal.busy = false;
      }
      function onRuleMetricChange() {
        var pr = RULE_PRESETS[ruleForm.metric] || { operator: "gte", threshold: 0 };
        ruleForm.operator = pr.operator;
        ruleForm.threshold = pr.threshold;
      }
      function cadenceMinutes(c) { return c === "fast" ? 60 : (c === "daily" ? 1440 : 360); }

      async function submitRule() {
        if (isQuotaMetric.value && !ruleForm.channel.trim()) { modal.error = "额度规则需要指定监测哪个代销渠道（同一产品不同渠道额度不同）"; return; }
        modal.busy = true; modal.error = "";
        try {
          var autoName = (ruleForm.instrument_id ? "指定产品 · " : "全量监控 · ") + (METRIC_LABELS[ruleForm.metric] || ruleForm.metric) + " " + OP_LABELS[ruleForm.operator] + " " + ruleForm.threshold;
          var refVal = ruleForm.scopeInst === "specific" ? ruleForm.instrument_id : null;
          var instIdForApi = refVal;
          if (Api.mode === "live" && refVal) {
            var instObj = instruments.value.find(function (i) { return String(Api.refOf(i)) === String(refVal) || i.provider_key === refVal; });
            instIdForApi = instObj ? instObj.id : Number(refVal) || null;
          }
          await Api.addRule({
            name: ruleForm.name.trim() || autoName,
            scope: isQuotaMetric.value ? "quota" : "instrument",
            instrument_id: instIdForApi, channel: isQuotaMetric.value ? ruleForm.channel.trim() : "",
            metric: ruleForm.metric,
            operator: ruleForm.metric === "quota_status_ok" ? "eq" : ruleForm.operator,
            threshold: ruleForm.metric === "quota_status_ok" ? 1 : Number(ruleForm.threshold || 0),
            cooldown_minutes: cadenceMinutes(ruleForm.cadence), note: ruleForm.note.trim(),
          });
          pushToast("ok", "提醒规则已保存，系统将在每次数据更新后自动检查");
          modal.busy = false; closeModal(true);
          await loadAll(true);
        } catch (e) { modal.error = e.message; modal.busy = false; }
      }
      async function toggleRuleEnabled(r) {
        r.enabled = !r.enabled;
        try { await Api.updateRule(r.id, { enabled: r.enabled }); } catch (e) { r.enabled = !r.enabled; pushToast("error", e.message); }
      }
      async function deleteRuleWithUndo(r) {
        try {
          await Api.deleteRule(r.id);
          await loadAll(true);
          pushToast("info", "已删除提醒规则「" + r.name + "」", {
            actionLabel: "撤销",
            onAction: async function () {
              await Api.addRule({ name: r.name, enabled: r.enabled, scope: r.scope || "instrument", instrument_id: Api.mode === "live" ? r.instrument_id : r.instrument_id, channel: r.channel || "", metric: r.metric, operator: r.operator, threshold: r.threshold, cooldown_minutes: r.cooldown_minutes || 360, note: r.note || "" });
              await loadAll(true);
            },
          });
        } catch (e) { pushToast("error", e.message); }
      }

      async function runRulesManual() {
        try {
          var r = await Api.evaluateRules();
          pushToast(r.created > 0 ? "info" : "ok", r.created > 0 ? ("本次新触发 " + r.created + " 条提醒（另有 " + (r.suppressed_by_cooldown || 0) + " 条在去重冷却期内已自动合并）") : "已检查全部启用规则：暂无新触发条件");
          await loadAll(true);
        } catch (e) { pushToast("error", e.message); }
      }

      async function openAlertsDrawer() {
        drawer.type = "alerts";
        try { alerts.value = await Api.listAlerts(); } catch (e) {}
      }
      async function ackOne(a) {
        try { await Api.ackAlert(a.id); a.ack = true; await loadAll(true); } catch (e) {}
      }
      async function ackAll() {
        try { await Api.ackAllAlerts(); alerts.value.forEach(function (a) { a.ack = true; }); await loadAll(true); pushToast("ok", "全部消息已标为已读"); } catch (e) { pushToast("error", e.message); }
      }

      /* ---------- 演示数据（可逆，绝不污染真实账本） ---------- */
      var demoBusy = ref(false);
      async function seedDemoWithUndo() {
        demoBusy.value = true;
        try {
          var r = await Api.seedDemo();
          await loadAll(true);
          pushToast("ok", r.message || "演示账本已载入（带明确演示标记）", {
            actionLabel: "撤销演示",
            onAction: async function () {
              await Api.clearDemo();
              await loadAll(true);
              pushToast("ok", "已清除演示数据，恢复你的真实账本");
            },
          });
        } catch (e) { pushToast("error", "载入演示失败：" + e.message); } finally { demoBusy.value = false; }
      }
      async function clearDemoConfirm() {
        dangerForm.title = "清除演示数据？";
        dangerForm.desc = "只删除系统生成的 DEMO_SEED / 演示标记数据，你的真实持仓不会被触碰。";
        dangerForm.confirmText = "确认清除演示数据";
        dangerForm.action = async function () { await Api.clearDemo(); await loadAll(true); pushToast("ok", "演示数据已清除"); };
        modal.type = "dangerConfirm"; modal.error = "";
      }

      /* ---------- 危险操作确认（与撤销分工明确） ---------- */
      var dangerForm = reactive({ title: "", desc: "", confirmText: "确认", action: null });
      function askDanger(title, desc, confirmText, fn) {
        dangerForm.title = title; dangerForm.desc = desc; dangerForm.confirmText = confirmText || "确认执行"; dangerForm.action = fn;
        modal.type = "dangerConfirm"; modal.error = ""; modal.busy = false;
      }
      async function runDanger() {
        if (!dangerForm.action || modal.busy) return;
        modal.busy = true; modal.error = "";
        try {
          await dangerForm.action();
          modal.busy = false; closeModal(true);
        } catch (e) { modal.error = e.message; modal.busy = false; }
      }
      function deleteInstrumentFlow(inst) {
        var ref = Api.refOf(inst);
        askDanger("移除该资产档案？", "将同时移除「" + inst.name + "」名下的流水与快照记录。删除前会自动生成备份，可在 10 秒内点击“撤销”完整找回。", "移除资产档案", async function () {
          var backup = await Api.exportBackup();
          await Api.deleteInstrument(ref, true);
          await loadAll(true);
          pushToast("ok", "已移除资产档案", { life: 10000, actionLabel: "撤销恢复", onAction: async function () { await Api.importBackup(backup); await loadAll(true); pushToast("ok", "已从自动备份恢复该资产"); } });
        });
      }

      /* ---------- 规则筛选的可选项（来自真实资产） ---------- */
      var selectableInstruments = computed(function () {
        return instruments.value.map(function (i) { return { label: i.name + "（" + (i.share_code || i.fund_code || i.secid || "手动") + "）", ref: Api.refOf(i) }; });
      });

      /* ---------- 工具箱（边输入边出结果，无需点提交） ---------- */
      var calcTab = ref("nav");
      var calc = reactive({
        navStart: "1.0000", navEnd: "1.0085", navDays: 30,
        principal: 10000, ratePct: 1.8, days: 14, basis: 360, compound: true,
        wList: "0.21,0.22,0.20,0.23,0.21,0.19,0.24", target7d: 2.0,
        repoPrincipal: 100000, repoRate: 1.8, repoDays: 3, repoRolls: 10,
      });
      var calcResults = computed(function () {
        var s = parseFloat(calc.navStart), e = parseFloat(calc.navEnd), d = Number(calc.navDays);
        var simpleAnn = Domain.simpleAnnualizedPct(s, e, d, 365);
        var compAnn = Domain.compoundAnnualizedPct(s, e, d, 365);
        var rawRet = s > 0 ? (e / s - 1) * 100 : null;
        var ws = String(calc.wList || "").split(/[,，\s]+/).map(Number).filter(function (x) { return isFinite(x); });
        var w7 = null, wErr = "";
        if (ws.length === 7) { try { w7 = Domain.wanshouTo7dPct(ws); } catch (ex) { wErr = ex.message; } } else wErr = "当前输入了 " + ws.length + " 个数字，请填入恰好 7 天的万份收益";
        var targetW = 0, t7 = parseFloat(calc.target7d);
        if (isFinite(t7) && t7 > -100) targetW = (Math.pow(1 + t7 / 100, 1 / 365) - 1) * 10000;
        var interest = Domain.accruedInterest(Number(calc.principal) || 0, Number(calc.ratePct) || 0, Math.max(0, Number(calc.days) || 0), Number(calc.basis) || 360, !!calc.compound);
        var cur = Number(calc.repoPrincipal) || 0, rollInterest = 0;
        for (var i = 0; i < Math.min(3650, Math.max(1, Number(calc.repoRolls) || 1)); i++) {
          var one = Domain.accruedInterest(cur, Number(calc.repoRate) || 0, Number(calc.repoDays) || 1, 365, false);
          cur += one; rollInterest += one;
        }
        return {
          rawRet: rawRet, simpleAnn: simpleAnn, compAnn: compAnn,
          w7: w7, wErr: wErr, wMean7: ws.length === 7 ? (ws.reduce(function (a, b) { return a + b; }, 0) / 7) : null, targetW: targetW,
          interest: interest, maturityValue: Number(calc.principal) + interest,
          rollTotal: cur, rollInterest: rollInterest,
        };
      });

      /* ---------- 数据同步、CSV、备份导入导出 ---------- */
      var syncInputFunds = ref("110022,000198"), syncInputBoc = ref("LXTT54A,WFGPJAY7DCYQA"), syncDetail = ref("");
      var csvState = reactive({ text: "", preview: "", result: null, fileName: "", accountId: "" });
      var importBackupState = reactive({ payload: null, fileName: "", summary: "" });
      var manualNavForm = reactive({ instRef: "", date: todayIso(), value: "", yield7d: "" });
      var selectedManualNavInst = computed(function () {
        var it = instruments.value.find(function (i) { return String(Api.refOf(i)) === String(manualNavForm.instRef); });
        return it || null;
      });

      async function runManualSyncFunds() {
        var codes = syncInputFunds.value.split(/[,，\s]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        if (!codes.length) return;
        modal.busy = true;
        try {
          var r = await Api.syncFunds(codes, 2);
          syncDetail.value = JSON.stringify(r.results || r, null, 2);
          pushToast(r.succeeded > 0 ? "ok" : "error", "基金同步完成：成功 " + (r.succeeded || 0) + " 只，失败 " + (r.failed || 0) + " 只");
          await loadAll(true);
        } catch (e) { pushToast("error", e.message); } finally { modal.busy = false; }
      }
      async function runManualSyncBoc() {
        var codes = syncInputBoc.value.split(/[,，\s]+/).map(function (s) { return s.trim(); }).filter(Boolean);
        if (!codes.length) return;
        modal.busy = true;
        try {
          var r = await Api.syncBocwm(codes, 1);
          syncDetail.value = JSON.stringify(r.results || r, null, 2);
          pushToast(r.succeeded > 0 ? "ok" : "error", "银行理财同步完成：成功 " + (r.succeeded || 0) + " 只，失败 " + (r.failed || 0) + " 只");
          await loadAll(true);
        } catch (e) { pushToast("error", e.message); } finally { modal.busy = false; }
      }
      async function syncBocCatalogNow() {
        modal.busy = true;
        try {
          var r = await Api.syncBocwmCatalog(true);
          pushToast("ok", r.message || ("中银产品目录已缓存，共 " + r.count + " 个份额条目"));
        } catch (e) { pushToast("error", "目录同步失败：" + e.message); } finally { modal.busy = false; }
      }

      async function onCsvFile(ev) {
        var file = ev.target.files && ev.target.files[0];
        if (!file) return;
        var txt = await file.text();
        csvState.fileName = file.name; csvState.text = txt;
        csvState.preview = txt.split(/\r?\n/).slice(0, 4).join("\n");
        csvState.result = null;
      }
      function onCsvPaste() {
        if (!csvState.text.trim()) {
          fetch("api/import/csv-template", { headers: Api._headers() }).then(function (r) { if (!r.ok) throw new Error("模板获取失败"); return r.text(); }).then(function (t) {
            csvState.text = t; csvState.preview = t.split("\n").slice(0, 3).join("\n");
          }).catch(function () {
            var t = "代码,产品名称,资产类型,方向,申请日,确认日,金额,份额,净值,手续费,备注\n000198,天弘余额宝货币,money_fund,买入," + todayIso() + "," + todayIso() + ",10000,,,0,示例\n";
            csvState.text = t; csvState.preview = t;
          });
        }
      }
      async function downloadTxCsv() {
        try {
          var res = await fetch("api/export/transactions.csv", { headers: Api.token ? { Authorization: "Bearer " + Api.token } : {} });
          if (!res.ok) {
            if (res.status === 401) { needToken.value = true; throw new Error("需要访问口令，请先输入口令验证"); }
            throw new Error("HTTP " + res.status);
          }
          var blob = await res.blob();
          var url = URL.createObjectURL(blob);
          var a = document.createElement("a");
          a.href = url; a.download = "transactions.csv";
          document.body.appendChild(a); a.click();
          setTimeout(function () { URL.revokeObjectURL(url); a.remove(); }, 200);
          pushToast("ok", "流水 CSV 已导出");
        } catch (e) { pushToast("error", "导出流水失败：" + e.message); }
      }
      async function runCsvImport() {
        if (!csvState.text.trim()) { csvState.result = { errors: [{ row: 0, reason: "请先选择 CSV 文件或粘贴 CSV 文本" }] }; return; }
        modal.busy = true;
        try {
          var accId = csvState.accountId !== "" && csvState.accountId !== null && csvState.accountId !== undefined ? Number(csvState.accountId) : null;
          var r = await Api.importCsv(csvState.text, accId);
          csvState.result = r;
          await loadAll(true);
          if (r.imported > 0 || !r.errors.length) pushToast("ok", "CSV 处理完成：导入 " + r.imported + " 笔，重复跳过 " + (r.skipped_duplicates || 0) + " 笔，失败 " + (r.errors || []).length + " 行");
          else pushToast("error", "没有行成功导入，请查看逐行错误原因");
        } catch (e) { csvState.result = { errors: [{ row: 0, reason: e.message }] }; } finally { modal.busy = false; }
      }

      async function downloadBackupJson() {
        try {
          var data = await Api.exportBackup();
          downloadText("navpulse-backup-" + todayIso() + ".json", JSON.stringify(data, null, 2), "application/json");
          pushToast("ok", "备份文件已下载，可妥善保存在你自己的电脑/云盘");
        } catch (e) { pushToast("error", "导出备份失败：" + e.message); }
      }
      async function onBackupFile(ev) {
        var file = ev.target.files && ev.target.files[0];
        if (!file) return;
        try {
          var obj = JSON.parse(await file.text());
          importBackupState.payload = obj; importBackupState.fileName = file.name;
          if (obj.local) {
            importBackupState.summary = "浏览器本地账本备份：包含 " + (obj.local.transactions || []).length + " 笔流水、" + (obj.local.watchlist || []).length + " 个自选。导入将替换当前浏览器账本（建议先下载现有备份）。";
          } else {
            importBackupState.summary = "服务端账本备份：包含 " + (obj.transactions || []).length + " 笔流水、" + (obj.instruments || []).length + " 个产品。系统会按代码与幂等键自动合并去重，不会重复记账。";
          }
        } catch (e) { pushToast("error", "文件不是有效的 JSON：" + e.message); }
      }
      async function runImportBackup() {
        if (!importBackupState.payload) return;
        modal.busy = true;
        try {
          await Api.importBackup(importBackupState.payload);
          importBackupState.payload = null; importBackupState.summary = ""; importBackupState.fileName = "";
          await loadAll(true);
          pushToast("ok", "备份恢复完成（已自动去重合并）");
        } catch (e) { modal.error = e.message; } finally { modal.busy = false; }
      }

      function openManualNavModal(inst) {
        manualNavForm.instRef = inst ? String(Api.refOf(inst)) : (selectableInstruments.value[0] ? String(selectableInstruments.value[0].ref) : "");
        manualNavForm.date = todayIso(); manualNavForm.value = ""; manualNavForm.yield7d = "";
        modal.type = "manualNav"; modal.error = "";
      }
      async function submitManualNav() {
        if (!manualNavForm.instRef) { modal.error = "请选择要补录的资产"; return; }
        if (!manualNavForm.value) { modal.error = "请填写数值"; return; }
        modal.busy = true; modal.error = "";
        try {
          if (Api.mode === "live") {
            var inst = instruments.value.find(function (i) { return String(Api.refOf(i)) === String(manualNavForm.instRef); });
            await Api.manualNavUpsert(inst ? inst.id : manualNavForm.instRef, manualNavForm.date, selectedManualNavInst.value && selectedManualNavInst.value.unit_kind === "income" ? null : Number(manualNavForm.value), selectedManualNavInst.value && selectedManualNavInst.value.unit_kind === "income" ? Number(manualNavForm.value) : null, manualNavForm.yield7d || null);
          } else {
            await Api.manualNavUpsert(manualNavForm.instRef, manualNavForm.date, selectedManualNavInst.value && selectedManualNavInst.value.unit_kind === "income" ? null : Number(manualNavForm.value), selectedManualNavInst.value && selectedManualNavInst.value.unit_kind === "income" ? Number(manualNavForm.value) : null, manualNavForm.yield7d || null);
          }
          pushToast("ok", "已补录并自动尝试确认对应在途流水");
          modal.busy = false; closeModal(true);
          await loadAll(true);
        } catch (e) { modal.error = e.message; modal.busy = false; }
      }

      /* ---------- 消息推送设置 ---------- */
      var settingsBusy = ref(false);
      async function saveNotifySettings() {
        settingsBusy.value = true;
        try {
          var obj = Object.assign({}, settings.value);
          if (obj.smtp_pass === "__SET__") delete obj.smtp_pass;
          await Api.saveSettings(obj);
          pushToast("ok", "推送设置已保存");
        } catch (e) { pushToast("error", "保存设置失败：" + e.message); } finally { settingsBusy.value = false; }
      }
      async function testNotifyPush() {
        settingsBusy.value = true;
        try {
          await saveNotifySettings();
          var r = await Api.testNotify();
          pushToast(r.ok ? "ok" : "error", r.message || (r.ok ? "测试消息已发送" : "发送未成功，请检查地址"), { life: 6000 });
          await loadAll(true);
        } catch (e) { pushToast("error", "测试失败：" + e.message); } finally { settingsBusy.value = false; }
      }

      /* ---------- 静态/实时部署说明折叠 ---------- */
      var openHelpSection = ref("");
      function toggleHelp(k) { openHelpSection.value = openHelpSection.value === k ? "" : k; }
      var motionFpsReport = ref(null), motionTesting = ref(false);
      async function runMotionBench() {
        motionTesting.value = true; motionFpsReport.value = null;
        try {
          if (M.measureFrames) {
            motionFpsReport.value = await M.measureFrames(2000);
          } else {
            motionFpsReport.value = await new Promise(function (resolve) {
              var times = [], start = performance.now();
              function tick(t) {
                times.push(t); if (t - start < 1800) requestAnimationFrame(tick);
                else {
                  var ds = times.slice(1).map(function (v, i) { return v - times[i]; }).sort(function (a, b) { return a - b; });
                  resolve({ frames: times.length, avg_fps: Math.round(times.length / ((times[times.length - 1] - times[0]) / 1000) * 10) / 10, p95_frame_ms: ds.length ? Math.round(ds[Math.floor(ds.length * 0.95)] * 10) / 10 : 0, estimated_smooth_ratio: times.length / (durationSafe(times)) });
                }
              }
              function durationSafe(ts) { return Math.max(1, (ts[ts.length - 1] - ts[0]) / 1000); }
              requestAnimationFrame(tick);
            });
          }
        } finally { motionTesting.value = false; }
      }

      /* ---------- 格式化方法供模板复用 ---------- */
      function money(v) { return hideAmounts.value ? "••••" : fmtNum(v, 2); }
      function moneySigned(v) { if (hideAmounts.value) return "••••"; return (v > 0 ? "+" : "") + fmtNum(v, 2); }
      function pctTxt(v) { return fmtPct(v, 2); }
      function trendClass(v) { if (v === null || v === undefined || Math.abs(Number(v)) < 1e-9) return "muted"; return Number(v) > 0 ? "up" : "down"; }
      function assetLabel(k) { return ASSET_LABELS[k] || k || "--"; }
      function metricLabel(k) { return METRIC_LABELS[k] || k; }
      function opLabel(k) { return OP_LABELS[k] || k; }
      function sideLabel(s) { return s === "BUY" ? "申购/买入" : (s === "SELL" ? "赎回/卖出" : "现金分红"); }

      /* ---------- 生命周期 ---------- */
      var _autoTimer = null;
      // 桌面快捷方式/PWA 自动升级机制：联网时检测新版前端，安全时机自动刷新，绝不清除本地账本
      function setupAutoAppUpdate() {
        var initialVer = null, pendingUpdate = false, reloadFlagKey = "navpulse_last_autoreload_ver";
        try {
          fetch("version.json?t=" + Date.now(), { cache: "no-store" })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (j) { if (j && j.version && j.version.indexOf("local-dev") !== 0) initialVer = j.version; })
            .catch(function () {});
        } catch (e) {}
        function hasUnsavedInput() {
          if (modal && modal.type) return true;
          var el = document.activeElement;
          if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable) && String(el.value || el.innerText || "").trim() !== "") return true;
          return false;
        }
        function checkNow() {
          if (!initialVer || document.visibilityState === "hidden") return;
          fetch("version.json?t=" + Date.now(), { cache: "no-store" })
            .then(function (r) { return r.ok ? r.json() : null; })
            .then(function (j) {
              if (!j || !j.version || j.version === initialVer) return;
              pendingUpdate = true;
              if (hasUnsavedInput()) {
                pushToast("info", "网站已有新版本，你正在填写内容；保存或关闭弹窗后点这里立即更新（账本数据已保存在本机）", {
                  life: 8000, actionLabel: "立即更新", onAction: function () { location.reload(); },
                });
                return;
              }
              try {
                if (sessionStorage.getItem(reloadFlagKey) === j.version) return;
                sessionStorage.setItem(reloadFlagKey, j.version);
              } catch (e) {}
              location.reload();
            })
            .catch(function () {});
        }
        document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") checkNow(); });
        setInterval(checkNow, 180000);
        // 若新版本 Service Worker 接管了页面，也自动刷新一次到最新代码
        if ("serviceWorker" in navigator) {
          var hadController = !!navigator.serviceWorker.controller;
          navigator.serviceWorker.addEventListener("controllerchange", function () {
            if (!hadController) return;
            if (hasUnsavedInput()) { pendingUpdate = true; return; }
            location.reload();
          });
        }
      }

      // 安全导入包链接：数据放在 URL # 片段（不随 HTTP 请求发给服务器），导入后立刻从地址栏抹掉，支持一键撤销
      async function maybeImportPackFromHash() {
        try {
          var m = (location.hash || "").match(/(?:^#|[#?&])np_pack=([A-Za-z0-9_-]+)/);
          if (!m) return;
          var b64 = m[1].replace(/-/g, "+").replace(/_/g, "/");
          while (b64.length % 4) b64 += "=";
          var bin = atob(b64);
          var bytes = new Uint8Array(bin.length);
          for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          // 立即从地址栏移除导入串，避免外泄或误分享
          try { history.replaceState(null, "", location.pathname + location.search + "#/overview"); } catch (e) {}
          if (Api.mode !== "live" && typeof DecompressionStream !== "undefined") {
            var prevRaw = null;
            try { prevRaw = localStorage.getItem("navpulse_local_v1"); } catch (e) {}
            var payloadBytes = bytes;
            if (bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
              var ds = new DecompressionStream("gzip");
              var stream = new Response(bytes).body.pipeThrough(ds);
              var buf = await new Response(stream).arrayBuffer();
              payloadBytes = new Uint8Array(buf);
            }
            var text = new TextDecoder("utf-8").decode(payloadBytes);
            var pack = JSON.parse(text);
            if (!pack || !pack.local || !Array.isArray(pack.local.transactions)) throw new Error("导入包格式不完整");
            await Api.importBackup(pack);
            await loadAll(true);
            view.value = "overview";
            try { history.replaceState(null, "", location.pathname + location.search + "#/overview"); } catch (e2) {}
            var cnt = (pack.local.transactions || []).filter(function (x) { return x.status === "confirmed"; }).length;
            var tm = (ov.value && ov.value.totals) || {};
            pushToast("ok", "已导入 " + cnt + " 笔持仓记录（总市值 ¥" + money(tm.confirmed_market_value || 0) + "），已存入当前浏览器", {
              life: 10000,
              actionLabel: "撤销导入",
              onAction: function () {
                try {
                  if (prevRaw !== null) localStorage.setItem("navpulse_local_v1", prevRaw);
                  else localStorage.removeItem("navpulse_local_v1");
                } catch (e3) {}
                location.reload();
              },
            });
          }
        } catch (e) {
          pushToast("error", "导入包解析失败：" + (e.message || String(e)) + "（你的原有账本未被改动）", { life: 6500 });
        }
      }

      onMounted(async function () {
        applyTheme();
        try { await Api.init(); mode.value = Api.mode; } catch (e) { bootError.value = e.message || String(e); return; }
        try {
          syncHash();
          window.addEventListener("hashchange", syncHash);
          window.addEventListener("keydown", onKeydown);
      window.addEventListener("beforeinstallprompt", function (ev) {
        ev.preventDefault();
        window.__npDeferredInstallPrompt = ev;
      });
          safeCall("init");
          await loadAll(false);
          // 静态模式打开页面时自动本地跑一次规则（不打断，只入消息中心）
          if (Api.mode !== "live") { try { await Api.evaluateRules(); await loadAll(true); } catch (e) {} }
          ready.value = true;
          await maybeImportPackFromHash();
          setupAutoAppUpdate();
          setupAutoSync();
          _autoTimer = setInterval(function () {
            if (Api.mode === "live" && document.visibilityState === "visible" && !modal.type && !syncing.value) loadAll(true);
          }, 90000);
        } catch (e) { bootError.value = e.message || String(e); }
      });
      onBeforeUnmount(function () {
        clearInterval(_autoTimer);
        window.removeEventListener("hashchange", syncHash);
        window.removeEventListener("keydown", onKeydown);
      });

      // 模板内联 SVG 安全白名单辅助
      function icon(name) { return ICONS[name] || ""; }
      var todayStr = computed(function () { return todayIso(); });

      async function cancelTxFlow(t) {
        try {
          await Api.cancelTx(t.id);
          await loadAll(true);
          pushToast("info", "该笔在途已取消（不计入持仓与收益）");
        } catch (e) { pushToast("error", "取消失败：" + e.message); }
      }
      async function refreshRepoOnly() {
        try {
          repoRates.value = await Api.repoRates(true);
          pushToast("ok", "逆回购利率已刷新（时点 " + (repoRates.value.as_of || "--") + "）");
        } catch (e) { pushToast("error", "刷新逆回购失败：" + e.message); }
      }
      async function loadLogs() {
        try { logs.value = await Api.fetchLogs(); pushToast("ok", "已刷新数据源日志"); } catch (e) { pushToast("error", e.message); }
      }
      async function inlineQuickAddInTx() {
        var q = txForm.instQuery.trim();
        if (!q || txForm.quickAdding) return;
        txForm.quickAdding = true; modal.error = "";
        try {
          var r = await Api.quickAdd(q, txForm.channel_org);
          if (!r.ok) { modal.error = r.reason || "自动匹配未完成，可换更精确的份额代码试试"; return; }
          instruments.value = await Api.listInstruments();
          var inst = instruments.value.find(function (i) { return (r.added && i.provider_key === r.added.provider_key) || i.name === (r.added && r.added.name); }) || instruments.value.find(function (i) { return i.share_code === q || i.fund_code === q; });
          if (inst) {
            txForm.instrument = inst;
            txForm.instQuery = inst.name; txForm.instResults = [];
            if (!txForm.channel_org && inst.channel_org) txForm.channel_org = inst.channel_org;
            pushToast("ok", "已自动拉取并选中「" + inst.name + "」，你刚填的内容都还在");
          }
          await loadAll(true);
        } catch (e) { modal.error = e.message; } finally { txForm.quickAdding = false; }
      }
      async function chooseTxResultUnified(item) {
        txForm.instSearching = true;
        try {
          var inst = null;
          if (item.db_id) inst = instruments.value.find(function (i) { return i.id === item.db_id; });
          if (!inst && (item.fund_code || item.candidate_type === "fund")) {
            var r1 = await Api.quickAdd(item.fund_code || item.code_label || item.title, txForm.channel_org, item.provider_key || undefined);
            instruments.value = await Api.listInstruments();
            inst = (r1.added && instruments.value.find(function (i) { return i.provider_key === r1.added.provider_key; })) || instruments.value.find(function (i) { return i.fund_code === item.fund_code || i.name === (r1.added && r1.added.name); });
          }
          if (!inst && (item.share_code || item.candidate_type === "bank_wealth")) {
            var r2 = await Api.quickAdd(item.share_code || item.code_label, txForm.channel_org, item.provider_key || undefined);
            instruments.value = await Api.listInstruments();
            inst = instruments.value.find(function (i) { return i.provider_key === (r2.added && r2.added.provider_key); }) ||
              instruments.value.find(function (i) { return i.share_code === item.share_code; });
          }
          if (!inst) {
            // 使用已有列表直接按名称匹配一次
            instruments.value = await Api.listInstruments();
            inst = instruments.value.find(function (i) { return i.name === item.title; });
          }
          if (inst) {
            txForm.instrument = inst;
            txForm.instQuery = inst.name; txForm.instResults = [];
            if (!txForm.channel_org && inst.channel_org) txForm.channel_org = inst.channel_org;
          } else {
            pushToast("error", "未能自动同步该份额，请先用产品页「添加」确认它在库内");
          }
        } catch (e) { pushToast("error", e.message); } finally { txForm.instSearching = false; }
      }
      function replaceTxInstrumentWithSearch() {
        txForm.instrument = null;
        txForm.instResults = [{ __placeholder: true }];
      }

      var reducedMotionText = computed(function () {
        return M.reducedMotion && M.reducedMotion() ? "开启（已自动关闭位移/补间）" : "未开启";
      });
      function selectCalCell(c) {
        if (c.blank || !c.has || c.future) return;
        calSelectedDay.value = (calSelectedDay.value === c.date ? "" : c.date);
      }
      var extraApi = {
        selectCalCell: selectCalCell,
        refOf: function (x) { return Api.refOf(x); },
        reducedMotionText: reducedMotionText,
        loadAll: loadAll,
        todayStr: todayStr,
        cancelTxFlow: cancelTxFlow,
        refreshRepoOnly: refreshRepoOnly,
        loadLogs: loadLogs,
        inlineQuickAddInTx: inlineQuickAddInTx,
        chooseTxResultUnified: chooseTxResultUnified,
        replaceTxInstrumentWithSearch: replaceTxInstrumentWithSearch,
        openQuickQuotaUntargeted: function () {
          openQuotaTextModal(null);
        },
        pullDetailNow: async function (inst) {
          drawer.busy = true;
          try {
            if (inst.provider === "bocwm" && inst.share_code) await Api.syncBocwm([inst.share_code], 1);
            else if (inst.fund_code) await Api.syncFunds([inst.fund_code], 2);
            pushToast("ok", "已尝试同步最新净值");
            closeDrawer();
            await loadAll(true);
            setTimeout(function () { openDetail(inst); }, 150);
          } catch (e) { pushToast("error", "同步失败：" + e.message); } finally { drawer.busy = false; }
        },
        refreshMonitoredQuotaProducts: async function () {
          var codes = instruments.value.filter(function (i) { return i.provider === "bocwm" && i.meta && i.meta.monitor_quota && i.share_code; }).map(function (i) { return i.share_code; });
          syncing.value = true;
          try {
            if (codes.length && Api.mode === "live") await Api.syncBocwm(codes, 1);
            await loadAll(true);
            pushToast("ok", codes.length ? ("已同步 " + codes.length + " 只监控产品的最新净值；额度本身请按渠道实时状态打卡") : "已刷新额度卡片状态");
          } finally { syncing.value = false; }
        },
      };

      /* ---------- 昨日收益自动计算看板 + 建行/工行换品对比台 ---------- */
      var yieldState = reactive({ refreshing: false, showDetail: false });
      var ysSummary = computed(function () { return (ov.value && ov.value.yesterday_summary) || null; });

      async function refreshForYield() {
        if (yieldState.refreshing || syncing.value) return;
        yieldState.refreshing = true;
        try {
          var r = await Api.syncWatchlist();
          await loadAll(true);
          var ys = ysSummary.value || {};
          var staleWarn = !!(r && r.stale_used);
          var baseMsg = (r && r.message) || (Api.mode === "live" ? "持仓净值已巡检更新" : "已重新读取公开快照");
          pushToast(staleWarn ? "info" : "ok", baseMsg + "。已覆盖昨日净值 " + (ys.updated_count || 0) + "/" + (ys.total_count || 0) + " 只");
          yieldState.showDetail = true;
        } catch (e) {
          pushToast("error", "净值刷新未完成：" + (e.message || e));
        } finally {
          yieldState.refreshing = false;
        }
      }

      var picker = reactive({
        channel: "all", poolQ: "", poolLoading: false, poolLoaded: false, bankPool: [], poolSeedState: {},
        ccbQ: "", ccbManager: "", ccbOnlyIncome: false, ccbSort: "date",
        ccbItems: [], ccbTotal: 0, ccbPage: 1, ccbLimit: 20, ccbState: {}, ccbLoading: false, ccbCatalogLoaded: false,
        codeLookup: "", lookupBusy: false, syncingKey: "", catalogSyncProgress: false,
        cmbQ: "", cmbManager: "", cmbRisk: "", cmbOpenOnly: false, cmbSort: "default",
        cmbItems: [], cmbTotal: 0, cmbPage: 1, cmbLimit: 30, cmbState: {}, cmbLoading: false,
        fundBoard: "zq", fundQ: "", fundItems: [], fundBoards: [], fundTotal: 0, fundLoading: false, fundLoaded: false, fundMeta: {},
      });
      var compareList = ref([]);
      try { compareList.value = JSON.parse(localStorage.getItem("navpulse_compare") || "[]") || []; } catch (e) { compareList.value = []; }
      watch(compareList, function (v) { try { localStorage.setItem("navpulse_compare", JSON.stringify(v.slice(0, 4))); } catch (e) {} }, { deep: true });
      var compareModal = reactive({ items: [], loading: false });

      var CHANNELS = [
        { k: "all", t: "精选银行池" },
        { k: "ccb", t: "建设银行在售" },
        { k: "icbc", t: "工商银行" },
        { k: "cmb", t: "招商银行" },
        { k: "cmb_all", t: "招行全平台" },
        { k: "bocwm", t: "中银理财" },
        { k: "fund_rank", t: "基金排行" },
      ];

      var filteredPoolCards = computed(function () {
        var ch = picker.channel, q = (picker.poolQ || "").trim().toLowerCase();
        return (picker.bankPool || []).filter(function (it) {
          if (ch !== "all" && (it.provider || (String(it.provider_key || "").split(":")[0])) !== ch) return false;
          if (!q) return true;
          return String(it.name || "").toLowerCase().indexOf(q) >= 0 ||
            String(it.share_code || "").toLowerCase().indexOf(q) >= 0 ||
            String(it.manager_org || "").toLowerCase().indexOf(q) >= 0;
        });
      });

      function cardKeyOf(it) {
        return it.provider_key || it.key || ("ccb:" + (it.product_code || it.share_code || ""));
      }

      function normalizePoolCard(raw) {
        var pk = raw.provider_key || raw.id;
        var code = raw.share_code || raw.fund_code || (String(pk).split(":")[1]) || "";
        return Object.assign({}, raw, {
          provider_key: pk, id: pk, ref: raw.db_id || pk,
          share_code: code, unit_kind: raw.unit_kind || "nav",
          metrics: raw.metrics || {}, series: raw.series || [],
          income_disclosed: raw.income_disclosed !== false,
        });
      }

      async function loadBankPool() {
        if (picker.poolLoading) return;
        picker.poolLoading = true;
        try {
          var r = await Api.publicBankPool();
          var list = (r.items || []).map(normalizePoolCard);
          if (r.seed_state) picker.poolSeedState = r.seed_state;
          picker.bankPool = list;
          picker.poolLoaded = true;
        } catch (e) {
          pushToast("error", "精选池加载失败：" + (e.message || e));
        } finally {
          picker.poolLoading = false;
        }
      }

      async function selectPickerChannel(ch) {
        picker.channel = ch;
        if (ch === "ccb") {
          if (!picker.poolLoaded) loadBankPool();
          loadCcbCatalog();
          return;
        }
        if (ch === "cmb_all") { loadCmbPool(); return; }
        if (ch === "fund_rank") { loadFundRank(); return; }
        if (!picker.poolLoaded || ch === "all") await loadBankPool();
      }

      async function loadCmbPool() {
        picker.cmbLoading = true;
        try {
          var r = await Api.cmbCatalog({
            keyword: picker.cmbQ, manager: picker.cmbManager, risk: picker.cmbRisk,
            openOnly: picker.cmbOpenOnly, sortBy: picker.cmbSort,
            limit: picker.cmbLimit, offset: (picker.cmbPage - 1) * picker.cmbLimit,
          });
          picker.cmbItems = r.items || [];
          picker.cmbTotal = r.total_filtered || 0;
          picker.cmbState = r.state || {};
        } catch (e) { pushToast("error", "招行全平台目录读取失败：" + (e.message || e)); }
        finally { picker.cmbLoading = false; }
      }
      var _cmbFilterTimer = null;
      watch(function () { return [picker.cmbQ, picker.cmbManager, picker.cmbRisk, picker.cmbOpenOnly, picker.cmbSort]; }, function () {
        if (picker.channel !== "cmb_all") return;
        picker.cmbPage = 1;
        clearTimeout(_cmbFilterTimer);
        _cmbFilterTimer = setTimeout(loadCmbPool, 220);
      });
      function cmbChangePage(d) {
        var np = picker.cmbPage + d;
        if (np < 1 || (np - 1) * picker.cmbLimit >= picker.cmbTotal) return;
        picker.cmbPage = np;
        loadCmbPool();
      }
      async function loadFundRank() {
        picker.fundLoading = true;
        try {
          var r = await Api.fundRank({ board: picker.fundBoard, keyword: picker.fundQ });
          picker.fundItems = r.items || [];
          picker.fundBoards = r.boards || [];
          picker.fundTotal = r.total || 0;
          picker.fundLoaded = true;
        } catch (e) { pushToast("error", "基金排行读取失败：" + (e.message || e)); }
        finally { picker.fundLoading = false; }
      }
      var _fundFilterTimer = null;
      watch(function () { return [picker.fundBoard, picker.fundQ]; }, function () {
        if (picker.channel !== "fund_rank") return;
        clearTimeout(_fundFilterTimer);
        _fundFilterTimer = setTimeout(loadFundRank, 220);
      });
      async function addCmbRowWatch(row) {
        return addPoolCardWatch({ provider_key: "cmb:" + row.c, share_code: row.c, name: row.n, unit_kind: "nav", channel_org: "招商银行" });
      }
      async function addFundRowWatch(row) {
        try {
          var uk = (row.wanshou !== undefined && row.wanshou !== null) ? "income" : "nav";
          var r = await Api.quickAdd(row.code, "天天基金", "fund:" + row.code, uk);
          if (r.ok === false) { pushToast("info", r.reason || r.message || "暂未加入"); return; }
          pushToast("ok", r.message || ("已添加「" + row.name + "」到自选"));
          await loadAll(true);
        } catch (e) { pushToast("error", "添加基金失败：" + (e.message || e)); }
      }
      function fundExtUrl(code) { return "https://fund.eastmoney.com/" + String(code || "") + ".html"; }

      async function loadCcbCatalog() {
        picker.ccbLoading = true;
        try {
          var r = await Api.ccbCatalog({
            keyword: picker.ccbQ, manager: picker.ccbManager, only_income: picker.ccbOnlyIncome,
            sort_by: picker.ccbSort, limit: picker.ccbLimit, offset: (picker.ccbPage - 1) * picker.ccbLimit,
          });
          picker.ccbItems = r.items || [];
          picker.ccbTotal = r.total_filtered || 0;
          picker.ccbState = r.state || {};
          picker.ccbCatalogLoaded = true;
        } catch (e) {
          pushToast("error", "建行目录读取失败：" + (e.message || e));
        } finally {
          picker.ccbLoading = false;
        }
      }

      var _ccbFilterTimer = null;
      watch(function () { return [picker.ccbQ, picker.ccbManager, picker.ccbOnlyIncome, picker.ccbSort]; }, function () {
        clearTimeout(_ccbFilterTimer);
        _ccbFilterTimer = setTimeout(function () {
          if (view.value === "products" && picker.channel === "ccb") {
            picker.ccbPage = 1;
            loadCcbCatalog();
          }
        }, 260);
      }, { deep: true });

      function ccbChangePage(delta) {
        var np = picker.ccbPage + delta;
        if (np < 1 || (np - 1) * picker.ccbLimit >= picker.ccbTotal) return;
        picker.ccbPage = np;
        loadCcbCatalog();
      }

      var _ccbPollTimer = null;
      function stopCcbPolling() { if (_ccbPollTimer) { clearInterval(_ccbPollTimer); _ccbPollTimer = null; } }
      async function startCcbFullCatalog() {
        try {
          var r = await Api.ccbCatalogRefresh({});
          if (r.ok === false) { pushToast("info", r.message || "无需手动刷新"); return; }
          picker.catalogSyncProgress = true;
          pushToast("ok", "已在后台按礼貌限速分批拉取建行全量目录（约 8,000 只），你可以边看边刷");
          stopCcbPolling();
          _ccbPollTimer = setInterval(async function () {
            if (view.value !== "products" || picker.channel !== "ccb") { stopCcbPolling(); picker.catalogSyncProgress = false; return; }
            try {
              var st = await Api.ccbCatalogProgress();
              if (st.running) {
                picker.ccbState = Object.assign({}, picker.ccbState, st);
              } else {
                stopCcbPolling();
                picker.catalogSyncProgress = false;
                await loadCcbCatalog();
                pushToast("ok", "建行目录本轮后台拉取完成，已缓存 " + (st.cached_count || 0) + " 只");
              }
            } catch (e) {}
          }, 4000);
        } catch (e) {
          pushToast("error", "启动失败：" + (e.message || e));
        }
      }

      async function lookupCcbByCode() {
        var code = (picker.codeLookup || "").trim();
        if (!code) { pushToast("info", "请先粘贴建行产品代码（17 位，如 JXFXZDCY30D070302）"); return; }
        if (picker.lookupBusy) return;
        picker.lookupBusy = true;
        try {
          var r = await Api.ccbLookupCode(code, "建设银行");
          if (r.ok === false) {
            pushToast("info", r.reason || r.message || "未查到该产品代码", {
              actionLabel: mode.value === "live" ? undefined : "手动建档",
              onAction: mode.value === "live" ? undefined : function () {
                return Api.quickAdd(code, "建设银行", "ccb:" + code, "nav").then(function () {
                  pushToast("ok", "已按代码 " + code + " 在本地建档并加入自选，请点击「补录净值」录入最近净值");
                  return loadAll(true);
                });
              },
            });
            return;
          }
          var res = r.result || r.added || {};
          pushToast("ok", r.message || ("已同步「" + (res.name || code) + "」，净值日期 " + (res.as_of || "")), {
            actionLabel: "记一笔",
            onAction: function () { return buyItem({ provider_key: res.provider_key || ("ccb:" + code), name: res.name || code, unit_kind: res.unit_kind || "nav", asset_type: "bank_wealth", channel_org: "建设银行" }); },
          });
          picker.codeLookup = "";
          await loadCcbCatalog();
          if (picker.poolLoaded) await loadBankPool();
        } catch (e) {
          pushToast("error", "按代码查建行失败：" + (e.message || e));
        } finally {
          picker.lookupBusy = false;
        }
      }

      async function seedPoolNow() {
        if (mode.value !== "live") return;
        try {
          var r = await Api.seedPublicBankPool();
          pushToast("ok", (r && r.message) || "已在后台拉取精选银行池（不加入你的个人自选），约 1~2 分钟自动入库");
          var tries = 0;
          var tm = setInterval(async function () {
            tries += 1;
            await loadBankPool();
            if (!((picker.poolSeedState || {}).running) || tries > 50) {
              clearInterval(tm);
              await loadBankPool();
              pushToast("ok", "精选银行池已刷新，可点击任一产品对比或记账");
            }
          }, 5000);
        } catch (e) { pushToast("error", e.message || String(e)); }
      }

      function isCompared(key) {
        return compareList.value.some(function (x) { return x.key === key; });
      }

      function toggleCompare(raw) {
        var key = cardKeyOf(raw);
        if (!key || key === "ccb:undefined") return;
        var idx = compareList.value.findIndex(function (x) { return x.key === key; });
        if (idx >= 0) {
          var removed = compareList.value[idx];
          compareList.value.splice(idx, 1);
          pushToast("info", "已移出对比：「" + (removed.name || removed.code || key) + "」", {
            actionLabel: "撤销",
            onAction: function () { if (!isCompared(key)) compareList.value.push(removed); },
          });
          return;
        }
        if (compareList.value.length >= 4) {
          pushToast("info", "最多同时并排对比 4 只；点已选胶囊上的 × 即可替换");
          return;
        }
        var m = raw.metrics || {};
        compareList.value.push({
          key: key,
          name: raw.name || raw.title || raw.n || key,
          code: raw.share_code || raw.product_code || raw.c || key.split(":").slice(1).join(":"),
          unit_kind: raw.unit_kind || raw.k || (m.wanshou !== undefined && m.wanshou !== null ? "income" : "nav"),
          asset_type: raw.asset_type || "bank_wealth",
          channel_org: raw.channel_org || "",
          manager: raw.manager_short || raw.m || raw.manager_org || "",
          catalog_wanshou: raw.wanshou !== undefined ? raw.wanshou : null,
          catalog_yield7d: raw.yield7d_pct !== undefined ? raw.yield7d_pct : null,
          catalog_nav: raw.unit_nav !== undefined ? raw.unit_nav : null,
          catalog_date: raw.nav_date || raw.d || "",
          detail_url: raw.detail_url || "",
        });
      }

      function removeCompareKey(key) {
        compareList.value = compareList.value.filter(function (x) { return x.key !== key; });
      }

      async function openCompareModal() {
        if (!compareList.value.length) return;
        modal.type = "compare"; modal.error = ""; modal.busy = false;
        compareModal.loading = true; compareModal.items = [];
        try {
          var r = await Api.compareInstruments(compareList.value.map(function (x) { return x.key; }));
          var found = {};
          (r.items || []).forEach(function (it) { found[it.provider_key || it.id] = it; });
          var ordered = [];
          compareList.value.forEach(function (meta) {
            var f = found[meta.key];
            if (f) {
              ordered.push(Object.assign({ asset_type: "bank_wealth", detail_url: meta.detail_url || f.detail_url || "" }, f, { name: f.name || meta.name }));
            } else {
              // 目录行尚未拉取完整历史序列时，仍把官方目录最新万份收益/净值并列展示并标注来源
              ordered.push({
                provider_key: meta.key, name: meta.name, share_code: meta.code, asset_type: "bank_wealth",
                unit_kind: meta.unit_kind, manager_org: meta.manager, channel_org: meta.channel_org, risk_level: "",
                catalog_only: true, income_disclosed: meta.unit_kind !== "income" || meta.catalog_wanshou !== null,
                metrics: {
                  as_of: meta.catalog_date || null, wanshou: meta.catalog_wanshou, yield7d_pct: meta.catalog_yield7d,
                  unit_nav: meta.catalog_nav,
                },
                detail_url: meta.detail_url || (meta.key.indexOf("ccb:") === 0 ? "https://sinfo.ccb.com/cn/finance/products/net_value/detail.html?IvsmPd_ECD=" + encodeURIComponent(meta.code) : ""),
                extra_metrics: {},
              });
            }
          });
          compareModal.items = ordered;
        } catch (e) {
          pushToast("error", "加载对比数据失败：" + (e.message || e));
        } finally {
          compareModal.loading = false;
        }
      }

      async function buyItem(item) {
        var found = instruments.value.find(function (i) { return i.provider_key === item.provider_key || String(i.id) === String(item.db_id || item.ref); });
        closeModal(true);
        if (!found && mode.value === "live" && item.provider_key) {
          try {
            pushToast("info", "正在把「" + (item.name || item.provider_key) + "」同步入库并打开记账…");
            var code = item.share_code || String(item.provider_key).split(":").slice(1).join(":");
            await Api.quickAdd(code, item.channel_org || "", item.provider_key);
            instruments.value = await Api.listInstruments();
            found = instruments.value.find(function (i) { return i.provider_key === item.provider_key; });
          } catch (e) {}
        }
        openTxModalFor(found || {
          provider_key: item.provider_key, asset_type: item.asset_type || "bank_wealth",
          name: item.name || item.provider_key, unit_kind: item.unit_kind || "nav",
          share_code: item.share_code || item.code || "", channel_org: item.channel_org || "建设银行", confirm_t: 1,
        });
      }

      async function addPoolCardWatch(card) {
        try {
          var pk = cardKeyOf(card);
          var code = card.share_code || card.code || pk.split(":").slice(1).join(":");
          var r = await Api.quickAdd(code, card.channel_org || "", pk, card.unit_kind);
          if (r.ok === false) { pushToast("info", r.reason || r.message || "暂未加入"); return; }
          pushToast("ok", r.message || "已加入自选", { actionLabel: "记一笔", onAction: function () { return buyItem(card); } });
          await loadAll(true);
          await loadBankPool();
        } catch (e) { pushToast("error", "加入自选失败：" + (e.message || e)); }
      }

      async function syncPoolCard(card) {
        var pk = cardKeyOf(card);
        if (picker.syncingKey) return;
        if (mode.value !== "live") {
          pushToast("info", "静态门户的公开净值随每日快照更新；可点「+自选」后在本地记持仓");
          return;
        }
        picker.syncingKey = pk;
        try {
          await Api.refreshInstrument(card.db_id || pk);
          await loadBankPool();
          pushToast("ok", "「" + card.name + "」已同步最新披露数据");
        } catch (e) { pushToast("error", "同步失败：" + (e.message || e)); } finally { picker.syncingKey = ""; }
      }

      async function syncCcbRowAndCompare(row) {
        var key = "ccb:" + row.product_code;
        if (!isCompared(row)) toggleCompare(Object.assign({}, row, { provider_key: key, share_code: row.product_code }));
        if (mode.value !== "live") { openCompareModal(); return; }
        try {
          pushToast("info", "正在拉取「" + (row.name || row.product_code) + "」完整历史曲线，用于精确对比…");
          await Api.syncBank("ccb", row.product_code, 1, "建设银行");
          await loadBankPool();
          openCompareModal();
        } catch (e) {
          pushToast("error", "拉取曲线失败（将按目录当前值对比）：" + (e.message || e));
          openCompareModal();
        }
      }

      function openDetailSafe(card) {
        var k = cardKeyOf(card);
        var found = instruments.value.find(function (i) { return i.provider_key === k; });
        if (found) { openDetail(found); return; }
        if (mode.value === "live") {
          syncPoolCard(card).then(function () { openDetailByProviderKey(k); });
        } else {
          openDetailByProviderKey(k);
        }
      }

      async function openDetailByProviderKey(pk) {
        try {
          instruments.value = await Api.listInstruments();
          var found = instruments.value.find(function (i) { return i.provider_key === pk; });
          if (found) openDetail(found);
          else pushToast("info", "该产品尚未拉取完整净值序列到当前库，可点「同步」或「补净值」后查看曲线。");
        } catch (e) { pushToast("error", e.message || String(e)); }
      }

      watch(view, function (v) {
        if (v === "products") {
          if (!picker.poolLoaded) loadBankPool();
          if (picker.channel === "ccb" && !picker.ccbCatalogLoaded) loadCcbCatalog();
          if (picker.channel === "cmb_all") loadCmbPool();
          if (picker.channel === "fund_rank") loadFundRank();
        }
      });
      var poolSeriesKeys = computed(function () {
        var s = new Set();
        (picker.bankPool || []).forEach(function (it) {
          if (it.series && it.series.length >= 2) s.add(cardKeyOf(it));
        });
        return s;
      });

      onBeforeUnmount(function () { stopCcbPolling(); });

      /* ---------- 零后端账本口令备份/恢复 + PWA 添加到主屏幕引导 ---------- */
      var isWeChat = /MicroMessenger/i.test(navigator.userAgent || "");
      var isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent || "") || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      var tokenState = reactive({ tab: "export", out: "", input: "", password: "", busy: false, preview: null, error: "" });
      var DEFAULT_SYNC_ENDPOINT = "https://navpulse-sync-web.pages.dev";
      var syncState = reactive({ endpoint: DEFAULT_SYNC_ENDPOINT, passphrase: "", busy: false, enabled: false, statusText: "", lastSyncAt: "", lastError: "", rev: 0 });

      function refreshSyncState() {
        try {
          var st = Api.syncStatus();
          syncState.enabled = !!st.enabled;
          if (st.endpoint) syncState.endpoint = st.endpoint;
          else if (!syncState.endpoint) syncState.endpoint = DEFAULT_SYNC_ENDPOINT;
          syncState.lastSyncAt = st.lastSyncAt || "";
          syncState.lastError = st.lastError || "";
          syncState.rev = st.rev || 0;
        } catch (e) {}
      }
      function openSyncTab() { refreshSyncState(); tokenState.tab = "sync"; }
      function enableSyncNow() {
        if (syncState.busy) return;
        syncState.busy = true;
        (async function () {
          try {
            var r = await Api.syncConfigure(syncState.endpoint, syncState.passphrase, {});
            if (r.ok === false) { pushToast("error", r.message || "同步配置失败"); return; }
            syncState.enabled = true;
            refreshSyncState();
            pushToast("ok", r.message || "多端自动同步已开启");
            try { await loadAll(true); } catch (e) {}
          } catch (e) { pushToast("error", "开启同步失败：" + (e.message || e)); }
          finally { syncState.busy = false; }
        })();
      }
      function disableSyncNow() {
        var r = Api.syncDisable();
        syncState.enabled = false; syncState.lastSyncAt = ""; syncState.lastError = "";
        pushToast("info", (r && r.message) || "已关闭自动同步");
      }
      async function manualSyncNow() {
        if (syncState.busy) return;
        syncState.busy = true;
        try {
          var r = await Api.syncNow({});
          if (r.ok === false) pushToast("error", r.message || "同步失败");
          else pushToast("ok", r.changed ? "已同步并合并最新数据" : "已是最新");
          refreshSyncState();
        } catch (e) { pushToast("error", "同步失败：" + (e.message || e)); }
        finally { syncState.busy = false; }
      }
      function setupAutoSync() {
        if (Api.mode === "live") return;
        refreshSyncState();
        window.addEventListener("navpulse-sync-applied", function () {
          try { loadAll(true); } catch (e) {}
          refreshSyncState();
        });
        window.addEventListener("navpulse-sync-status", function (ev) {
          var d = (ev && ev.detail) || {};
          if (d.status) {
            syncState.lastError = d.status.lastError || "";
            syncState.lastSyncAt = d.status.lastSyncAt || "";
            syncState.rev = d.status.rev || 0;
          }
          if (d.ok === false && d.message && syncState.enabled) {
            if (!window.__npSyncErrShown || window.__npSyncErrShown !== d.message) {
              window.__npSyncErrShown = d.message;
              pushToast("info", "自动同步暂未成功：" + String(d.message).slice(0, 80));
            }
          }
        });
        var trigger = function () {
          try { if (Api.syncStatus().enabled && !document.hidden) Api.syncNow({ silent: true }).catch(function () {}); } catch (e) {}
        };
        setTimeout(trigger, 900);
        document.addEventListener("visibilitychange", function () { if (!document.hidden) trigger(); });
        setInterval(trigger, 60000);
      }
      var _undoBeforeTokenRestore = null;

      function openTokenModal(tab) {
        tokenState.tab = tab || "export";
        tokenState.error = ""; tokenState.preview = null;
        refreshSyncState();
        modal.type = "ledgerToken"; modal.busy = false; modal.error = "";
      }

      function copyTextFallback(text) {
        if (navigator.clipboard && window.isSecureContext) {
          return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () { return false; });
        }
        return Promise.resolve(false);
      }

      async function genLedgerTokenNow() {
        if (tokenState.busy) return;
        tokenState.busy = true; tokenState.error = "";
        try {
          var r = await Api.exportLedgerToken(tokenState.password);
          tokenState.out = r.token;
          var okCopy = await copyTextFallback(r.token);
          pushToast(okCopy ? "ok" : "info", okCopy
            ? (r.encrypted ? "加密口令已复制！记住你的密码，发到文件传输助手也只有密码才能解开" : "普通编码口令已复制（未加密，含持仓明细，请只发给自己保存）")
            : "口令已生成。请全选下方文本框手动复制保存");
        } catch (e) {
          tokenState.error = "生成口令失败：" + (e.message || e);
        } finally {
          tokenState.busy = false;
        }
      }

      async function copyLedgerTokenText() {
        if (!tokenState.out) return;
        var okCopy = await copyTextFallback(tokenState.out);
        pushToast(okCopy ? "ok" : "info", okCopy ? "已复制到剪贴板" : "请全选文本框内容手动复制");
      }

      async function previewLedgerTokenNow() {
        tokenState.error = ""; tokenState.preview = null;
        if (!tokenState.input.trim()) { tokenState.error = "请先粘贴账本口令"; return; }
        tokenState.busy = true;
        try {
          var r = await Api.decodeLedgerTokenPreview(tokenState.input, tokenState.password);
          tokenState.preview = r;
        } catch (e) {
          tokenState.error = "口令解析失败：" + (e.message || e);
        } finally {
          tokenState.busy = false;
        }
      }

      async function applyLedgerTokenNow() {
        if (!tokenState.preview || tokenState.busy) return;
        tokenState.busy = true; tokenState.error = "";
        try {
          _undoBeforeTokenRestore = (Api.mode === "snapshot" && Api.captureLocalSlice) ? Api.captureLocalSlice() : null;
          await Api.importLedgerTokenPayload(tokenState.preview.payload);
          await loadAll(true);
          closeModal(true);
          pushToast("ok", "账本已从口令恢复（流水、自选、规则已同步到本设备）", {
            actionLabel: _undoBeforeTokenRestore ? "撤销恢复" : undefined,
            onAction: _undoBeforeTokenRestore ? function () {
              Api.restoreLocalSlice(_undoBeforeTokenRestore);
              return loadAll(true).then(function () { pushToast("info", "已撤销恢复，回到恢复前的账本状态"); });
            } : undefined,
          });
        } catch (e) {
          tokenState.error = "恢复失败：" + (e.message || e);
        } finally {
          tokenState.busy = false;
        }
      }

      async function installPwaNative() {
        var ev = window.__npDeferredInstallPrompt;
        if (ev && ev.prompt) {
          ev.prompt();
          try {
            var choice = await ev.userChoice;
            if (choice && choice.outcome === "accepted") {
              window.__npDeferredInstallPrompt = null;
              pushToast("ok", "已开始安装到桌面，安装后点开图标就是全屏使用");
              return;
            }
          } catch (e) {}
        }
        tokenState.tab = "install";
        pushToast("info", "按下方对应你手机的 3 步提示操作，1 分钟内即可放到桌面");
      }

      function openCcbQuick() {
        go("products");
        selectPickerChannel("ccb");
      }

      return Object.assign(extraApi, {
        yieldState, ysSummary, refreshForYield,
        tokenState, isWeChat, isIOS, openTokenModal, genLedgerTokenNow, copyLedgerTokenText, previewLedgerTokenNow, applyLedgerTokenNow, installPwaNative, openCcbQuick, syncState, openSyncTab, enableSyncNow, disableSyncNow, manualSyncNow, refreshSyncState,
        picker, CHANNELS, filteredPoolCards, loadBankPool, selectPickerChannel, loadCcbCatalog, loadCmbPool, cmbChangePage, loadFundRank, addCmbRowWatch, addFundRowWatch, fundExtUrl,
        ccbChangePage, startCcbFullCatalog, lookupCcbByCode, seedPoolNow,
        compareList, compareModal, isCompared, toggleCompare, removeCompareKey, openCompareModal,
        buyItem, addPoolCardWatch, syncPoolCard, syncCcbRowAndCompare, openDetailSafe, cardKeyOf, poolSeriesKeys,
        ICONS, icon, ready, bootError, mode, view, navItems, viewTitles, theme, colorScheme, hideAmounts,
        toggleTheme, toggleColorScheme, toggleHideAmounts, go, toasts, dismissToast, runToastAction,
        ov, instruments, rules, alerts, signalsData, repoRates, logs, settings, overviewLoading, syncing, lastRefreshAt, overviewError,
        periodPreset, setPeriod, trendChartOption, allocChartOption,
        calMonth, calMap, calPositions, calLoading, calSelectedDay, calendarCells, selectedDayItems, shiftMonth,
        guideDismissed, guideSteps, allGuideDone, dismissGuide, doSyncAll,
        needToken, tokenInput, saveToken, menuOpen,
        quickQuery, quickResults, quickSearching, quickOpen, addingKey, quickAddFromItem, quickAddFromTopBar, submitQuickBar,
        modal, drawer, closeModal, closeDrawer,
        addState, filteredAddItems, openAddModal, addCandidate, manualAddProduct,
        txForm, selectedPositionForTx, txIsBalance, txExpectedDate, txAfterCutoffAuto, txSubmitHint,
        openTxModalFor, openTxModalByKey, chooseTxResult, recalcFrom, fillAllSell, submitTx,
        confirmForm, openConfirmTx, submitConfirmTx, removeTxWithUndo,
        ledgerTab, ledgerAssetFilter, ledgerQuery, ledgerTabs, positionsFiltered, pendingTxs,
        watchFilter, watchSort, watchQuery, watchListView, toggleWatch,
        detailState, detailChartOption, openDetail,
        quotaDraft, quotaCards, openQuotaMonitorAdd, quickQuotaStamp, toggleQuotaRule,
        quotaTextForm, openQuotaTextModal, parseQuotaTextNow, saveQuotaFromModal, STATUS_OPTS,
        signalTab, signalToneFilter, filteredSignals,
        ruleForm, isQuotaMetric, openRuleModal, onRuleMetricChange, submitRule, toggleRuleEnabled, deleteRuleWithUndo, runRulesManual,
        openAlertsDrawer, ackOne, ackAll,
        demoBusy, seedDemoWithUndo, clearDemoConfirm, dangerForm, runDanger, deleteInstrumentFlow, selectableInstruments,
        calcTab, calc, calcResults, ASSET_LABELS, METRIC_LABELS, OP_LABELS,
        syncInputFunds, syncInputBoc, syncDetail, runManualSyncFunds, runManualSyncBoc, syncBocCatalogNow,
        csvState, onCsvFile, onCsvPaste, runCsvImport, downloadTxCsv, downloadBackupJson, importBackupState, onBackupFile, runImportBackup,
        manualNavForm, selectedManualNavInst, openManualNavModal, submitManualNav,
        settingsBusy, saveNotifySettings, testNotifyPush, openHelpSection, toggleHelp, motionFpsReport, motionTesting, runMotionBench,
        money, moneySigned, fmtNum, fmtPct, pctTxt, trendClass, assetLabel, metricLabel, opLabel, sideLabel, humanSecondsAgo,
      });
    },
    template: `
<div>
  <div v-if="bootError" class="boot-screen">
    <div class="card" style="max-width:520px">
      <div class="card-head"><div class="card-title">页面初始化未成功</div></div>
      <div class="card-body">
        <p class="muted small">{{ bootError }}</p>
        <p class="small muted">如果你是通过本地后端打开，请确认先运行了 run_local.py；如果是静态发布页，请确认 data/snapshot.json 已随站点一起发布。</p>
        <button class="btn btn-primary" onclick="location.reload()">重新加载页面</button>
      </div>
    </div>
  </div>

  <div v-else-if="!ready" class="boot-screen">
    <div class="skeleton-block" style="width:56px;height:56px;border-radius:16px"></div>
    <div class="skeleton-block" style="width:180px;height:14px;border-radius:8px"></div>
    <p class="muted small">正在核对账本与公开数据…</p>
  </div>

  <div v-else class="app-shell">
    <!-- 桌面/平板侧边栏 -->
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-mark">N</div>
        <div>
          <div class="brand-title">份额观测台</div>
          <div class="brand-sub">NavPulse · 自主台账</div>
        </div>
      </div>
      <nav class="nav-list" aria-label="主导航">
        <button v-for="n in navItems" :key="n.key" class="nav-item" :class="{ active: view === n.key }" @click="go(n.key)">
          <span class="nav-icon" v-html="icon(n.key)"></span>
          <span>{{ n.label }}</span>
          <span v-if="n.key === 'signals' && ov.unread_alerts" class="nav-badge">{{ ov.unread_alerts }}</span>
        </button>
      </nav>
      <div class="sidebar-foot">
        <div class="status-pill" :class="mode === 'live' ? 'ok' : 'warn'">
          <span class="dot" :class="mode === 'live' ? 'green' : 'amber'"></span>
          <span>{{ mode === 'live' ? '本机实时账本模式' : '公开静态门户模式' }}</span>
        </div>
        <p class="small muted" style="margin-top:10px;line-height:1.55">
          {{ mode === 'live' ? '账本数据保存在你自己的本地 SQLite 数据库，不上传云端。' : '公开行情来自快照；你录入的持仓只存在当前浏览器，不会上传到网站服务器。' }}
        </p>
      </div>
    </aside>

    <div class="main-area">
      <header class="topbar">
        <div class="topbar-left">
          <div class="topbar-title">{{ viewTitles[view] ? viewTitles[view][0] : '' }}</div>
          <div class="topbar-sub">{{ viewTitles[view] ? viewTitles[view][1] : '' }}</div>
        </div>
        <div class="topbar-actions">
          <div class="search-pill" style="position:relative">
            <input class="input" v-model="quickQuery" placeholder="粘贴代码快速添加" @keyup.enter="submitQuickBar" @focus="quickOpen = quickResults.length > 0" aria-label="快速添加产品" />
            <div v-if="quickOpen && quickResults.length && quickQuery.trim()" class="dropdown-menu" style="left:0;right:0;width:min(480px,92vw);max-height:360px;overflow:auto">
              <div v-for="(it, i) in quickResults" :key="i" class="search-row">
                <div style="min-width:0">
                  <div style="font-weight:600;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">{{ it.title }}</div>
                  <div class="small muted">{{ it.code_label }} · {{ it.source_tag || it.subtitle }}</div>
                </div>
                <button class="btn btn-sm btn-primary" :disabled="addingKey === (it.fund_code || it.share_code || it.code_label)" @click="quickAddFromTopBar(it)">
                  {{ addingKey === (it.fund_code || it.share_code || it.code_label) ? '添加中…' : (it.in_db ? '同步' : '添加') }}
                </button>
              </div>
            </div>
          </div>
          <button class="icon-btn" :class="{ active: hideAmounts }" :title="hideAmounts ? '显示金额' : '隐藏金额（公共场合防窥）'" @click="toggleHideAmounts"><span v-html="ICONS.eye"></span></button>
          <button class="icon-btn" title="切换浅色 / 深色主题" @click="toggleTheme"><span v-html="theme === 'dark' ? ICONS.sun : ICONS.moon"></span></button>
          <button class="icon-btn" style="position:relative" title="消息中心" @click="openAlertsDrawer">
            <span v-html="ICONS.bell"></span>
            <span v-if="ov.unread_alerts" class="nav-badge" style="position:absolute;top:-3px;right:-3px">{{ ov.unread_alerts }}</span>
          </button>
          <button class="btn btn-primary" @click="openTxModalFor(null)">+ 记一笔</button>
        </div>
      </header>

      <!-- 非阻断式访问令牌提示条 -->
      <div v-if="needToken" class="banner-note warn" style="margin:10px 24px 0">
        <span>后端启用了访问口令（NAVPULSE_ACCESS_TOKEN）。请输入访问口令继续，口令只保存在当前标签页会话。</span>
        <input type="password" class="input" style="width:180px;padding:5px 9px" v-model="tokenInput" placeholder="输入访问口令" @keyup.enter="saveToken" />
        <button class="btn btn-sm btn-primary" @click="saveToken">验证</button>
      </div>

      <main class="view-container">
        <div v-if="overviewLoading || syncing" class="loading-line" aria-hidden="true"></div>

        <!-- 首次引导条（不弹窗、可关闭、真实状态自动打勾） -->
        <div v-if="!guideDismissed && view === 'overview'" class="guide-bar card" style="margin-bottom:16px;padding:12px 16px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
          <div class="inline-actions">
            <span class="badge badge-blue">三步拥有自己的数据门户</span>
            <span v-for="(s, i) in guideSteps" :key="i" class="guide-step chip" :class="{ active: s.done, done: s.done }" @click="go(s.view)" style="cursor:pointer">
              {{ s.done ? '✓' : (i + 1) }} {{ s.text }}
            </span>
          </div>
          <div class="inline-actions">
            <button v-if="!ov.totals.holding_count" class="btn btn-sm btn-secondary" :disabled="demoBusy" @click="seedDemoWithUndo">{{ demoBusy ? '载入中…' : '先看 30 秒演示账本' }}</button>
            <button class="icon-btn" title="不再显示引导" @click="dismissGuide"><span v-html="ICONS.close"></span></button>
          </div>
        </div>

        <!-- 模式与数据时点提示（界面自己说明自己） -->
        <div v-if="mode !== 'live'" class="banner-note info" style="margin-bottom:16px">
          <div>
            <strong>你正在查看免费公开门户（静态托管）。</strong>
            公开净值快照更新于 {{ ov.snapshot_generated_at || '由定时任务更新' }}；你的个人账本与提醒规则仅保存在当前浏览器，不会上传到服务器。
          </div>
        </div>
        <div v-if="overviewError" class="banner-note warn" style="margin-bottom:16px">
          <span>读取数据遇到问题：{{ overviewError }}</span>
          <button class="btn btn-sm btn-secondary" @click="loadAll(false)">重试</button>
        </div>

        <transition name="view" mode="out-in">
          <!-- ==================== 1. 总览 ==================== -->
          <div v-if="view === 'overview'" key="overview">
            <div class="card" style="margin-bottom:16px">
              <div class="card-head" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
                <div>
                  <div class="card-title">核心资产概览</div>
                  <div class="card-sub">在途资金单独列出，不计入已确认市值；区间收益剔除申赎本金流动</div>
                </div>
                <div class="inline-actions">
                  <button class="btn btn-sm btn-ghost" title="导出账本口令防丢、恢复账本或添加到手机桌面" @click="openTokenModal('export')">备份 / 装到手机</button>
                  <div class="seg" role="tablist">
                    <button v-for="p in [{k:'7',t:'近7天'},{k:'30',t:'近30天'},{k:'month',t:'本月'},{k:'year',t:'今年'}]" :key="p.k" class="seg-btn" :class="{ active: periodPreset === p.k }" @click="setPeriod(p.k)">{{ p.t }}</button>
                  </div>
                </div>
              </div>
              <div class="card-body">
                <div class="grid-kpi">
                  <div class="kpi-card">
                    <div class="kpi-label">总资产（含在途）</div>
                    <div class="kpi-value"><AnimNumber :value="ov.totals.total_assets || 0" :isMoney="true" prefix="¥" /></div>
                    <div class="kpi-foot">已确认市值 ¥{{ money(ov.totals.confirmed_market_value || 0) }} + 在途 ¥{{ money(ov.totals.in_transit || 0) }}</div>
                  </div>
                  <div class="kpi-card">
                    <div class="kpi-label">区间收益（{{ periodPreset === 'year' ? '今年以来' : (periodPreset === 'month' ? '本月以来' : '所选区间') }}）</div>
                    <div class="kpi-value" :class="trendClass(ov.totals.period_gain)"><AnimNumber :value="ov.totals.period_gain || 0" :isMoney="true" prefix="¥" /></div>
                    <div class="kpi-foot">修正 Dietz：{{ pctTxt(ov.totals.period_dietz_pct) }} · XIRR 年化：{{ pctTxt(ov.totals.period_xirr_pct) }}</div>
                  </div>
                  <div class="kpi-card">
                    <div class="kpi-label">持仓累计总盈亏</div>
                    <div class="kpi-value" :class="trendClass(ov.totals.total_pnl)"><AnimNumber :value="ov.totals.total_pnl || 0" :isMoney="true" prefix="¥" /></div>
                    <div class="kpi-foot">浮动 ¥{{ money(ov.totals.float_pnl || 0) }} + 已实现 ¥{{ money(ov.totals.realized_pnl || 0) }} + 分红 ¥{{ money(ov.totals.dividend_income || 0) }}</div>
                  </div>
                  <div class="kpi-card">
                    <div class="kpi-label">账本健康度</div>
                    <div class="kpi-value" style="font-size:22px">
                      <span v-if="Math.abs(ov.totals.reconcile_diff || 0) < 0.02" class="badge badge-ok">✓ 账目自动对平</span>
                      <span v-else class="badge badge-risk">差额 ¥{{ money(ov.totals.reconcile_diff) }}</span>
                    </div>
                    <div class="kpi-foot">在管持仓 {{ ov.totals.holding_count || 0 }} 项 · 待确认流水 {{ ov.pending_count || 0 }} 笔</div>
                  </div>
                </div>

                <!-- 昨日收益自动计算看板 -->
                <div v-if="ysSummary" class="yield-board" style="margin-top:16px;padding:14px 16px;border-radius:14px;border:1px solid rgba(44,75,117,.12);background:rgba(44,75,117,.035)">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:14px;flex-wrap:wrap">
                    <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap">
                      <div>
                        <div class="kpi-label">昨日（{{ ysSummary.expected_date }}）收益合计{{ ysSummary.updated_count ? '（仅含已出昨日净值的产品）' : '（昨日净值尚未披露）' }}</div>
                        <div v-if="ysSummary.updated_count > 0" class="kpi-value" style="font-size:28px" :class="trendClass(ysSummary.yesterday_settled_gain)">
                          <AnimNumber :value="ysSummary.yesterday_settled_gain || 0" :isMoney="true" prefix="¥" signed />
                        </div>
                        <div v-else class="kpi-value" style="font-size:24px;color:var(--text-muted,#6B7684)">等待披露</div>
                      </div>
                      <div style="border-left:1px solid rgba(127,127,127,.16);padding-left:18px">
                        <div class="small muted">各持仓最近一期净值收益合计（参考）</div>
                        <div class="num" style="font-size:18px;font-weight:700;margin:4px 0" :class="trendClass(ysSummary.latest_gain_total)">{{ moneySigned(ysSummary.latest_gain_total) }}</div>
                        <div class="tag-row" style="margin-top:4px">
                          <span class="badge badge-ok">已出昨日 {{ ysSummary.updated_count }}/{{ ysSummary.total_count }} 只</span>
                          <span v-if="ysSummary.stale_count" class="badge badge-warn">昨日待披露 {{ ysSummary.stale_count }} 只</span>
                        </div>
                      </div>
                    </div>
                    <div class="inline-actions">
                      <button class="btn btn-sm btn-secondary" @click="openCcbQuick">看建行在售万份收益</button>
                      <button v-if="ysSummary.items && ysSummary.items.length" class="btn btn-sm btn-ghost" @click="yieldState.showDetail = !yieldState.showDetail">{{ yieldState.showDetail ? '收起明细' : '逐只看明细' }}</button>
                      <button class="btn btn-sm btn-primary" :disabled="yieldState.refreshing" @click="refreshForYield">{{ yieldState.refreshing ? '正在同步净值…' : '立即同步并计算昨日收益' }}</button>
                    </div>
                  </div>
                  <transition name="fade">
                    <div v-if="yieldState.showDetail && ysSummary.items.length" class="yield-detail-list" style="margin-top:12px;border-top:1px dashed rgba(127,127,127,.18);padding-top:10px">
                      <div v-for="it in ysSummary.items" :key="it.key" class="yield-detail-row" style="display:flex;justify-content:space-between;align-items:center;padding:7px 0;gap:10px;border-bottom:1px solid rgba(127,127,127,.06)">
                        <div style="min-width:0">
                          <div style="font-weight:600;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ it.name }}</div>
                          <div class="small muted" v-if="it.is_updated_to_yesterday">归属日 {{ it.target_date }}<span v-if="it.span_days > 1">（较上次净值跨 {{ it.span_days }} 天）</span><span v-if="it.unit_kind === 'income'"> · 万份收益估算</span></div>
                          <div class="small muted" v-else>昨日净值待披露 · 最近一期归属日 {{ it.val_date }}</div>
                        </div>
                        <div style="text-align:right;flex-shrink:0">
                          <template v-if="it.is_updated_to_yesterday">
                            <div class="num" style="font-weight:700" :class="trendClass(it.target_gain)">{{ moneySigned(it.target_gain) }}</div>
                            <div class="small" style="color:#1D8A63">昨日已出</div>
                          </template>
                          <template v-else>
                            <div class="num small muted" style="font-weight:600">最近一期 {{ moneySigned(it.latest_gain) }}</div>
                            <div class="small" style="color:#C8821A">昨日待披露</div>
                          </template>
                        </div>
                      </div>
                    </div>
                  </transition>
                  <div class="small muted" style="margin-top:8px;font-size:11px;line-height:1.5">{{ ysSummary.estimate_note }}；你本地账本余额仍严格按你录入的流水与快照对账，绝不偷偷改账。</div>
                </div>

                <div v-if="!ov.positions || !ov.positions.length" class="empty-state" style="margin-top:18px;padding:26px 16px;border-radius:12px;border:1px dashed rgba(120,130,150,.25)">
                  <div class="card-title" style="margin-bottom:6px">这里还没有持仓数据</div>
                  <p class="small muted" style="margin-bottom:14px">你可以粘贴银行 App 里的产品代码快速添加，或者直接手动记一笔（系统会自动按平台创建账户，无需先去建账户）。</p>
                  <div class="inline-actions" style="justify-content:center">
                    <button class="btn btn-primary" @click="openAddModal('')">1. 添加我的产品</button>
                    <button class="btn btn-secondary" @click="openTxModalFor(null)">直接记一笔</button>
                    <button class="btn btn-ghost" :disabled="demoBusy" @click="seedDemoWithUndo">先看演示效果</button>
                  </div>
                </div>

                <div v-else class="grid-2-wide" style="margin-top:18px">
                  <div>
                    <div class="section-title" style="margin-bottom:8px">市值与累计收益曲线</div>
                    <VChart :option="trendChartOption" :height="265"></VChart>
                  </div>
                  <div>
                    <div class="section-title" style="margin-bottom:8px">资产配置（按已确认市值）</div>
                    <VChart v-if="ov.by_asset_type && ov.by_asset_type.length" :option="allocChartOption" :height="265"></VChart>
                    <div v-else class="muted small">暂无配置分布</div>
                  </div>
                </div>
              </div>
            </div>

            <div class="grid-2" style="margin-bottom:16px">
              <!-- 收益日历 -->
              <div class="card">
                <div class="card-head" style="display:flex;justify-content:space-between;align-items:center">
                  <div>
                    <div class="card-title">收益归属日历</div>
                    <div class="card-sub">按净值/万份归属自然日归属；点击日期查看当日各产品贡献</div>
                  </div>
                  <div class="inline-actions">
                    <button class="icon-btn" aria-label="上个月" @click="shiftMonth(-1)">‹</button>
                    <span class="mono" style="font-weight:600">{{ calMonth }}</span>
                    <button class="icon-btn" aria-label="下个月" :disabled="calMonth >= todayStr.slice(0, 7)" @click="shiftMonth(1)">›</button>
                  </div>
                </div>
                <div class="card-body" style="position:relative">
                  <div v-if="calLoading" class="loading-line"></div>
                  <div class="cal-grid-month small muted" style="text-align:center;margin-bottom:6px;min-height:auto;border:0">
                    <span v-for="w in ['一','二','三','四','五','六','日']" :key="w">{{ w }}</span>
                  </div>
                  <div class="cal-grid-month">
                    <div v-for="c in calendarCells" :key="c.date || c.key" class="cal-cell-day"
                      :class="c.blank ? '' : [c.has ? c.cls : 'lv-zero', c.has ? 'has-val' : '', { active: calSelectedDay === c.date, future: c.future }]"
                      :style="c.blank ? { border: 'none', background: 'transparent' } : {}"
                      @click="selectCalCell(c)">
                      <template v-if="!c.blank">
                        <div class="muted" style="font-size:11px">{{ c.day }}</div>
                        <div v-if="c.has" class="num" :class="trendClass(c.gain)" style="font-weight:600;font-size:12px;margin-top:3px">{{ moneySigned(c.gain) }}</div>
                        <div v-else class="muted" style="font-size:10px;margin-top:4px">—</div>
                      </template>
                    </div>
                  </div>
                  <div v-if="calSelectedDay" style="margin-top:12px;padding-top:10px;border-top:1px solid rgba(127,127,127,.12)">
                    <div class="small" style="font-weight:600;margin-bottom:6px">{{ calSelectedDay }} 当日贡献明细</div>
                    <template v-if="selectedDayItems.length">
                      <div v-for="it in selectedDayItems" :key="it.name + it.account_name" class="small inline-actions" style="justify-content:space-between;padding:2px 0">
                        <span>{{ it.name }} <span class="muted">· {{ it.account_name }}</span></span>
                        <span class="num" :class="trendClass(it.gain)">{{ moneySigned(it.gain) }}</span>
                      </div>
                    </template>
                    <div v-else class="small muted">该日无持仓变动或净值归属记录</div>
                  </div>
                </div>
              </div>

              <!-- 最新信号 & 数据源摘要 -->
              <div class="card">
                <div class="card-head" style="display:flex;justify-content:space-between;align-items:center">
                  <div>
                    <div class="card-title">此刻值得看一眼的客观信号</div>
                    <div class="card-sub">只陈述条件与事实，不做“该买/该卖”指令</div>
                  </div>
                  <button class="btn btn-sm btn-ghost" @click="go('signals')">全部信号与规则 →</button>
                </div>
                <div class="card-body">
                  <div v-if="signalsData.signals && signalsData.signals.length">
                    <div v-for="(s, i) in signalsData.signals.slice(0, 3)" :key="i" class="feed-item" :class="'tone-' + (s.tone || 'neutral')" style="margin-bottom:10px;padding:10px 12px;border-radius:10px;background:rgba(127,127,127,.04)">
                      <div class="inline-actions" style="justify-content:space-between">
                        <span class="badge" :class="s.tone === 'blue' ? 'badge-blue' : (s.tone === 'amber' ? 'badge-warn' : 'badge-neutral')">{{ s.tag }}</span>
                        <span class="small muted">{{ s.as_of || '' }}</span>
                      </div>
                      <div style="font-weight:600;font-size:13px;margin:6px 0 4px">{{ s.name }}</div>
                      <div class="small" style="line-height:1.55">{{ s.text }}</div>
                    </div>
                  </div>
                  <div v-else class="muted small" style="padding:14px 0;line-height:1.7">
                    当前同步的数据未触发显著偏离（例如周均万份收益波动 ≥8%、挂0 频发、回撤观察线或披露滞后）。添加自选并同步后，这里会自动更新。
                  </div>
                  <div style="margin-top:14px;padding-top:12px;border-top:1px solid rgba(127,127,127,.1)" class="small muted inline-actions">
                    <span>数据源状态：</span>
                    <span v-for="p in (ov.provider_summary || []).slice(0, 4)" :key="p.provider" class="badge" :class="p.status === 'ok' ? 'badge-ok' : 'badge-warn'" :title="p.message">{{ p.provider }} · {{ p.status === 'ok' ? '正常' : '异常' }}</span>
                    <span v-if="!(ov.provider_summary || []).length">尚未执行同步任务</span>
                    <button v-if="mode === 'live'" class="btn btn-sm btn-secondary" style="margin-left:auto" :disabled="syncing" @click="doSyncAll">{{ syncing ? '同步中…' : '立即同步自选净值' }}</button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- ==================== 2. 持仓账本 ==================== -->
          <div v-else-if="view === 'ledger'" key="ledger">
            <div class="card">
              <div class="card-head ledger-card-head">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;width:100%">
                  <div class="seg ledger-seg">
                    <button v-for="t in ledgerTabs" :key="t.key" class="seg-btn" :class="{ active: ledgerTab === t.key }" @click="ledgerTab = t.key">
                      {{ t.label }}<span v-if="t.count" class="badge badge-warn" style="margin-left:5px;padding:0 5px">{{ t.count }}</span>
                    </button>
                  </div>
                  <div class="inline-actions">
                    <button class="btn btn-sm btn-secondary" @click="openAddModal('')">+ 添加产品</button>
                    <button v-if="mode === 'live'" class="btn btn-sm btn-ghost" @click="downloadTxCsv">导出流水 CSV</button>
                    <button class="btn btn-sm btn-primary" @click="openTxModalFor(null)">+ 记一笔</button>
                  </div>
                </div>
                <div v-if="ledgerTab === 'holdings' || ledgerTab === 'closed'" class="ledger-filter-row" style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:center;width:100%;min-width:0">
                  <button v-for="f in [{k:'all',t:'全部'},{k:'bank_wealth',t:'银行理财'},{k:'money_fund',t:'货币/活期'},{k:'fund',t:'公募基金'},{k:'etf',t:'场内ETF'},{k:'fixed_deposit',t:'定期'}]" :key="f.k" class="chip" :class="{ active: ledgerAssetFilter === f.k }" @click="ledgerAssetFilter = f.k">{{ f.t }}</button>
                  <input class="input" v-model="ledgerQuery" placeholder="按名称、代码或平台筛选当前结果" style="max-width:260px;padding:6px 10px;margin-left:auto" />
                </div>
              </div>
              <div class="card-body">
                <!-- 持仓表 -->
                <div v-if="ledgerTab === 'holdings' || ledgerTab === 'closed'">
                  <template v-if="positionsFiltered.length">
                    <div class="table-wrap desktop-pos-table">
                      <table class="data-table">
                        <thead>
                          <tr>
                            <th>产品 / 份额代码</th>
                            <th>平台</th>
                            <th class="num-cell">份额 / 余额</th>
                            <th class="num-cell">最新净值 / 单价与日期</th>
                            <th class="num-cell">市值（元）</th>
                            <th class="num-cell">浮动盈亏 / 率</th>
                            <th class="num-cell">区间收益</th>
                            <th style="text-align:right">操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr v-for="p in positionsFiltered" :key="p.key" class="clickable-row" @click="openDetail(p)">
                            <td>
                              <div style="font-weight:600">{{ p.name }}</div>
                              <div class="small muted tag-row">
                                <span>{{ p.share_code || p.fund_code || assetLabel(p.asset_type) }}</span>
                                <span v-if="p.reg_code" class="tag">{{ p.reg_code.slice(-6) }}…</span>
                                <span class="tag">{{ assetLabel(p.asset_type) }}</span>
                              </div>
                            </td>
                            <td class="small">{{ p.channel_org || '—' }}<div class="muted" style="font-size:11px">{{ p.account_name }}</div></td>
                            <td class="num-cell num">{{ p.unit_kind === 'income' || p.unit_kind === 'balance' ? money(p.market_value) : fmtNum(p.shares, 2) }}</td>
                            <td class="num-cell num">
                              <div>{{ p.current_price !== null && p.current_price !== undefined ? fmtNum(p.current_price, 4) : '余额记账' }}</div>
                              <div class="small muted" style="font-size:11px">{{ p.price_date || '—' }}</div>
                            </td>
                            <td class="num-cell num" style="font-weight:600">{{ money(p.market_value) }}<div v-if="p.in_transit > 0" class="small muted" style="font-size:11px;font-weight:400">另有在途 ¥{{ money(p.in_transit) }}</div></td>
                            <td class="num-cell num" :class="trendClass(p.float_pnl)">{{ moneySigned(p.float_pnl) }}<div class="small">{{ pctTxt(p.float_pnl_pct) }}</div></td>
                            <td class="num-cell num" :class="trendClass(p.period_gain)">{{ moneySigned(p.period_gain) }}</td>
                            <td style="text-align:right" @click.stop>
                              <div class="inline-actions" style="justify-content:flex-end">
                                <button class="btn btn-sm btn-primary" @click="openTxModalFor(p, 'BUY')">记一笔</button>
                                <div class="inline-actions" style="position:relative">
                                  <button class="icon-btn" title="更多操作" @click="menuOpen = (menuOpen === p.key ? '' : p.key)">⋯</button>
                                  <div v-if="menuOpen === p.key" class="dropdown-menu" style="right:0;top:34px;z-index:40;min-width:168px">
                                    <button class="btn btn-ghost btn-sm" style="width:100%;justify-content:flex-start" @click="menuOpen=''; openTxModalFor(p, 'SELL')">记一笔赎回</button>
                                    <button class="btn btn-ghost btn-sm" style="width:100%;justify-content:flex-start" @click="menuOpen=''; openQuotaTextModal({ dbInstId: p.db_id || p.instrument_id, channel: p.channel_org || '默认渠道' })">记录一次额度快照</button>
                                    <button class="btn btn-ghost btn-sm" style="width:100%;justify-content:flex-start" @click="menuOpen=''; openRuleModal(refOf(p), 'holding_pnl_pct')">设持仓收益提醒</button>
                                    <button class="btn btn-ghost btn-sm danger" style="width:100%;justify-content:flex-start;color:#C8372D" @click="menuOpen=''; deleteInstrumentFlow({ ref: p.db_id || p.instrument_id, name: p.name, id: p.db_id })">删除资产档案（可撤销）</button>
                                  </div>
                                </div>
                              </div>
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                    <div class="mobile-pos-cards">
                      <div v-for="p in positionsFiltered" :key="'m' + p.key" class="pos-mcard" @click="openDetail(p)">
                        <div class="pos-mcard-head">
                          <div style="min-width:0">
                            <div class="pos-mcard-title">{{ p.name }}</div>
                            <div class="pos-mcard-sub">{{ p.channel_org || '—' }} · {{ p.share_code || p.fund_code || assetLabel(p.asset_type) }}</div>
                          </div>
                          <span class="tag">{{ assetLabel(p.asset_type) }}</span>
                        </div>
                        <div class="pos-mcard-grid">
                          <div>
                            <div class="pos-mcard-k">已确认市值</div>
                            <div class="pos-mcard-v">¥{{ money(p.market_value) }}</div>
                          </div>
                          <div>
                            <div class="pos-mcard-k">浮动盈亏</div>
                            <div class="pos-mcard-v" :class="trendClass(p.float_pnl)">{{ moneySigned(p.float_pnl) }}</div>
                            <div class="pos-mcard-sub num" :class="trendClass(p.float_pnl)" style="margin-top:2px">{{ pctTxt(p.float_pnl_pct) }}</div>
                          </div>
                          <div>
                            <div class="pos-mcard-k">区间收益</div>
                            <div class="pos-mcard-v" :class="trendClass(p.period_gain)">{{ moneySigned(p.period_gain) }}</div>
                          </div>
                        </div>
                        <div class="pos-mcard-foot">
                          <div>
                            <span>{{ p.current_price !== null && p.current_price !== undefined ? fmtNum(p.current_price, 4) : '余额记账' }} · {{ p.price_date || '—' }}</span>
                            <span v-if="p.in_transit > 0" class="badge badge-blue" style="margin-left:6px">在途 ¥{{ money(p.in_transit) }}</span>
                          </div>
                          <button class="btn btn-sm btn-primary" @click.stop="openTxModalFor(p, 'BUY')">记一笔</button>
                        </div>
                      </div>
                    </div>
                  </template>
                  <div v-else class="empty-state muted small" style="text-align:center;padding:36px 12px">
                    {{ ledgerTab === 'closed' ? '还没有已清仓且有盈亏记录的资产。清仓后这里会汇总落袋收益与已实现盈亏。' : '当前筛选条件下没有持仓。' }}
                    <div style="margin-top:12px"><button class="btn btn-sm btn-primary" @click="openTxModalFor(null)">去记一笔</button></div>
                  </div>
                </div>

                <!-- 在途待确认 -->
                <div v-else-if="ledgerTab === 'pending'">
                  <p class="small muted" style="margin-top:0">系统每天同步净值后会按“预计确认日及之后的官方净值”自动折算份额；如果银行提前给了确认份额，也可以手动立即确认。</p>
                  <div v-if="pendingTxs.length" class="table-wrap">
                    <table class="data-table">
                      <thead><tr><th>产品</th><th>方向</th><th>申请日 / 预计确认日</th><th class="num-cell">申购金额 / 赎回份额</th><th>备注</th><th style="text-align:right">操作</th></tr></thead>
                      <tbody>
                        <tr v-for="t in pendingTxs" :key="t.id">
                          <td style="font-weight:600">{{ t.instrument_name }}<div class="small muted">{{ t.account_name }}</div></td>
                          <td>{{ sideLabel(t.side) }}</td>
                          <td class="num small">{{ t.order_date }}<div class="badge badge-blue" style="margin-top:4px">预计 {{ t.expected_confirm_date }}</div></td>
                          <td class="num-cell num">{{ t.amount ? ('¥' + money(t.amount)) : (t.shares ? fmtNum(t.shares, 2) + ' 份' : '--') }}</td>
                          <td class="small muted">{{ t.note || '—' }}</td>
                          <td style="text-align:right"><div class="inline-actions" style="justify-content:flex-end">
                            <button class="btn btn-sm btn-primary" @click="openConfirmTx(t)">输入确认结果</button>
                            <button class="btn btn-sm btn-ghost" @click="cancelTxFlow(t)">取消在途</button>
                            <button class="btn btn-sm btn-ghost" style="color:#C8372D" @click="removeTxWithUndo(t)">删除</button>
                          </div></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-else class="empty-state muted small" style="text-align:center;padding:32px">当前没有待确认流水。申购时选择“待确认（自动入账）”，系统就会在净值公布后替你折算份额。</div>
                </div>

                <!-- 全部流水 -->
                <div v-else-if="ledgerTab === 'txs'">
                  <div v-if="(ov.transactions || []).length" class="table-wrap">
                    <table class="data-table">
                      <thead><tr><th>产品 / 平台</th><th>方向与状态</th><th>申请 / 确认归属日</th><th class="num-cell">金额</th><th class="num-cell">份额 / 净值</th><th>备注</th><th style="text-align:right">管理</th></tr></thead>
                      <tbody>
                        <tr v-for="t in ov.transactions" :key="t.id">
                          <td><div style="font-weight:600">{{ t.instrument_name }}</div><div class="small muted">{{ t.account_name }}</div></td>
                          <td>
                            <span class="tag">{{ sideLabel(t.side) }}</span>
                            <span v-if="t.is_transfer" class="badge badge-blue" style="margin-left:4px">内部划转</span>
                            <div style="margin-top:4px"><span class="badge" :class="t.status === 'confirmed' ? 'badge-ok' : (t.status === 'pending' ? 'badge-warn' : 'badge-neutral')">{{ t.status === 'confirmed' ? '已确认' : (t.status === 'pending' ? '待确认' : '已取消') }}</span></div>
                          </td>
                          <td class="small num">{{ t.order_date }}<div class="muted" style="font-size:11px">{{ t.confirm_date || ('预计 ' + t.expected_confirm_date) }}</div></td>
                          <td class="num-cell num">{{ t.net_amount ? money(t.net_amount) : (t.amount ? money(t.amount) : '--') }}</td>
                          <td class="num-cell num small">{{ t.shares !== null && t.shares !== undefined ? fmtNum(t.shares, 2) + ' 份' : '--' }}<div class="muted">{{ t.nav ? '净值 ' + t.nav : '' }}</div></td>
                          <td class="small muted" style="max-width:160px">{{ t.note || '—' }}</td>
                          <td style="text-align:right" class="inline-actions">
                            <button v-if="t.status === 'pending'" class="btn btn-sm btn-primary" @click="openConfirmTx(t)">确认</button>
                            <button class="btn btn-sm btn-ghost" style="color:#C8372D" @click="removeTxWithUndo(t)">删除</button>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-else class="empty-state muted small" style="text-align:center;padding:32px">还没有流水记录</div>
                </div>

                <!-- 按平台汇总 -->
                <div v-else class="table-wrap">
                  <table class="data-table">
                    <thead><tr><th>渠道 / 平台</th><th class="num-cell">持有项目数</th><th class="num-cell">账面成本</th><th class="num-cell">已确认市值</th><th class="num-cell">区间收益</th><th class="num-cell">累计盈亏</th></tr></thead>
                    <tbody>
                      <tr v-for="b in (ov.by_channel || [])" :key="b.key">
                        <td style="font-weight:600">{{ b.key }}</td>
                        <td class="num-cell num">{{ b.count }}</td>
                        <td class="num-cell num">{{ money(b.cost_total) }}</td>
                        <td class="num-cell num" style="font-weight:600">{{ money(b.market_value) }}</td>
                        <td class="num-cell num" :class="trendClass(b.period_gain)">{{ moneySigned(b.period_gain) }}</td>
                        <td class="num-cell num" :class="trendClass(b.total_pnl)">{{ moneySigned(b.total_pnl) }}</td>
                      </tr>
                    </tbody>
                  </table>
                  <div v-if="!(ov.by_channel || []).length" class="muted small" style="padding:24px;text-align:center">记账后这里会自动按渠道聚合，不用手工透视表。</div>
                </div>
              </div>
            </div>
          </div>

          <!-- ==================== 3. 产品选品 ==================== -->
          <div v-else-if="view === 'products'" key="products">
            <div class="card" style="margin-bottom:16px">
              <div class="card-head">
                <div class="card-title">智能产品搜索 · 一个框搞定基金与理财份额</div>
                <div class="card-sub">支持 6 位基金代码、份额代码（如 LXTT54A）、名称或银行 App 分享文案；同名不同份额务必核对代码后缀</div>
              </div>
              <div class="card-body">
                <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
                  <input class="input" v-model="addState.q" placeholder="输入产品名称、代码，或直接 Ctrl+V 粘贴银行 App 分享文案…" style="flex:1;min-width:220px;font-size:15px;padding:11px 14px" />
                  <button v-if="addState.q" class="btn btn-ghost btn-sm" @click="addState.q = ''">清空</button>
                </div>
                <div class="inline-actions" style="margin-top:10px">
                  <button v-for="f in [{k:'all',t:'全部来源'},{k:'bank_wealth',t:'只看银行理财份额'},{k:'fund',t:'只看公募基金'},{k:'market',t:'场内标的'}]" :key="f.k" class="chip" :class="{ active: addState.filter === f.k }" @click="addState.filter = f.k">{{ f.t }}</button>
                  <span v-if="addState.searching" class="small muted">正在检索…</span>
                  <span v-else class="small muted">{{ addState.items.length ? '找到 ' + addState.items.length + ' 条候选' : '' }}</span>
                </div>
                <div v-if="addState.q && filteredAddItems.length" class="search-results-inline" style="margin-top:12px">
                  <div v-for="(it, i) in filteredAddItems" :key="i" class="search-row">
                    <div style="min-width:0;flex:1">
                      <div class="inline-actions">
                        <span style="font-weight:600">{{ it.title }}</span>
                        <span class="badge badge-blue">{{ it.candidate_type === 'bank_wealth' ? '银行理财份额' : (it.candidate_type === 'fund' ? '基金' : '场内') }}</span>
                        <span v-if="it.in_db || it.in_snapshot" class="badge badge-ok">已在自选/库内</span>
                      </div>
                      <div class="small muted" style="margin-top:3px">{{ it.subtitle }} · 代码 <strong class="mono">{{ it.code_label }}</strong></div>
                    </div>
                    <button class="btn btn-sm" :class="it.added_ok ? 'btn-secondary' : 'btn-primary'" :disabled="!!it._adding" @click="addCandidate(it)">
                      {{ it._adding ? '正在拉取净值…' : (it.added_ok ? '✓ 已同步' : it.action_label) }}
                    </button>
                  </div>
                </div>
                <div v-else-if="addState.q && !addState.searching" class="banner-note warn" style="margin-top:12px">
                  <div>
                    <div>{{ addState.hint || '未直接匹配到。' }}</div>
                    <div class="inline-actions" style="margin-top:8px">
                      <button v-if="mode === 'live'" class="btn btn-sm btn-secondary" :disabled="modal.busy" @click="syncBocCatalogNow">刷新中银目录缓存</button>
                      <button class="btn btn-sm btn-secondary" @click="addState.manualOpen = !addState.manualOpen">{{ addState.manualOpen ? '收起手动建档' : '手动建档（未覆盖机构/份额）' }}</button>
                    </div>
                  </div>
                </div>
                <p class="small muted" style="margin-bottom:0;margin-top:10px">{{ addState.hint && !addState.q ? addState.hint : '提示：搜索结果默认只展示客观字段，不做“稳赚/冠军推荐”；具体选品请结合份额代码、费率、风险等级和自己的资金期限。' }}</p>

                <div v-if="addState.manualOpen" style="margin-top:14px;padding:14px;border-radius:12px;background:rgba(127,127,127,.04)">
                  <div class="form-grid">
                    <div class="form-item"><label>产品名称 *</label><input class="input" v-model="addState.manualName" placeholder="按持仓页名称填写" /></div>
                    <div class="form-item"><label>份额/产品代码（便于去重）</label><input class="input" v-model="addState.manualCode" placeholder="如银行 App 销售代码" /></div>
                    <div class="form-item"><label>估值方式（系统帮你选规则）</label>
                      <select class="input" v-model="addState.manualKind">
                        <option value="bank_wealth_nav">净值型理财/产品（按单位净值×份额）</option>
                        <option value="money">货币/现金管理（按余额与万份收益）</option>
                        <option value="fixed">定期/存款（按账面余额快照）</option>
                        <option value="fund">公募基金（6位代码）</option>
                      </select>
                    </div>
                    <div class="form-item"><label>主要购买平台</label><input class="input" v-model="addState.manualChannel" placeholder="如 网商银行、微众银行" /></div>
                  </div>
                  <div v-if="addState.manualError" class="field-error" style="color:#C8372D;margin:8px 0">{{ addState.manualError }}</div>
                  <button class="btn btn-primary" :disabled="modal.busy" @click="manualAddProduct">确认建档并加入自选</button>
                </div>
              </div>
            </div>

            <!-- ==================== 银行换品对比台（建行/工行/招行/中银） ==================== -->
            <div class="card bank-picker-card" style="margin-bottom:16px">
              <div class="card-head picker-head">
                <div>
                  <div class="card-title">银行在售换品对比台</div>
                  <div class="card-sub">把各家近期万份收益、七日年化与净值放到同一张桌上比；勾选 2~4 只并排看差异，看中哪只一键记一笔</div>
                </div>
                <div class="inline-actions">
                  <button v-if="picker.channel !== 'ccb' && mode === 'live'" class="btn btn-sm btn-secondary" @click="seedPoolNow">拉取精选银行池到库</button>
                  <button v-if="picker.channel !== 'ccb'" class="btn btn-sm btn-ghost" :disabled="picker.poolLoading" @click="loadBankPool">{{ picker.poolLoading ? '加载中…' : '刷新展示' }}</button>
                </div>
              </div>
              <div class="card-body">
                <div class="seg picker-seg" role="tablist">
                  <button v-for="c in CHANNELS" :key="c.k" class="seg-btn" :class="{ active: picker.channel === c.k }" @click="selectPickerChannel(c.k)">{{ c.t }}</button>
                </div>

                <!-- 建设银行在售目录面板 -->
                <div v-if="picker.channel === 'ccb'" style="margin-top:14px">
                  <div class="banner-note info" style="margin-bottom:12px">
                    <div style="width:100%">
                      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
                        <div>
                          当前已收录去重后产品 <strong>{{ picker.ccbState.cached_count || picker.ccbItems.length }}</strong> 只
                          <span v-if="picker.ccbState.total_reported">（建行官网披露目录共约 <strong>{{ picker.ccbState.total_reported }}</strong> 只，含建信理财及建行代销的各家产品）</span>
                        </div>
                        <button v-if="mode === 'live'" class="btn btn-sm btn-secondary" :disabled="(picker.ccbState || {}).running" @click="startCcbFullCatalog">
                          {{ (picker.ccbState || {}).running ? '后台分批拉取中…' : '后台分批补全全量目录' }}
                        </button>
                      </div>
                      <div v-if="(picker.ccbState || {}).running" class="small" style="margin-top:6px">
                        正在按礼貌限速从第 {{ picker.ccbState.start_page }} 页抓到第 {{ picker.ccbState.next_page }} 页（目标 {{ picker.ccbState.target_end_page }} 页），可边抓边看，不影响其他操作。
                      </div>
                    </div>
                  </div>

                  <div class="ccb-filter-bar" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px">
                    <input class="input" v-model="picker.ccbQ" placeholder="按产品名称、代码或机构筛选（输入即筛）" style="flex:1;min-width:200px" />
                    <select class="input" v-model="picker.ccbManager" style="width:auto;min-width:130px">
                      <option value="">全部管理机构</option>
                      <option v-for="m in (picker.ccbState.managers || [])" :key="m.manager" :value="m.manager">{{ m.manager }}（{{ m.count }}）</option>
                    </select>
                    <label class="check-row" style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer">
                      <input type="checkbox" v-model="picker.ccbOnlyIncome" />只看万份收益型
                    </label>
                    <select class="input" v-model="picker.ccbSort" style="width:auto">
                      <option value="date">按净值日期</option>
                      <option value="wanshou">按万份收益高→低</option>
                      <option value="yield7d">按七日年化高→低</option>
                    </select>
                  </div>

                  <div class="ccb-code-lookup" style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 12px;border-radius:10px;background:rgba(127,127,127,.04);margin-bottom:12px">
                    <span class="small muted">知道 17 位产品代码？</span>
                    <input class="input mono" v-model="picker.codeLookup" placeholder="如 JXFXZDCY30D070302" style="flex:1;min-width:190px;max-width:320px" @keyup.enter="lookupCcbByCode" />
                    <button class="btn btn-sm btn-primary" :disabled="picker.lookupBusy" @click="lookupCcbByCode">{{ picker.lookupBusy ? '查询中…' : (mode === 'live' ? '按代码秒查并同步曲线' : '查询代码是否在精选池') }}</button>
                    <span class="small muted">{{ mode === 'live' ? '（实时模式直接拉历史曲线）' : '（未收录可手动建档后补净值）' }}</span>
                  </div>

                  <div v-if="picker.ccbLoading" class="loading-line" style="position:relative;margin-bottom:8px"></div>
                  <div v-if="picker.ccbItems.length" class="table-wrap">
                    <table class="data-table ccb-pool-table">
                      <thead>
                        <tr>
                          <th>产品 / 管理机构</th>
                          <th class="num-cell">万份收益</th>
                          <th class="num-cell">七日年化</th>
                          <th class="num-cell">单位净值</th>
                          <th>净值日期</th>
                          <th style="text-align:right">对比 / 操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="row in picker.ccbItems" :key="row.product_code" :class="{ 'row-selected': isCompared('ccb:' + row.product_code) }">
                          <td style="max-width:360px">
                            <div style="font-weight:600">{{ row.name }}</div>
                            <div class="small muted">
                              <span class="badge" :class="row.unit_kind === 'income' ? 'badge-blue' : 'badge-neutral'" style="margin-right:4px">{{ row.unit_kind === 'income' ? '万份收益' : '净值型' }}</span>
                              <span class="badge" :class="poolSeriesKeys.has('ccb:' + row.product_code) ? 'badge-ok' : 'badge-neutral'" style="margin-right:4px;font-size:10px">{{ poolSeriesKeys.has('ccb:' + row.product_code) ? '曲线已收录' : '目录时点值' }}</span>
                              {{ row.manager_short }} · <span class="mono">{{ row.product_code }}</span>
                            </div>
                          </td>
                          <td class="num-cell num">
                            <span v-if="row.unit_kind === 'income' && row.wanshou !== null && row.wanshou !== undefined">{{ fmtNum(row.wanshou, 4) }}</span>
                            <span v-else class="muted">—</span>
                          </td>
                          <td class="num-cell num" :class="trendClass(row.yield7d_pct)">{{ row.yield7d_pct !== null && row.yield7d_pct !== undefined ? fmtNum(row.yield7d_pct, 2) + '%' : '—' }}</td>
                          <td class="num-cell num">{{ row.unit_nav !== null && row.unit_nav !== undefined ? fmtNum(row.unit_nav, 4) : '—' }}</td>
                          <td class="small mono">{{ row.nav_date || '—' }}</td>
                          <td style="text-align:right" @click.stop>
                            <div class="inline-actions" style="justify-content:flex-end">
                              <button class="btn btn-sm" :class="isCompared('ccb:' + row.product_code) ? 'btn-primary' : 'btn-ghost'" @click="toggleCompare(Object.assign({}, row, { provider_key: 'ccb:' + row.product_code }))">{{ isCompared('ccb:' + row.product_code) ? '✓ 已选' : '+ 对比' }}</button>
                              <button v-if="mode === 'live'" class="btn btn-sm btn-ghost" :disabled="!!picker.syncingKey" @click="syncCcbRowAndCompare(row)">拉曲线对比</button>
                              <button class="btn btn-sm btn-secondary" @click="addPoolCardWatch({ provider_key: 'ccb:' + row.product_code, share_code: row.product_code, name: row.name, unit_kind: row.unit_kind, channel_org: '建设银行' })">+ 自选</button>
                            </div>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-else class="empty-state muted small" style="text-align:center;padding:24px">没有符合当前筛选条件的建行目录产品；可放宽筛选或点上方“后台分批补全全量目录”。</div>
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px">
                    <span class="small muted">共 {{ picker.ccbTotal }} 条匹配 · 第 {{ picker.ccbPage }} 页</span>
                    <div class="inline-actions">
                      <button class="btn btn-sm btn-ghost" :disabled="picker.ccbPage <= 1 || picker.ccbLoading" @click="ccbChangePage(-1)">上一页</button>
                      <button class="btn btn-sm btn-ghost" :disabled="picker.ccbPage * picker.ccbLimit >= picker.ccbTotal || picker.ccbLoading" @click="ccbChangePage(1)">下一页</button>
                    </div>
                  </div>
                </div>

                <!-- 招行全平台产品目录 -->
                <div v-else-if="picker.channel === 'cmb_all'" style="margin-top:14px">
                  <div class="banner-note info" style="margin-bottom:12px">
                    <div>招行公开查询平台在售/存续产品目录：已收录 <strong>{{ picker.cmbState.cached_count || 0 }}</strong> 只（全平台披露共约 <strong>{{ picker.cmbState.total_reported || '—' }}</strong> 只，含招银理财及 20+ 家代销理财子公司）；净值与开放状态以招行官方为准</div>
                  </div>
                  <div class="ccb-filter-bar" style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px">
                    <input class="input" v-model="picker.cmbQ" placeholder="按产品名称、代码或管理人筛选" style="flex:1;min-width:200px" />
                    <select class="input" v-model="picker.cmbManager" style="width:auto;min-width:130px">
                      <option value="">全部管理人</option>
                      <option v-for="mm in (picker.cmbState.managers || [])" :key="mm.m" :value="mm.m">{{ mm.m }}（{{ mm.n }}）</option>
                    </select>
                    <select class="input" v-model="picker.cmbRisk" style="width:auto">
                      <option value="">全部风险等级</option>
                      <option value="R1">R1 低风险</option><option value="R2">R2 中低</option><option value="R3">R3 中</option><option value="R4">R4 中高</option><option value="R5">R5 高</option>
                    </select>
                    <label class="check-row" style="display:inline-flex;align-items:center;gap:6px;font-size:13px;cursor:pointer"><input type="checkbox" v-model="picker.cmbOpenOnly" />只看开放中</label>
                  </div>
                  <div v-if="picker.cmbLoading" class="loading-line" style="position:relative;margin-bottom:8px"></div>
                  <div v-if="picker.cmbItems.length" class="table-wrap">
                    <table class="data-table">
                      <thead><tr><th>产品 / 管理人</th><th>风险</th><th>状态</th><th class="num-cell">最新净值</th><th class="num-cell">起购(元)</th><th class="num-cell">管理费</th><th style="text-align:right">操作</th></tr></thead>
                      <tbody>
                        <tr v-for="row in picker.cmbItems" :key="row.c">
                          <td style="max-width:340px"><div style="font-weight:600">{{ row.n }}</div><div class="small muted">{{ row.m }} · <span class="mono">{{ row.c }}</span></div></td>
                          <td><span class="badge badge-neutral">{{ row.r || '—' }}</span></td>
                          <td><span class="badge" :class="String(row.st) === '1' ? 'badge-ok' : 'badge-neutral'">{{ String(row.st) === '1' ? '开放中' : '其他/未开放' }}</span></td>
                          <td class="num-cell num">{{ row.nav !== null && row.nav !== undefined ? fmtNum(row.nav, 4) : '—' }}</td>
                          <td class="num-cell num">{{ row.buy !== null && row.buy !== undefined ? fmtNum(row.buy, 0) : '—' }}</td>
                          <td class="num-cell num">{{ row.fee !== null && row.fee !== undefined ? fmtNum(row.fee, 2) + '%' : '—' }}</td>
                          <td style="text-align:right"><button class="btn btn-sm btn-secondary" @click="addCmbRowWatch(row)">+ 自选</button></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-else-if="!picker.cmbLoading" class="empty-state muted small" style="text-align:center;padding:24px">没有符合条件的产品；可放宽筛选条件</div>
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-top:12px">
                    <span class="small muted">匹配 {{ picker.cmbTotal }} 只 · 第 {{ picker.cmbPage }} 页</span>
                    <div class="inline-actions">
                      <button class="btn btn-sm btn-ghost" :disabled="picker.cmbPage <= 1 || picker.cmbLoading" @click="cmbChangePage(-1)">上一页</button>
                      <button class="btn btn-sm btn-ghost" :disabled="picker.cmbPage * picker.cmbLimit >= picker.cmbTotal || picker.cmbLoading" @click="cmbChangePage(1)">下一页</button>
                    </div>
                  </div>
                </div>
                <!-- 基金全市场排行（按类型，每类前 60 名 + 全市场 3.2 万只目录可在搜索框查到） -->
                <div v-else-if="picker.channel === 'fund_rank'" style="margin-top:14px">
                  <div class="seg picker-seg" role="tablist" style="margin-bottom:10px">
                    <button v-for="b in picker.fundBoards" :key="b.board" class="seg-btn" :class="{ active: picker.fundBoard === b.board }" @click="picker.fundBoard = b.board">{{ b.label }}（{{ b.total }}）</button>
                  </div>
                  <div class="inline-actions" style="margin-bottom:12px;justify-content:space-between">
                    <input class="input" v-model="picker.fundQ" placeholder="在榜单中按基金代码或名称筛选" style="max-width:320px" />
                    <span class="small muted">客观数据展示，不构成推荐 · 来源天天基金公开行情</span>
                  </div>
                  <div v-if="picker.fundLoading" class="loading-line" style="position:relative;margin-bottom:8px"></div>
                  <div v-if="picker.fundItems.length" class="table-wrap">
                    <table class="data-table">
                      <thead>
                        <tr>
                          <th>基金代码 / 名称</th>
                          <th class="num-cell">{{ picker.fundBoard === 'hb' ? '万份收益' : '单位净值' }}</th>
                          <th class="num-cell">{{ picker.fundBoard === 'hb' ? '七日年化' : '近1月' }}</th>
                          <th v-if="picker.fundBoard !== 'hb'" class="num-cell">近3月</th>
                          <th v-if="picker.fundBoard !== 'hb'" class="num-cell">近1年</th>
                          <th v-if="picker.fundBoard !== 'hb'" class="num-cell">今年来</th>
                          <th>净值日</th>
                          <th style="text-align:right">操作</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="row in picker.fundItems" :key="row.code">
                          <td style="max-width:320px"><div style="font-weight:600">{{ row.name }}</div><div class="small muted mono">{{ row.code }}</div></td>
                          <td class="num-cell num">{{ picker.fundBoard === 'hb' ? (row.wanshou != null ? fmtNum(row.wanshou, 4) : '—') : (row.unit_nav != null ? fmtNum(row.unit_nav, 4) : '—') }}</td>
                          <td class="num-cell num" :class="trendClass(picker.fundBoard === 'hb' ? row.yield7d_pct : row.r_1m)">{{ picker.fundBoard === 'hb' ? (row.yield7d_pct != null ? fmtNum(row.yield7d_pct, 2) + '%' : '—') : pctTxt(row.r_1m) }}</td>
                          <td v-if="picker.fundBoard !== 'hb'" class="num-cell num" :class="trendClass(row.r_3m)">{{ pctTxt(row.r_3m) }}</td>
                          <td v-if="picker.fundBoard !== 'hb'" class="num-cell num" :class="trendClass(row.r_1y)">{{ pctTxt(row.r_1y) }}</td>
                          <td v-if="picker.fundBoard !== 'hb'" class="num-cell num" :class="trendClass(row.r_ytd)">{{ pctTxt(row.r_ytd) }}</td>
                          <td class="small mono">{{ row.date }}</td>
                          <td style="text-align:right">
                            <div class="inline-actions" style="justify-content:flex-end">
                              <button class="btn btn-sm btn-secondary" @click="addFundRowWatch(row)">+ 自选</button>
                              <a class="btn btn-sm btn-ghost" :href="fundExtUrl(row.code)" target="_blank" rel="noopener">详情</a>
                            </div>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-else-if="!picker.fundLoading" class="empty-state muted small" style="text-align:center;padding:24px">暂无该分类榜单数据，可能快照尚未收录或正在更新</div>
                </div>
                <!-- 非建行渠道：精选池卡片网格（工行/招行/中银/全部） -->
                <div v-else style="margin-top:14px">
                  <div class="inline-actions" style="margin-bottom:12px;justify-content:space-between">
                    <input class="input" v-model="picker.poolQ" placeholder="筛选当前池内产品名、份额代码或管理人" style="max-width:300px" />
                    <span class="small muted">当前展示 {{ filteredPoolCards.length }} 只公开产品 · 仅客观指标不排名荐基</span>
                  </div>
                  <div v-if="filteredPoolCards.length" class="bank-card-grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:12px">
                    <div v-for="card in filteredPoolCards" :key="cardKeyOf(card)" class="bank-mini-card" :class="{ 'is-picked': isCompared(cardKeyOf(card)) }" style="border:1px solid rgba(127,127,127,.14);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:8px">
                      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px">
                        <div style="min-width:0">
                          <div style="font-weight:700;font-size:14px;line-height:1.4">{{ card.name }}</div>
                          <div class="small muted" style="margin-top:3px">{{ card.manager_org || card.channel_org || '' }} · <span class="mono">{{ card.share_code }}</span></div>
                        </div>
                        <span class="badge" :class="card.unit_kind === 'income' ? 'badge-blue' : 'badge-neutral'">{{ card.unit_kind === 'income' ? '万份收益' : '净值' }}</span>
                      </div>
                      <div v-if="card.fallback_from_previous" class="small" style="color:#C8821A">本次抓取未成功，沿用上次公开快照</div>
                      <div v-if="card.income_disclosed === false" class="small" style="color:#C8821A">官网万份收益暂未披露（--），按 1.0 净值锚定，未报假挂0</div>
                      <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;padding:8px 0;border-top:1px solid rgba(127,127,127,.08);border-bottom:1px solid rgba(127,127,127,.08)">
                        <div v-if="card.unit_kind === 'income'">
                          <div class="small muted">万份收益</div>
                          <div class="num" style="font-weight:700;font-size:16px">{{ card.metrics.wanshou !== null && card.metrics.wanshou !== undefined ? fmtNum(card.metrics.wanshou, 4) : '--' }}</div>
                        </div>
                        <div v-else>
                          <div class="small muted">单位净值</div>
                          <div class="num" style="font-weight:700;font-size:16px">{{ card.metrics.unit_nav !== null && card.metrics.unit_nav !== undefined ? fmtNum(card.metrics.unit_nav, 4) : '--' }}</div>
                        </div>
                        <div>
                          <div class="small muted">7日年化参考</div>
                          <div class="num" style="font-weight:700;font-size:15px" :class="trendClass(card.metrics.yield7d_pct !== null && card.metrics.yield7d_pct !== undefined ? card.metrics.yield7d_pct : card.metrics.ann_7d_simple_pct)">{{ pctTxt(card.metrics.yield7d_pct !== null && card.metrics.yield7d_pct !== undefined ? card.metrics.yield7d_pct : card.metrics.ann_7d_simple_pct) }}</div>
                        </div>
                        <div>
                          <div class="small muted">{{ card.unit_kind === 'income' ? '月挂0天数' : '近60日回撤' }}</div>
                          <div class="num" style="font-weight:600;font-size:14px">{{ card.unit_kind === 'income' ? (card.metrics.zero_days_month !== undefined ? card.metrics.zero_days_month + '天' : '--') : pctTxt(card.metrics.drawdown_60d_pct) }}</div>
                        </div>
                      </div>
                      <div class="small muted" style="display:flex;justify-content:space-between;align-items:center">
                        <span>归属日 <strong class="mono">{{ card.metrics.as_of || '待同步' }}</strong></span>
                        <span v-if="card.risk_level">{{ card.risk_level }}<span v-if="card.term_text"> · {{ card.term_text }}</span></span>
                      </div>
                      <div class="inline-actions" style="justify-content:space-between;margin-top:auto">
                        <div class="inline-actions">
                          <button class="btn btn-sm" :class="isCompared(cardKeyOf(card)) ? 'btn-primary' : 'btn-ghost'" @click="toggleCompare(card)">{{ isCompared(cardKeyOf(card)) ? '✓ 已加入' : '+ 对比' }}</button>
                          <button class="btn btn-sm btn-ghost" :disabled="picker.syncingKey === cardKeyOf(card)" @click="syncPoolCard(card)">{{ picker.syncingKey === cardKeyOf(card) ? '同步中' : (mode === 'live' ? '刷新' : '详情') }}</button>
                        </div>
                        <button class="btn btn-sm btn-primary" @click="buyItem(card)">记一笔</button>
                      </div>
                    </div>
                  </div>
                  <div v-else class="empty-state muted small" style="text-align:center;padding:24px">
                    {{ picker.poolLoading ? '正在加载银行精选池…' : (mode === 'live' ? '本地库暂未拉取精选银行池，点右上角「拉取精选银行池到库」或上方搜索框直接搜产品代码。' : '公开快照暂未包含该渠道产品，可刷新快照或查看其他渠道。') }}
                  </div>
                </div>
              </div>
            </div>

            <div class="grid-2-wide">
              <div class="card">
                <div class="card-head" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
                  <div>
                    <div class="card-title">我的自选观察池</div>
                    <div class="card-sub">共 {{ watchListView.length }} 项 · 排序只在你自己的自选内部进行</div>
                  </div>
                  <div class="inline-actions">
                    <select class="input" v-model="watchSort" style="width:auto;padding:5px 8px">
                      <option value="default">默认顺序</option>
                      <option value="yield">按7日年化/测算年化</option>
                      <option value="chg">按近期变动</option>
                      <option value="name">按名称</option>
                    </select>
                    <button v-if="mode === 'live'" class="btn btn-sm btn-secondary" :disabled="syncing" @click="doSyncAll">{{ syncing ? '同步中…' : '刷新自选净值' }}</button>
                  </div>
                </div>
                <div class="card-body">
                  <div class="inline-actions" style="margin-bottom:10px">
                    <input class="input" v-model="watchQuery" placeholder="筛选自选名称/代码" style="max-width:220px;padding:5px 10px" />
                    <select class="input" v-model="watchFilter" style="width:auto;padding:5px 8px">
                      <option value="all">全部类型</option>
                      <option value="bank_wealth">银行理财</option>
                      <option value="money_fund">货币基金</option>
                      <option value="fund">公募基金</option>
                      <option value="etf">场内ETF</option>
                    </select>
                  </div>
                  <div v-if="watchListView.length" class="table-wrap">
                    <table class="data-table">
                      <thead><tr><th>产品</th><th class="num-cell">净值/万份收益</th><th class="num-cell">7日年化参考</th><th class="num-cell">挂0/回撤观察</th><th style="text-align:right">操作</th></tr></thead>
                      <tbody>
                        <tr v-for="w in watchListView" :key="w.provider_key" class="clickable-row" @click="openDetail(w)">
                          <td>
                            <div style="font-weight:600">{{ w.name }}</div>
                            <div class="small muted">{{ w.share_code || w.fund_code || w.secid }}<span v-if="w.risk_level"> · {{ w.risk_level }}</span></div>
                          </td>
                          <td class="num-cell num">
                            <template v-if="w.unit_kind === 'income'">
                              <div>{{ w.metrics.wanshou !== null && w.metrics.wanshou !== undefined ? fmtNum(w.metrics.wanshou, 4) : '--' }}<span class="small muted"> 万收</span></div>
                            </template>
                            <template v-else>
                              <div>{{ w.metrics.unit_nav !== null && w.metrics.unit_nav !== undefined ? fmtNum(w.metrics.unit_nav, 4) : fmtNum(w.latest_market_quote && w.latest_market_quote.price, 3) }}</div>
                            </template>
                            <div class="small muted" style="font-size:11px">{{ w.metrics.as_of || '待同步' }}</div>
                          </td>
                          <td class="num-cell num" :class="trendClass(w.metrics.yield7d_pct || w.metrics.ann_7d_simple_pct)">{{ pctTxt(w.metrics.yield7d_pct !== null && w.metrics.yield7d_pct !== undefined ? w.metrics.yield7d_pct : w.metrics.ann_7d_simple_pct) }}</td>
                          <td class="num-cell small">
                            <span v-if="w.metrics.zero_days_month !== undefined">挂0 {{ w.metrics.zero_days_month }} 天</span>
                            <span v-else>回撤 {{ pctTxt(w.metrics.drawdown_60d_pct) }}</span>
                          </td>
                          <td style="text-align:right" @click.stop>
                            <div class="inline-actions" style="justify-content:flex-end">
                              <button class="btn btn-sm btn-primary" @click="openTxModalFor(w)">记一笔</button>
                              <button class="icon-btn active" style="color:#D98A2B" title="移出自选" @click="toggleWatch(w)"><span v-html="ICONS.star"></span></button>
                            </div>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-else class="empty-state muted small" style="text-align:center;padding:26px">
                    自选列表还是空的。用上方搜索框粘贴产品名称或代码即可添加，系统会自动拉取历史净值。
                  </div>
                </div>
              </div>

              <!-- 逆回购利率侧栏 -->
              <div class="card">
                <div class="card-head" style="display:flex;justify-content:space-between;align-items:center">
                  <div>
                    <div class="card-title">国债逆回购行情</div>
                    <div class="card-sub">年化利率 % · 收盘后显示最近收盘</div>
                  </div>
                  <button class="icon-btn" title="刷新逆回购利率" @click="refreshRepoOnly"><span v-html="ICONS.refresh"></span></button>
                </div>
                <div class="card-body">
                  <div v-if="repoRates.items && repoRates.items.length" class="table-wrap">
                    <table class="data-table">
                      <thead><tr><th>品种</th><th class="num-cell">年化%</th><th class="num-cell">涨跌</th></tr></thead>
                      <tbody>
                        <tr v-for="r in repoRates.items" :key="r.code">
                          <td><strong>{{ r.name }}</strong> <span class="small muted">{{ r.code }}</span></td>
                          <td class="num-cell num" style="font-weight:600">{{ fmtNum(r.rate, 3) }}</td>
                          <td class="num-cell num small" :class="trendClass(r.prev !== null ? r.rate - r.prev : 0)">{{ r.prev !== null ? fmtNum(r.rate - r.prev, 3) : '--' }}</td>
                        </tr>
                      </tbody>
                    </table>
                    <p class="small muted" style="margin-bottom:0;margin-top:8px">数据时点：{{ repoRates.as_of || '--' }}<br/>真实下单在券商 App 完成；周五与节前注意“实际占款天数”与名义天数的差异。</p>
                  </div>
                  <p v-else class="small muted">逆回购行情尚未拉取。{{ mode === 'live' ? '点击右上角刷新按钮获取公开行情。' : '静态快照暂未包含逆回购行情。' }}</p>
                </div>
              </div>
            </div>
          </div>

          <!-- ==================== 4. 额度监控 ==================== -->
          <div v-else-if="view === 'quota'" key="quota">
            <div class="card" style="margin-bottom:16px">
              <div class="card-head" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
                <div>
                  <div class="card-title">我的渠道额度监控卡</div>
                  <div class="card-sub">每张卡绑定一个“产品 × 代销渠道”。看完银行 App 顺手点一下卡片按钮即可完成 4 小时有效打卡。</div>
                </div>
                <div class="inline-actions">
                  <button class="btn btn-secondary" @click="openQuotaMonitorAdd">+ 添加额度监控</button>
                  <button v-if="mode === 'live'" class="btn btn-primary" :disabled="syncing" @click="refreshMonitoredQuotaProducts">{{ syncing ? '刷新中…' : '同步监控产品净值' }}</button>
                </div>
              </div>
              <div class="card-body">
                <div v-if="quotaCards.length" class="grid-2">
                  <div v-for="c in quotaCards" :key="c.key" class="quota-card card" :class="c.stClass" style="padding:14px 16px">
                    <div class="inline-actions" style="justify-content:space-between">
                      <strong style="font-size:14px">{{ c.name }}</strong>
                      <span class="badge" :class="c.latest && !c.latest.stale ? 'badge-ok' : 'badge-warn'">{{ c.channel }}</span>
                    </div>
                    <div style="margin:10px 0 6px;display:flex;align-items:baseline;justify-content:space-between;gap:8px">
                      <div>
                        <span style="font-size:22px;font-weight:700" class="num">{{ c.latest ? c.latest.status_label : '尚未记录快照' }}</span>
                        <span v-if="c.latest && c.latest.quota_amount !== null" class="num" style="margin-left:8px;font-weight:600">¥{{ money(c.latest.quota_amount) }}</span>
                      </div>
                    </div>
                    <div v-if="c.latest && c.latest.raw_text" class="small muted" style="margin-bottom:8px">原文备注：{{ c.latest.raw_text }}</div>
                    <div class="meter-track" style="margin:8px 0 5px"><div class="meter-fill" :style="{ width: c.freshPct + '%' }"></div></div>
                    <div class="small muted inline-actions" style="justify-content:space-between">
                      <span>{{ c.ageText }} · 剩余有效期 {{ c.latest && !c.latest.stale ? Math.max(0, Math.round((1 - (c.latest.age_minutes || 0) / (c.latest.ttl_minutes || 60)) * (c.latest.ttl_minutes || 60))) + ' 分钟' : '已过期' }}</span>
                      <span>有效期 {{ c.latest ? c.latest.ttl_minutes : 240 }} 分钟</span>
                    </div>

                    <div style="margin-top:12px;padding-top:12px;border-top:1px solid rgba(127,127,127,.1)">
                      <input class="input" :value="quotaDraft.amounts[c.key] || ''" @input="quotaDraft.amounts[c.key] = $event.target.value" placeholder="可选：先填具体剩余金额（不填也能打卡）" style="padding:6px 10px;margin-bottom:8px;font-size:13px" />
                      <div class="quota-actions inline-actions">
                        <button class="btn btn-sm btn-secondary" @click="quickQuotaStamp(c, 'ample')">充足</button>
                        <button class="btn btn-sm btn-secondary" @click="quickQuotaStamp(c, 'limited')">紧张</button>
                        <button class="btn btn-sm btn-secondary" @click="quickQuotaStamp(c, 'sold_out')">售罄</button>
                        <button class="btn btn-sm btn-ghost" title="粘贴 App 额度文案自动识别" @click="openQuotaTextModal(c)">粘贴文字</button>
                      </div>
                      <div class="inline-actions" style="justify-content:space-between;margin-top:10px">
                        <div class="inline-actions">
                          <div class="switch" :class="{ 'is-on': c.hasQuotaRule }" role="switch" :aria-checked="c.hasQuotaRule" tabindex="0" @click="toggleQuotaRule(c)" @keyup.enter="toggleQuotaRule(c)"></div>
                          <span class="small">{{ c.hasQuotaRule ? '已开“有额度”自动提醒' : '开启有额度自动提醒' }}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                <div v-else class="empty-state" style="padding:28px 12px;text-align:center">
                  <div style="font-weight:600;margin-bottom:6px">还没有建立额度监控</div>
                  <p class="small muted" style="max-width:520px;margin:0 auto 14px;line-height:1.6">额度属于“代销渠道”而非发行人全网统一。把你在微众/招行等渠道常蹲的产品加进来，每次打开 App 顺手一键打卡，系统帮你记录额度历史并在快照新鲜时提醒。</p>
                  <div class="inline-actions" style="justify-content:center">
                    <button class="btn btn-primary" @click="openQuotaMonitorAdd">添加第一个额度监控</button>
                    <button class="btn btn-secondary" @click="openQuickQuotaUntargeted">直接录入一条已知快照</button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- ==================== 5. 信号、规则与报告 ==================== -->
          <div v-else-if="view === 'signals'" key="signals">
            <div class="card" style="margin-bottom:16px">
              <div class="card-head" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
                <div class="seg" style="flex-wrap:wrap">
                  <button v-for="t in [{k:'signals',t:'条件信号流'},{k:'rules',t:'我的提醒规则 (' + rules.length + ')'},{k:'thermo',t:'样本分布温度计'},{k:'report',t:'区间收益复盘'}]" :key="t.k" class="seg-btn" :class="{ active: signalTab === t.k }" @click="signalTab = t.k">{{ t.t }}</button>
                </div>
                <div class="inline-actions">
                  <button v-if="signalTab === 'rules'" class="btn btn-sm btn-primary" @click="openRuleModal()">+ 新建提醒规则</button>
                  <button v-if="signalTab === 'rules'" class="btn btn-sm btn-secondary" @click="runRulesManual">立即检查一遍规则</button>
                </div>
              </div>
              <div class="card-body">
                <!-- 信号流 -->
                <div v-if="signalTab === 'signals'">
                  <div class="inline-actions" style="margin-bottom:12px">
                    <button v-for="f in [{k:'all',t:'全部信号'},{k:'amber',t:'收益与挂0观察'},{k:'blue',t:'口径核对提示'},{k:'slate',t:'回撤与波动观察'}]" :key="f.k" class="chip" :class="{ active: signalToneFilter === f.k }" @click="signalToneFilter = f.k">{{ f.t }}</button>
                  </div>
                  <div v-if="filteredSignals.length">
                    <div v-for="(s, i) in filteredSignals" :key="i" class="feed-item" :class="'tone-' + (s.tone || 'neutral')" style="padding:13px 15px;border-radius:12px;margin-bottom:10px;border:1px solid rgba(127,127,127,.09)">
                      <div class="inline-actions" style="justify-content:space-between">
                        <div class="inline-actions">
                          <span class="badge" :class="s.tone === 'blue' ? 'badge-blue' : (s.tone === 'amber' ? 'badge-warn' : 'badge-neutral')">{{ s.tag }}</span>
                          <strong>{{ s.name }}</strong>
                        </div>
                        <div class="inline-actions">
                          <span class="small muted">截至 {{ s.as_of || '--' }}</span>
                          <button class="btn btn-sm btn-ghost" @click="openRuleModal(s.ref || s.instrument_id, s.tag === '挂0观察' ? 'zero_days_7d' : (s.tag === '区间回撤观察' ? 'drawdown_60d_pct' : 'wanshou_avg7_chg_pct'))">设同类提醒</button>
                        </div>
                      </div>
                      <p style="margin:8px 0 0;line-height:1.65" class="small">{{ s.text }}</p>
                    </div>
                  </div>
                  <div v-else class="empty-state small muted" style="padding:30px;text-align:center;line-height:1.7">
                    当前样本没有触发预设的客观观察条件。<br/>你可以直接到「我的提醒规则」按自己的阈值建立提醒（比如：万份收益低于 0.25、近 7 日挂0达到 2 天、持仓收益率跌破 -5%）。
                  </div>
                </div>

                <!-- 规则与推送 -->
                <div v-else-if="signalTab === 'rules'">
                  <div v-if="rules.length" style="margin-bottom:18px">
                    <div v-for="r in rules" :key="r.id" class="rule-row" style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 0;border-bottom:1px solid rgba(127,127,127,.09);flex-wrap:wrap">
                      <div class="inline-actions" style="flex:1;min-width:240px">
                        <div class="switch" :class="{ 'is-on': r.enabled }" role="switch" :aria-checked="r.enabled" tabindex="0" @click="toggleRuleEnabled(r)" @keyup.enter="toggleRuleEnabled(r)"></div>
                        <div>
                          <div style="font-weight:600">{{ r.name }} <span v-if="!r.enabled" class="badge badge-neutral">已停用</span></div>
                          <div class="small muted">
                            {{ metricLabel(r.metric) }} {{ opLabel(r.operator) }} {{ r.threshold !== null ? r.threshold : '' }}
                            <span v-if="r.channel"> · 渠道：{{ r.channel }}</span>
                            · 作用范围：{{ r.instrument_name || (r.instrument_id ? r.instrument_id : '全部适用资产') }}
                            <span v-if="r.last_triggered_at"> · 上次触发 {{ r.last_triggered_at.slice(0, 16) }}</span>
                          </div>
                        </div>
                      </div>
                      <button class="btn btn-sm btn-ghost" style="color:#C8372D" @click="deleteRuleWithUndo(r)">删除</button>
                    </div>
                  </div>
                  <div v-else class="muted small" style="padding:10px 0 16px">还没有自定义规则。点击右上角「+ 新建提醒规则」，用中文下拉就能配好，不需要写任何公式。</div>

                  <!-- 推送通道设置：折叠，按需出现 -->
                  <div style="margin-top:16px;padding:14px;border-radius:12px;background:rgba(127,127,127,.04)">
                    <div class="inline-actions" style="justify-content:space-between">
                      <div>
                        <div style="font-weight:600">外部推送通道设置（可选）</div>
                        <div class="small muted">默认只写入站内消息中心，不打扰你。需要手机收到推送时选 ntfy 或企业微信并点“发送测试”。</div>
                      </div>
                      <button class="btn btn-sm btn-ghost" @click="toggleHelp('notifyCfg')">{{ openHelpSection === 'notifyCfg' ? '收起设置' : '展开通道配置' }}</button>
                    </div>
                    <div class="collapse-wrap" :class="{ 'is-open': openHelpSection === 'notifyCfg' }" style="margin-top:10px">
                      <div>
                        <template v-if="mode === 'live'">
                          <div class="form-grid" style="margin-top:10px">
                            <div class="form-item">
                              <label>提醒接收方式</label>
                              <select class="input" v-model="settings.notify_channel">
                                <option value="inapp">仅站内消息中心</option>
                                <option value="ntfy">ntfy 手机推送（免费、无需微信订阅配额）</option>
                                <option value="wework">企业微信群机器人 Webhook</option>
                                <option value="email">邮件（SMTP）</option>
                              </select>
                            </div>
                            <div v-if="settings.notify_channel === 'ntfy'" class="form-item">
                              <label>ntfy 主题地址（https://ntfy.sh/你的专属主题名）</label>
                              <input class="input" v-model="settings.ntfy_url" placeholder="例如 https://ntfy.sh/navpulse-你的随机后缀" />
                              <div class="field-hint small muted">在手机 ntfy App 订阅同一个主题名即可收推送；主题名起长一点、难猜一点。</div>
                            </div>
                            <div v-if="settings.notify_channel === 'wework'" class="form-item">
                              <label>企业微信机器人 Webhook 地址</label>
                              <input class="input" v-model="settings.wework_webhook" placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..." />
                            </div>
                            <template v-if="settings.notify_channel === 'email'">
                              <div class="form-item"><label>SMTP 服务器与端口</label><div class="inline-actions"><input class="input" v-model="settings.smtp_host" placeholder="smtp.qq.com / smtp.163.com" /><input class="input" style="max-width:90px" v-model="settings.smtp_port" placeholder="465" /></div></div>
                              <div class="form-item"><label>邮箱账号</label><input class="input" v-model="settings.smtp_user" placeholder="发件邮箱地址" /></div>
                              <div class="form-item"><label>授权码（不是登录密码）</label><input type="password" class="input" v-model="settings.smtp_pass" placeholder="__SET__ 表示已保存" /></div>
                              <div class="form-item"><label>收件邮箱</label><input class="input" v-model="settings.smtp_to" placeholder="默认同发件邮箱" /></div>
                            </template>
                          </div>
                        </template>
                        <div v-else class="small muted" style="margin:8px 0;line-height:1.7">静态托管不保存推送密钥，外部推送请用本机实时模式；提醒规则触发后仅写入上方站内消息中心。</div>
                        <div class="inline-actions" style="margin-top:10px">
                          <button v-if="mode === 'live'" class="btn btn-sm btn-primary" :disabled="settingsBusy" @click="saveNotifySettings">保存推送设置</button>
                          <button class="btn btn-sm btn-secondary" :disabled="settingsBusy" @click="testNotifyPush">发送测试消息</button>
                        </div>
                      </div>
                    </div>
                  </div>

                  <!-- 最近告警记录 -->
                  <div style="margin-top:18px">
                    <div class="inline-actions" style="justify-content:space-between;margin-bottom:8px">
                      <strong class="section-title">触发记录与消息历史</strong>
                      <button v-if="ov.unread_alerts" class="btn btn-sm btn-ghost" @click="ackAll">全部标为已读</button>
                    </div>
                    <div v-if="alerts.length">
                      <div v-for="a in alerts.slice(0, 12)" :key="a.id" class="feed-item" style="padding:9px 0;border-bottom:1px solid rgba(127,127,127,.07);opacity: a.ack ? 0.65 : 1">
                        <div class="inline-actions" style="justify-content:space-between">
                          <strong class="small">{{ a.title }}</strong>
                          <span class="small muted">{{ a.triggered_at.slice(0, 16) }}</span>
                        </div>
                        <div class="small" style="margin-top:4px;line-height:1.55">{{ a.message }}</div>
                        <div v-if="a.delivery_note" class="small muted" style="margin-top:3px;font-size:11px">投递状态：{{ a.delivery_note }}</div>
                      </div>
                    </div>
                    <div v-else class="small muted">暂无触发记录</div>
                  </div>
                </div>

                <!-- 样本分布温度计 -->
                <div v-else-if="signalTab === 'thermo'">
                  <p class="small muted" style="margin-top:0">不做单一短期收益“冠军榜”。这里只对你本地/快照里有新鲜数据的同类样本统计中位数与四分位区间（P25~P75），样本少于 5 只时不给分布结论。</p>
                  <div v-if="signalsData.thermometers && signalsData.thermometers.length" class="grid-2">
                    <div v-for="t in signalsData.thermometers" :key="t.asset_type" class="card" style="padding:16px">
                      <div class="card-title">{{ t.label }}</div>
                      <div class="small muted" style="margin:4px 0 12px">有效样本 N = {{ t.sample_n }} · 新鲜度已过滤</div>
                      <div class="num" style="font-size:30px;font-weight:700">{{ pctTxt(t.median_pct) }} <span class="small muted" style="font-size:13px;font-weight:400">中位数</span></div>
                      <div class="small muted" style="margin-top:8px">中间 50% 样本区间（P25 ~ P75）：{{ fmtNum(t.p25_pct, 2) }}% ~ {{ fmtNum(t.p75_pct, 2) }}%</div>
                      <div class="meter-track" style="margin-top:10px"><div class="meter-fill" :style="{ width: '68%' }"></div></div>
                      <div class="small muted" style="margin-top:8px;font-size:11px">{{ t.metric_basis }}</div>
                    </div>
                  </div>
                  <div v-else class="empty-state small muted" style="padding:26px;text-align:center">当前各资产类别的新鲜样本均不足 5 只，系统按“覆盖率闸门”不输出分布结论。添加更多自选并同步后即可查看。</div>
                  <div v-if="signalsData.estimate_accuracy && signalsData.estimate_accuracy.length" style="margin-top:20px">
                    <div class="section-title" style="margin-bottom:8px">盘中估值源准确率追踪（对比当晚官方净值涨跌）</div>
                    <table class="data-table"><thead><tr><th>估值来源</th><th class="num-cell">可比样本数</th><th class="num-cell">平均绝对误差（百分点）</th></tr></thead>
                      <tbody><tr v-for="e in signalsData.estimate_accuracy" :key="e.source"><td>{{ e.source }}</td><td class="num-cell num">{{ e.samples }}</td><td class="num-cell num">{{ e.mae_pct_point }}</td></tr></tbody>
                    </table>
                  </div>
                </div>

                <!-- 区间报告 -->
                <div v-else>
                  <div class="inline-actions" style="justify-content:space-between;margin-bottom:12px;flex-wrap:wrap">
                    <div class="seg">
                      <button v-for="p in [{k:'7',t:'近7天'},{k:'30',t:'近30天'},{k:'month',t:'本月'},{k:'year',t:'今年'}]" :key="p.k" class="seg-btn" :class="{ active: periodPreset === p.k }" @click="setPeriod(p.k)">{{ p.t }}</button>
                    </div>
                    <span class="small muted">统计区间：{{ ov.start_date }} 至 {{ ov.anchor_date }} · 按确认归属日计入现金流</span>
                  </div>
                  <div class="kv-grid">
                    <div class="kv-item"><dt>期末已确认市值</dt><dd>¥{{ money(ov.totals.confirmed_market_value || 0) }}</dd></div>
                    <div class="kv-item"><dt>区间外部净投入</dt><dd>¥{{ money(ov.totals.period_external_flow || 0) }}</dd></div>
                    <div class="kv-item"><dt>区间收益</dt><dd :class="trendClass(ov.totals.period_gain)">{{ moneySigned(ov.totals.period_gain || 0) }}</dd></div>
                    <div class="kv-item"><dt>修正 Dietz 收益率</dt><dd>{{ pctTxt(ov.totals.period_dietz_pct) }}</dd></div>
                    <div class="kv-item"><dt>XIRR 年化（本区间口径）</dt><dd>{{ pctTxt(ov.totals.period_xirr_pct) }}</dd></div>
                    <div class="kv-item"><dt>在途待确认金额</dt><dd>¥{{ money(ov.totals.in_transit || 0) }}</dd></div>
                  </div>
                  <VChart :option="trendChartOption" :height="250"></VChart>
                  <div class="section-title" style="margin:16px 0 8px">区间收益贡献（按持仓明细）</div>
                  <div class="table-wrap">
                    <table class="data-table">
                      <thead><tr><th>产品 / 账户</th><th class="num-cell">期末市值</th><th class="num-cell">区间收益</th><th class="num-cell">区间 Dietz</th><th class="num-cell">全周期 XIRR</th><th class="num-cell">对账</th></tr></thead>
                      <tbody>
                        <tr v-for="p in (ov.positions || []).filter(x => x.market_value > 0 || x.in_transit > 0 || Math.abs(x.period_gain || 0) > 0.005)" :key="p.key">
                          <td><strong>{{ p.name }}</strong><div class="small muted">{{ p.account_name }}</div></td>
                          <td class="num-cell num">{{ money(p.market_value) }}</td>
                          <td class="num-cell num" :class="trendClass(p.period_gain)">{{ moneySigned(p.period_gain) }}</td>
                          <td class="num-cell num">{{ pctTxt(p.dietz_pct) }}</td>
                          <td class="num-cell num">{{ pctTxt(p.xirr_pct) }}</td>
                          <td class="num-cell"><span class="badge" :class="Math.abs(p.reconcile_diff || 0) < 0.02 ? 'badge-ok' : 'badge-risk'">{{ Math.abs(p.reconcile_diff || 0) < 0.02 ? '已对平' : '有差额' }}</span></td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <!-- ==================== 6. 工具与数据 ==================== -->
          <div v-else-if="view === 'tools'" key="tools">
            <!-- 4 合 1 收益计算器 -->
            <div class="card" style="margin-bottom:16px">
              <div class="card-head">
                <div class="card-title">收益速算工具箱</div>
                <div class="card-sub">边输入边出结果，不需要点“计算”；所有口径公式透明可查</div>
              </div>
              <div class="card-body">
                <div class="seg" style="margin-bottom:14px;flex-wrap:wrap">
                  <button v-for="t in [{k:'nav',t:'净值算年化'},{k:'wanshou',t:'万份收益与7日年化换算'},{k:'interest',t:'定期单利/复利利息'},{k:'repo',t:'逆回购滚存测算'}]" :key="t.k" class="seg-btn" :class="{ active: calcTab === t.k }" @click="calcTab = t.k">{{ t.t }}</button>
                </div>

                <div v-if="calcTab === 'nav'" class="grid-2">
                  <div class="form-grid">
                    <div class="form-item"><label>起始单位净值</label><input class="input num" v-model="calc.navStart" inputmode="decimal" /></div>
                    <div class="form-item"><label>期末单位净值</label><input class="input num" v-model="calc.navEnd" inputmode="decimal" /></div>
                    <div class="form-item"><label>间隔自然日数</label><input class="input num" v-model="calc.navDays" inputmode="numeric" /></div>
                  </div>
                  <div style="padding:14px;border-radius:12px;background:rgba(127,127,127,.05)">
                    <div class="kv-grid" style="margin:0">
                      <div class="kv-item"><dt>区间实际涨跌幅</dt><dd :class="trendClass(calcResults.rawRet)">{{ pctTxt(calcResults.rawRet) }}</dd></div>
                      <div class="kv-item"><dt>简单年化（公式与理财披露一致）</dt><dd>{{ calcResults.simpleAnn !== null ? fmtPct(calcResults.simpleAnn) : '--' }}</dd></div>
                      <div class="kv-item"><dt>复利年化</dt><dd>{{ calcResults.compAnn !== null ? fmtPct(calcResults.compAnn) : '--' }}</dd></div>
                    </div>
                    <p class="small muted" style="margin:8px 0 0">简单年化 =（期末净值 − 起始净值）÷ 起始净值 ÷ 天数 × 365；成立不足一年产品参考简单年化更直观，不代表未来收益。</p>
                  </div>
                </div>

                <div v-else-if="calcTab === 'wanshou'">
                  <div class="grid-2">
                    <div>
                      <div class="form-item">
                        <label>输入近 7 天每日万份收益（逗号隔开）</label>
                        <input class="input num" v-model="calc.wList" placeholder="例：0.21,0.22,0.20,0.23,0.21,0.19,0.24" />
                      </div>
                      <div style="padding:14px;border-radius:12px;background:rgba(127,127,127,.05);margin-top:8px">
                        <div class="small muted">复利七日年化（∏(1+w/10000)^(365/7)−1）</div>
                        <div class="num" style="font-size:26px;font-weight:700;margin:4px 0">{{ calcResults.w7 !== null ? fmtNum(calcResults.w7, 4) + '%' : '--' }}</div>
                        <div class="small muted">7 日简单日均万份收益：{{ calcResults.wMean7 !== null ? fmtNum(calcResults.wMean7, 4) : '--' }}</div>
                        <div v-if="calcResults.wErr" class="small" style="color:#D98A2B;margin-top:4px">{{ calcResults.wErr }}</div>
                      </div>
                    </div>
                    <div>
                      <div class="form-item">
                        <label>反推：已知目标 7 日年化（%），日均万份收益需多少</label>
                        <input class="input num" v-model="calc.target7d" inputmode="decimal" />
                      </div>
                      <div style="padding:14px;border-radius:12px;background:rgba(127,127,127,.05);margin-top:8px">
                        <div class="small muted">按复利不变粗估日均万份收益</div>
                        <div class="num" style="font-size:26px;font-weight:700;margin:4px 0">{{ fmtNum(calcResults.targetW, 4) }} <span class="small muted">元/万份</span></div>
                        <p class="small muted" style="margin:0">例：10000 元本金、年化 2.0% 约相当于每天万份收益 0.543 元。</p>
                      </div>
                    </div>
                  </div>
                </div>

                <div v-else-if="calcTab === 'interest'">
                  <div class="grid-2">
                    <div class="form-grid">
                      <div class="form-item"><label>本金（元）</label><input class="input num" v-model="calc.principal" inputmode="decimal" /></div>
                      <div class="form-item"><label>年化利率（%）</label><input class="input num" v-model="calc.ratePct" inputmode="decimal" /></div>
                      <div class="form-item"><label>计息天数</label><input class="input num" v-model="calc.days" inputmode="numeric" /></div>
                      <div class="form-item"><label>计息基准</label><select class="input" v-model="calc.basis"><option :value="360">360 天（定期常用）</option><option :value="365">365 天</option></select></div>
                      <label class="check-row"><input type="checkbox" v-model="calc.compound" /> 按日复利（不勾选为单利）</label>
                    </div>
                    <div style="padding:14px;border-radius:12px;background:rgba(127,127,127,.05)">
                      <div class="kv-grid" style="margin:0">
                        <div class="kv-item"><dt>预计利息</dt><dd>¥{{ money(calcResults.interest) }}</dd></div>
                        <div class="kv-item"><dt>到期本息合计</dt><dd>¥{{ money(calcResults.maturityValue) }}</dd></div>
                      </div>
                    </div>
                  </div>
                </div>

                <div v-else>
                  <div class="grid-2">
                    <div class="form-grid">
                      <div class="form-item"><label>初始本金（元）</label><input class="input num" v-model="calc.repoPrincipal" inputmode="decimal" /></div>
                      <div class="form-item"><label>假设每次成交年化（%）</label><input class="input num" v-model="calc.repoRate" inputmode="decimal" /></div>
                      <div class="form-item"><label>每期实际占款天数</label><input class="input num" v-model="calc.repoDays" inputmode="numeric" /><div class="field-hint small muted">注意：周四做 1 天期常计 3 天息，以交割单为准</div></div>
                      <div class="form-item"><label>连续滚存期数</label><input class="input num" v-model="calc.repoRolls" inputmode="numeric" /></div>
                    </div>
                    <div style="padding:14px;border-radius:12px;background:rgba(127,127,127,.05)">
                      <div class="kv-grid" style="margin:0">
                        <div class="kv-item"><dt>滚存后本息</dt><dd>¥{{ money(calcResults.rollTotal) }}</dd></div>
                        <div class="extra"></div>
                        <div class="kv-item"><dt>累计利息合计</dt><dd>¥{{ money(calcResults.rollInterest) }}</dd></div>
                      </div>
                      <p class="small muted" style="margin:8px 0 0">假设每期都能按同一利率续作的理想测算；实际利率盘中波动，结果不代表收益承诺。</p>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 导入导出与补录 -->
            <div class="card" style="margin-bottom:16px">
              <div class="card-head">
                <div class="card-title">导入、备份与手动补录</div>
                <div class="card-sub">你的数据随时可完整带走，不寄人篱下；导入 CSV 重复执行会自动去重</div>
              </div>
              <div class="card-body">
                <div class="grid-2">
                  <div style="padding:14px;border:1px solid rgba(127,127,127,.12);border-radius:12px">
                    <div style="font-weight:600;margin-bottom:6px">CSV 导入交易流水</div>
                    <p class="small muted" style="margin:0 0 8px">支持中文表头（代码、产品名称、方向、申请日、金额/份额、净值、手续费）。粘贴银行导出的文本或直接选 CSV 文件。</p>
                    <div class="inline-actions" style="margin-bottom:8px">
                      <label class="btn btn-sm btn-secondary" style="cursor:pointer">选择 CSV 文件<input type="file" accept=".csv,text/csv" class="sr-only" @change="onCsvFile" /></label>
                      <button class="btn btn-sm btn-ghost" @click="onCsvPaste">填入模板试试</button>
                    </div>
                    <textarea v-model="csvState.text" class="input mono" rows="4" placeholder="代码,产品名称,资产类型,方向,申请日,确认日,金额,份额,净值,手续费,备注..." style="font-size:12px"></textarea>
                    <div class="form-item" style="margin-top:8px">
                      <label class="small">导入到账户</label>
                      <select class="input" v-model="csvState.accountId">
                        <option value="">自动创建默认导入账户</option>
                        <option v-for="a in (ov.accounts || [])" :key="a.id" :value="a.id">{{ a.name }}（{{ a.channel_org || a.name }}）</option>
                      </select>
                    </div>
                    <div class="inline-actions" style="margin-top:8px">
                      <button class="btn btn-sm btn-primary" :disabled="modal.busy || !csvState.text" @click="runCsvImport">{{ modal.busy && !modal.type ? '正在导入…' : '校验并导入' }}</button>
                    </div>
                    <div v-if="csvState.result" style="margin-top:10px" class="small">
                      <div :class="csvState.result.imported > 0 || !(csvState.result.errors || []).length ? '' : ''">
                        成功 <strong>{{ csvState.result.imported || 0 }}</strong> 笔 · 重复跳过 <strong>{{ csvState.result.skipped_duplicates || 0 }}</strong> 笔 · 失败 <strong>{{ (csvState.result.errors || []).length }}</strong> 行
                      </div>
                      <ul v-if="csvState.result.errors && csvState.result.errors.length" style="margin:6px 0 0;padding-left:18px;color:#C8372D">
                        <li v-for="(er, i) in csvState.result.errors.slice(0, 10)" :key="i">第 {{ er.row }} 行：{{ er.reason }}</li>
                      </ul>
                    </div>
                  </div>

                  <div style="padding:14px;border:1px solid rgba(127,127,127,.12);border-radius:12px">
                    <div style="font-weight:600;margin-bottom:6px">JSON 全量备份与恢复</div>
                    <p class="small muted" style="margin:0 0 10px">包含账户、持仓、流水、净值序列、额度快照和提醒规则。换电脑或找回数据一键恢复。</p>
                    <div class="inline-actions" style="flex-wrap:wrap">
                      <button class="btn btn-sm btn-primary" @click="downloadBackupJson">下载完整备份 (.json)</button>
                      <label class="btn btn-sm btn-secondary" style="cursor:pointer">选择备份文件恢复<input type="file" accept=".json,application/json" class="sr-only" @change="onBackupFile" /></label>
                    </div>
                    <div v-if="importBackupState.payload" class="banner-note info" style="margin-top:10px;display:block">
                      <div class="small">{{ importBackupState.summary }}</div>
                      <div class="inline-actions" style="margin-top:8px">
                        <button class="btn btn-sm btn-primary" @click="runImportBackup">确认合并恢复</button>
                        <button class="btn btn-sm btn-ghost" @click="importBackupState.payload = null; importBackupState.summary = ''">取消</button>
                      </div>
                    </div>
                    <hr style="border:0;border-top:1px solid rgba(127,127,127,.1);margin:14px 0" />
                    <div class="inline-actions" style="justify-content:space-between;flex-wrap:wrap">
                      <span class="small" style="font-weight:600">未覆盖份额手动补净值/万份收益</span>
                      <div class="inline-actions">
                        <button class="btn btn-sm btn-secondary" @click="openManualNavModal()">手动补录一条</button>
                        <button class="btn btn-sm btn-ghost" @click="seedDemoWithUndo">载入演示</button>
                        <button class="btn btn-sm btn-ghost" @click="clearDemoConfirm">清除演示</button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 数据源健康与手动同步 -->
            <div class="card" style="margin-bottom:16px">
              <div class="card-head">
                <div class="card-title">数据源健康度与停更排查</div>
                <div class="card-sub">先归因再处理：区分“机构尚未披露”与“上游源报错”，不盲目高频重试</div>
              </div>
              <div class="card-body">
                <div class="grid-kpi" style="margin-bottom:14px">
                  <div v-for="p in (ov.provider_summary || [])" :key="p.provider" class="kpi-card">
                    <div class="inline-actions" style="justify-content:space-between">
                      <span class="kpi-label">{{ p.provider }}</span>
                      <span class="badge" :class="p.status === 'ok' ? 'badge-ok' : 'badge-warn'">{{ p.status === 'ok' ? '正常' : '需关注' }}</span>
                    </div>
                    <div class="small" style="margin-top:8px">最新数据时点：{{ p.source_as_of || '—' }}</div>
                    <div class="small muted" style="margin-top:4px;font-size:11px">{{ p.checked_at.slice(5, 16) }} · {{ p.message }}</div>
                  </div>
                  <div v-if="!(ov.provider_summary || []).length" class="muted small">暂无数据源巡检记录</div>
                </div>

                <template v-if="mode === 'live'">
                  <div class="grid-2">
                    <div>
                      <label class="small" style="font-weight:600">手动同步基金/货基净值（6位代码，逗号分隔）</label>
                      <div class="inline-actions" style="margin-top:6px">
                        <input class="input" v-model="syncInputFunds" style="flex:1" />
                        <button class="btn btn-sm btn-primary" :disabled="modal.busy" @click="runManualSyncFunds">同步基金</button>
                      </div>
                    </div>
                    <div>
                      <label class="small" style="font-weight:600">手动同步中银理财份额代码（逗号分隔）</label>
                      <div class="inline-actions" style="margin-top:6px">
                        <input class="input" v-model="syncInputBoc" style="flex:1" />
                        <button class="btn btn-sm btn-secondary" :disabled="modal.busy" @click="runManualSyncBoc">同步份额</button>
                      </div>
                    </div>
                  </div>
                  <div class="inline-actions" style="margin-top:12px">
                    <button class="btn btn-sm btn-ghost" @click="loadLogs">{{ logs.length ? '刷新采集日志' : '查看最近采集日志' }}</button>
                  </div>
                </template>
                <div v-else class="small muted" style="padding:10px 0;line-height:1.7">
                  公开静态快照由部署任务定时更新；静态托管环境不能在服务器后台执行爬虫或抓取银行接口。如果你想自己随时抓更多机构或保持本地 24 小时额度采集，请运行项目自带的 run_local.py（本地实时模式）。
                </div>
                <div v-if="syncDetail" style="margin-top:10px">
                  <pre class="small mono" style="white-space:pre-wrap;max-height:200px;overflow:auto;padding:10px;border-radius:10px;background:rgba(127,127,127,.06)">{{ syncDetail }}</pre>
                </div>
                <div v-if="logs.length" class="table-wrap" style="margin-top:12px">
                  <table class="data-table">
                    <thead><tr><th>时间</th><th>来源</th><th>状态</th><th class="num-cell">耗时</th><th>数据时点</th><th>说明</th></tr></thead>
                    <tbody><tr v-for="l in logs.slice(0, 20)" :key="l.id"><td class="small num">{{ l.created_at.slice(5, 19) }}</td><td>{{ l.provider }}</td><td><span class="badge" :class="l.status === 'ok' ? 'badge-ok' : 'badge-warn'">{{ l.status }}</span></td><td class="num-cell num">{{ l.latency_ms }}ms</td><td class="small">{{ l.source_as_of }}</td><td class="small muted">{{ l.message }}</td></tr></tbody>
                  </table>
                </div>
              </div>
            </div>

            <!-- 免费部署与公开门户指南（自解释手风琴） -->
            <div class="card" style="margin-bottom:16px">
              <div class="card-head">
                <div class="card-title">怎么让别人免费方便地访问？（部署方案说明）</div>
                <div class="card-sub">当前内置两种形态：完整私有后端 vs 零成本静态门户（本页架构就是为此设计的）</div>
              </div>
              <div class="card-body">
                <div v-for="h in [
                  {k:'deployA', t:'方案 A（推荐零成本自动更新）：GitHub Pages + GitHub Actions 定时快照'},
                  {k:'deployB', t:'方案 B（立即可用的临时/免费分享链接）：纯静态托管发布 dist_site 目录'},
                  {k:'deployC', t:'方案 C（隐私极致与 24 小时提醒）：本机实时模式 + Tailscale 私网访问'},
                  {k:'legal', t:'公开分享前必读：命名、展示排序与数据授权边界'}
                ]" :key="h.k" style="border-bottom:1px solid rgba(127,127,127,.1);padding:10px 0">
                  <button class="btn btn-ghost" style="width:100%;justify-content:space-between;font-weight:600" @click="toggleHelp(h.k)">
                    <span>{{ h.t }}</span><span>{{ openHelpSection === h.k ? '−' : '+' }}</span>
                  </button>
                  <div class="collapse-wrap" :class="{ 'is-open': openHelpSection === h.k }">
                    <div class="small" style="padding:4px 4px 12px;line-height:1.8;color:inherit">
                      <template v-if="h.k === 'deployA'">
                        <p>项目已自带 <code>.github/workflows/pages-snapshot.yml</code> 与 <code>scripts/build_snapshot.py</code>。把代码放到一个公开 GitHub 仓库并在 Settings → Pages 选择 “GitHub Actions” 即可：</p>
                        <p>1）GitHub Actions 每天按北京时间 08:15 / 10:15 / 13:15 / 15:15 / 20:15（UTC 定时）拉取公开净值并生成 <code>dist_site</code>；<br/>2）公开页面里只放公开行情快照，不包含你的私人持仓；<br/>3）别人打开链接看到的是实时更新的公开观察池，而他们自己记的账只存在各自的浏览器里。<br/>注意：GitHub Actions 在高峰期可能延迟数分钟；境外服务器抓部分银行官网可能遇到地域风控，脚本会自动保留上次成功数据并标注时点。</p>
                      </template>
                      <template v-else-if="h.k === 'deployB'">
                        <p>运行 <code>python scripts/build_snapshot.py</code> 后生成的 <code>dist_site/</code> 是纯静态目录，可以直接丢到 GitHub Pages、Cloudflare Pages（免费版）或 WorkBuddy 免费站点发布，无需买服务器、无需数据库。</p>
                        <p>想更新公开数据时重新运行一次生成脚本再发布即可。</p>
                      </template>
                      <template v-else-if="h.k === 'deployC'">
                        <p>在电脑运行 <code>python run_local.py</code>（默认只监听 127.0.0.1:8765）。如果希望出门在外用手机看自己实时账本，安装 Tailscale 组私网后访问 <code>http://你的电脑私网IP:8765</code>（启动时设 <code>NAVPULSE_HOST=0.0.0.0</code> 并配置 <code>NAVPULSE_ACCESS_TOKEN</code>）。私人数据不经过任何公网服务器。</p>
                      </template>
                      <template v-else>
                        <p>1）公开名称尽量避开《金融产品网络营销管理办法》第 18 条列举的“金融、银行、理财、基金、资产管理”等字样（所以本站定名“份额观测台”）；<br/>2）页面不做“简单按短期业绩高低排名推荐”或收益预测，只用分布统计与客观阈值；<br/>3）中国理财网声明禁止未经许可用于出售牟利的数据转售；AKShare 声明仅限学术研究。若未来做面向公众收费的平台，需先解决数据授权、ICP 许可、机构委托及投顾牌照边界。<br/>4）个人持仓属敏感金融信息，公网部署时务必设置 <code>NAVPULSE_ACCESS_TOKEN</code>，不要收集银行密码或短信验证码。</p>
                      </template>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <!-- 动效自测面板 -->
            <div class="card">
              <div class="card-head" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
                <div>
                  <div class="card-title">动效流畅度自检</div>
                  <div class="card-sub">尊重系统“减少动态效果”；动画只使用合成属性 transform/opacity，所有补间可被打断</div>
                </div>
                <button class="btn btn-sm btn-secondary" :disabled="motionTesting" @click="runMotionBench">{{ motionTesting ? '测量中（约2秒）…' : '实测当前页面帧率' }}</button>
              </div>
              <div v-if="motionFpsReport" class="card-body small muted">
                实测帧率约 <strong>{{ motionFpsReport.avg_fps }}</strong> fps · P95 帧间隔 <strong>{{ motionFpsReport.p95_frame_ms }}</strong> ms · 系统减少动态效果：{{ reducedMotionText }}
              </div>
            </div>
          </div>
        </transition>

        <footer class="small muted" style="margin-top:22px;text-align:center;line-height:1.7;opacity:.85">
          数据来自公开披露渠道与公开行情接口，可能存在 T+1/T+2 披露滞后、盘中估值误差或接口变动，请以管理机构正式披露与成交确认单为准。<br/>
          本站仅作个人记账与客观信息整理，不提供收益承诺或买卖建议。市场有风险，投资需谨慎。
        </footer>
      </main>

      <!-- 移动端底部标签栏 -->
      <nav class="mobile-nav" aria-label="移动端主导航">
        <button v-for="n in navItems" :key="n.key" class="nav-item" :class="{ active: view === n.key }" @click="go(n.key)">
          <span class="nav-icon" v-html="icon(n.key)"></span>
          <span style="font-size:11px;white-space:nowrap">{{ n.short || n.label }}</span>
        </button>
      </nav>
    </div>

    <!-- ==================== 弹窗层 ==================== -->
    <!-- 底部浮动对比托盘：选中时出现，清空即消失，再按取消键可撤回 -->
    <transition name="fade">
      <div v-if="compareList.length && modal.type !== 'compare'" class="compare-tray">
        <div class="compare-tray-inner">
          <div class="compare-tray-chips">
            <span class="compare-tray-label">对比 ({{ compareList.length }}/4)</span>
            <span v-for="c in compareList" :key="c.key" class="compare-chip" :title="c.name">
              {{ c.name.length > 12 ? c.name.slice(0, 12) + '…' : c.name }}
              <button type="button" aria-label="移出对比" @click="removeCompareKey(c.key)">×</button>
            </span>
          </div>
          <div class="inline-actions">
            <button class="btn btn-sm btn-ghost" @click="compareList = []">清空</button>
            <button class="btn btn-sm btn-primary" :disabled="compareList.length < 1" @click="openCompareModal">并排对比 ({{ compareList.length }})</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="modal">
      <div v-if="modal.type" class="modal-mask" @mousedown.self="closeModal">
        <!-- 1. 记一笔 -->
        <div v-if="modal.type === 'tx'" class="modal-card">
          <div class="modal-head card-head">
            <div><div class="card-title">记一笔</div><div class="card-sub">选产品和金额就行，份额互算、预计确认日和账户创建交给系统</div></div>
            <button class="icon-btn" :disabled="modal.busy" @click="closeModal" aria-label="关闭"><span v-html="ICONS.close"></span></button>
          </div>
          <div class="modal-body card-body">
            <!-- 产品选择 -->
            <div class="form-item" style="margin-bottom:12px">
              <label>产品 *</label>
              <div v-if="txForm.instrument && !(txForm.instResults && txForm.instResults.length)" class="inline-actions" style="justify-content:space-between;padding:10px 12px;border-radius:10px;background:rgba(44,75,117,.06)">
                <div>
                  <strong>{{ txForm.instrument.name }}</strong>
                  <span class="small muted" style="margin-left:6px">{{ txForm.instrument.share_code || txForm.instrument.fund_code || '' }} · {{ txIsBalance ? '余额/万份收益记账' : '按份额×净值记账' }}</span>
                </div>
                <button class="link-btn" @click="replaceTxInstrumentWithSearch">更换</button>
              </div>
              <template v-else>
                <input class="input" v-model="txForm.instQuery" placeholder="输入基金代码、份额代码或名称搜索" @input="txForm.instrument = null" />
                <div v-if="txForm.instResults && txForm.instResults.length && txForm.instResults[0].title" class="search-results-inline">
                  <div v-for="(c, i) in txForm.instResults.slice(0, 6)" :key="i" class="search-row clickable-row" @click="chooseTxResultUnified(c)">
                    <div><strong class="small">{{ c.title }}</strong><div class="small muted">{{ c.code_label }} · {{ c.subtitle }}</div></div>
                    <span class="badge badge-blue">选择</span>
                  </div>
                </div>
                <div class="inline-actions" style="margin-top:6px">
                  <span class="small muted">还没入库？</span>
                  <button class="btn btn-sm btn-secondary" :disabled="!!txForm.quickAdding || !txForm.instQuery.trim()" @click="inlineQuickAddInTx">{{ txForm.quickAdding ? '自动拉取中…' : '一键拉取并选中（保留已填内容）' }}</button>
                </div>
              </template>
            </div>

            <div class="form-grid">
              <div class="form-item">
                <label>业务类型</label>
                <select class="input" v-model="txForm.side">
                  <option value="BUY">{{ txIsBalance ? '存入本金（余额增加）' : '申购 / 买入' }}</option>
                  <option value="SELL">{{ txIsBalance ? '取出本金（余额减少）' : '赎回 / 卖出' }}</option>
                  <option value="DIVIDEND">{{ txIsBalance ? '收益入账（不计本金）' : '现金分红' }}</option>
                </select>
              </div>
              <div class="form-item">
                <label>放在哪个平台 / 渠道 *</label>
                <input class="input" list="channel-options" v-model="txForm.channel_org" @input="txForm.account_id = null" placeholder="如 微众银行、招商银行、支付宝" />
                <datalist id="channel-options">
                  <option v-for="a in (ov.accounts || [])" :key="a.id" :value="a.channel_org || a.name"></option>
                  <option value="微众银行"></option><option value="招商银行"></option><option value="支付宝"></option><option value="微信零钱通"></option><option value="网商银行"></option><option value="证券公司"></option>
                </datalist>
                <div class="field-hint small muted">新平台名会自动创建对应账本，不用提前手工建账户。</div>
              </div>

              <div class="form-item">
                <label>申请/操作日期</label>
                <input type="date" class="input" v-model="txForm.order_date" />
              </div>

              <!-- 确认模式只对非分红、非余额型显示 -->
              <div v-if="!txIsBalance && txForm.side !== 'DIVIDEND'" class="form-item">
                <label>确认状态</label>
                <select class="input" v-model="txForm.confirmedMode">
                  <option value="pending">待确认（净值出来后自动入账）</option>
                  <option value="confirmed">我已知道确认结果</option>
                </select>
              </div>
            </div>

            <!-- 份额型金额/份额互算 -->
            <div v-if="!txIsBalance" style="margin-top:12px;padding:12px;border-radius:12px;background:rgba(127,127,127,.04)">
              <div v-if="txForm.side !== 'DIVIDEND'" class="form-grid">
                <div class="form-item">
                  <label>{{ txForm.side === 'BUY' ? '申购金额（元）' : '赎回金额参考（元，可选）' }}</label>
                  <input class="input num" v-model="txForm.amount" inputmode="decimal" placeholder="0.00" @input="recalcFrom('amount')" />
                </div>
                <div v-if="txForm.confirmedMode === 'confirmed'" class="form-item">
                  <label>确认份额</label>
                  <input class="input num" v-model="txForm.shares" inputmode="decimal" placeholder="自动互算" @input="recalcFrom('shares')" />
                </div>
                <div v-else-if="txForm.side === 'SELL'" class="form-item">
                  <label>赎回份额</label>
                  <input class="input num" v-model="txForm.shares" inputmode="decimal" placeholder="按份额赎回时填写" />
                </div>
                <div v-if="txForm.confirmedMode === 'confirmed'" class="form-item">
                  <label>确认单位净值</label>
                  <input class="input num" v-model="txForm.nav" inputmode="decimal" placeholder="如 1.0234" @input="recalcFrom('nav')" />
                </div>
                <div class="form-item">
                  <label>手续费（元）</label>
                  <input class="input num" v-model="txForm.fee" inputmode="decimal" @input="recalcFrom('amount')" />
                </div>
              </div>
              <div v-else class="form-item">
                <label>现金分红金额（元）</label>
                <input class="input num" v-model="txForm.amount" inputmode="decimal" placeholder="0.00" />
              </div>
              <div class="inline-actions" style="margin-top:8px;justify-content:space-between">
                <div class="small muted">
                  <template v-if="txForm.confirmedMode === 'pending'">预计确认日：<strong>{{ txExpectedDate }}</strong>（T+{{ txForm.instrument ? txForm.instrument.confirm_t : 1 }} 交易日推算，已跳过周末{{ txAfterCutoffAuto ? '，今日已过 15:00 自动顺延' : '' }}）。净值公布后自动确认，无需盯单。</template>
                  <template v-else>输入金额与净值自动互算份额，结果可按银行确认单微调。</template>
                </div>
                <button v-if="txForm.side === 'SELL'" class="link-btn" @click="fillAllSell">全部卖出可用份额</button>
              </div>
              <div v-if="selectedPositionForTx" class="small muted" style="margin-top:6px">当前该账户持有：{{ fmtNum(selectedPositionForTx.shares, 2) }} 份 · 成本均价 {{ fmtNum(selectedPositionForTx.avg_cost, 4) }}</div>
            </div>

            <!-- 余额型金额输入 -->
            <div v-else style="margin-top:12px;padding:12px;border-radius:12px;background:rgba(127,127,127,.04)">
              <div class="form-item">
                <label>{{ txForm.side === 'BUY' ? '存入本金金额（元）' : (txForm.side === 'SELL' ? '取出本金金额（元）' : '本次结息/收益金额（元）') }} *</label>
                <input class="input num" v-model="txForm.amount" inputmode="decimal" placeholder="0.00" />
              </div>
              <p class="small muted" style="margin:8px 0 0">系统自动把本金变动记入现金流、收益入账识别为收益，不需要你手工算“这次余额变化是存了钱还是赚了息”。</p>
            </div>

            <!-- 高级：内部划转与覆盖顺延（默认折叠，不占常规视线） -->
            <div v-if="!txIsBalance && txForm.side !== 'DIVIDEND'" style="margin-top:10px">
              <button class="link-btn" @click="toggleHelp('txAdv')">{{ openHelpSection === 'txAdv' ? '收起高级确认规则' : '高级选项：内部划转 / 确认截止时间' }}</button>
              <div class="collapse-wrap" :class="{ 'is-open': openHelpSection === 'txAdv' }" style="margin-top:6px">
                <div class="form-grid">
                  <label class="check-row small"><input type="checkbox" v-model="txForm.is_transfer" /> 内部划转（份额搬家，不计外部申赎现金流）</label>
                  <div class="form-item">
                    <label>确认时点推算</label>
                    <select class="input" @change="txForm.after_cutoff_override = $event.target.value === 'auto' ? null : ($event.target.value === '1')" :value="txForm.after_cutoff_override === null ? 'auto' : (txForm.after_cutoff_override ? '1' : '0')">
                      <option value="auto">自动判断（今天 15:00 后顺延）</option>
                      <option value="1">按晚于截止时间处理</option>
                      <option value="0">按早于截止时间处理</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="modal-foot card-foot" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 18px;border-top:1px solid rgba(127,127,127,.1)">
            <span class="small" :style="{ color: txSubmitHint ? '#6E6E73' : '#1D8A63' }">{{ txSubmitHint || '✓ 信息齐全，可以保存' }}</span>
            <div class="inline-actions">
              <button class="btn btn-ghost" :disabled="modal.busy" @click="closeModal">取消</button>
              <button class="btn btn-primary" :disabled="modal.busy || !!txSubmitHint" @click="submitTx">{{ modal.busy ? '保存中…' : '保存这一笔' }}</button>
            </div>
          </div>
          <div v-if="modal.error" style="padding:0 18px 14px;color:#C8372D" class="small">{{ modal.error }}</div>
        </div>

        <!-- 2. 添加产品 -->
        <div v-else-if="modal.type === 'addProduct'" class="modal-card modal-wide">
          <div class="modal-head card-head">
            <div><div class="card-title">{{ addState.forQuota ? '添加渠道额度监控产品' : '添加产品' }}</div><div class="card-sub">系统自动识别基金/理财份额并拉取首次净值</div></div>
            <button class="icon-btn" :disabled="modal.busy" @click="closeModal"><span v-html="ICONS.close"></span></button>
          </div>
          <div class="modal-body card-body">
            <input class="input" v-model="addState.q" autofocus placeholder="粘贴代码、名称或银行 App 分享链接/文案" style="padding:11px 13px;font-size:14px" />
            <div class="small muted" style="margin-top:6px">{{ addState.searching ? '检索中…' : (addState.hint || '试试：000198、LXTT54A、中银理财，或粘贴一段产品文案') }}</div>
            <div v-if="filteredAddItems.length" class="search-results-inline" style="margin-top:10px">
              <div v-for="(it, i) in filteredAddItems" :key="i" class="search-row">
                <div><strong>{{ it.title }}</strong><div class="small muted">{{ it.subtitle }}</div></div>
                <button class="btn btn-sm" :class="it.added_ok ? 'btn-secondary' : 'btn-primary'" :disabled="!!it._adding" @click="addCandidate(it)">{{ it._adding ? '同步中…' : (it.added_ok ? '✓ 已添加' : (it.action_label || '添加')) }}</button>
              </div>
            </div>
            <div style="margin-top:14px"><button class="link-btn" @click="addState.manualOpen = !addState.manualOpen">{{ addState.manualOpen ? '收起手动建档' : '找不到？手动建档（无需代码也能记）' }}</button></div>
            <div v-if="addState.manualOpen" style="margin-top:8px" class="form-grid">
              <div class="form-item"><label>产品名称 *</label><input class="input" v-model="addState.manualName" /></div>
              <div class="form-item"><label>代码（可空）</label><input class="input" v-model="addState.manualCode" /></div>
              <div class="form-item"><label>类型</label><select class="input" v-model="addState.manualKind"><option value="bank_wealth_nav">净值型理财</option><option value="money">货币基金/活期</option><option value="fixed">定期存款</option></select></div>
              <div class="form-item"><label>平台</label><input class="input" v-model="addState.manualChannel" /></div>
              <div><button class="btn btn-sm btn-primary" :disabled="modal.busy" @click="manualAddProduct">保存档案</button></div>
            </div>
            <div v-if="modal.error" class="small" style="color:#C8372D;margin-top:8px">{{ modal.error }}</div>
          </div>
        </div>

        <!-- 3. 额度文案粘贴 -->
        <div v-else-if="modal.type === 'quotaText'" class="modal-card">
          <div class="modal-head card-head">
            <div><div class="card-title">粘贴 App 额度文案自动识别</div><div class="card-sub">先识别预览，你核对无误后再保存</div></div>
            <button class="icon-btn" @click="closeModal"><span v-html="ICONS.close"></span></button>
          </div>
          <div class="modal-body card-body">
            <textarea class="input" rows="4" v-model="quotaTextForm.text" placeholder="粘贴银行 App 额度那一行文字，例如：‘本产品今日剩余额度 25,000.00 元’ 或 ‘该产品已售罄’" @input="quotaTextForm.preview = null"></textarea>
            <button class="btn btn-sm btn-secondary" style="margin-top:8px" @click="parseQuotaTextNow">识别文案</button>
            <div v-if="quotaTextForm.preview" class="banner-note info" style="margin-top:12px;display:block">
              <div>识别结果：{{ quotaTextForm.preview.detected_summary }}</div>
            </div>
            <div class="form-grid" style="margin-top:12px">
              <div class="form-item"><label>代销渠道 *</label><input class="input" v-model="quotaTextForm.channel" placeholder="如 微众银行" /></div>
              <div class="form-item"><label>额度状态</label><select class="input" v-model="quotaTextForm.status"><option v-for="s in STATUS_OPTS" :key="s.value" :value="s.value">{{ s.label }}</option></select></div>
              <div class="form-item"><label>具体金额（元，没有就留空）</label><input class="input" v-model="quotaTextForm.quota_amount" placeholder="留空表示只记录状态，不编数字" /></div>
              <div class="form-item"><label>有效时长（分钟）</label><input class="input" v-model="quotaTextForm.ttl_minutes" type="number" /></div>
            </div>
            <div v-if="!quotaTextForm.card" class="form-item" style="margin-top:8px">
              <label>关联产品（选择自选/库内产品）</label>
              <select class="input" v-model="quotaTextForm.instRef">
                <option value="">请选择</option>
                <option v-for="s in selectableInstruments" :key="s.ref" :value="s.ref">{{ s.label }}</option>
              </select>
            </div>
            <div v-if="modal.error" class="small" style="color:#C8372D;margin-top:8px">{{ modal.error }}</div>
          </div>
          <div class="modal-foot card-foot" style="padding:12px 18px;display:flex;justify-content:flex-end;gap:8px">
            <button class="btn btn-ghost" @click="closeModal">取消</button>
            <button class="btn btn-primary" :disabled="modal.busy || (!quotaTextForm.card && !quotaTextForm.instRef)" @click="saveQuotaFromModal">保存额度快照</button>
          </div>
        </div>

        <!-- 4. 在途确认 -->
        <div v-else-if="modal.type === 'confirmTx'" class="modal-card">
          <div class="modal-head card-head"><div class="card-title">录入确认结果</div><button class="icon-btn" aria-label="关闭" @click="closeModal"><span v-html="ICONS.close"></span></button></div>
          <div class="modal-body card-body form-grid">
            <div class="form-item"><label>确认归属日</label><input type="date" class="input" v-model="confirmForm.confirm_date" /></div>
            <div class="form-item"><label>确认单位净值</label><input class="input" v-model="confirmForm.nav" inputmode="decimal" placeholder="银行确认单上的净值" /></div>
            <div class="form-item"><label>确认份额</label><input class="input" v-model="confirmForm.shares" inputmode="decimal" placeholder="与金额互算" /></div>
            <div class="form-item"><label>金额（申购填实付金额）</label><input class="input" v-model="confirmForm.amount" inputmode="decimal" /></div>
            <div class="form-item"><label>手续费</label><input class="input" v-model="confirmForm.fee" inputmode="decimal" /></div>
          </div>
          <div v-if="modal.error" style="padding:0 18px;color:#C8372D" class="small">{{ modal.error }}</div>
          <div class="modal-foot card-foot" style="padding:12px 18px;display:flex;justify-content:flex-end;gap:8px">
            <button class="btn btn-ghost" @click="closeModal">取消</button>
            <button class="btn btn-primary" :disabled="modal.busy" @click="submitConfirmTx">确认入账</button>
          </div>
        </div>

        <!-- 5. 新建提醒规则 -->
        <div v-else-if="modal.type === 'rule'" class="modal-card modal-wide">
          <div class="modal-head card-head">
            <div><div class="card-title">新建提醒规则</div><div class="card-sub">只设条件和频率，名称系统会自动帮你起好</div></div>
            <button class="icon-btn" @click="closeModal"><span v-html="ICONS.close"></span></button>
          </div>
          <div class="modal-body card-body">
            <div class="form-item" style="margin-bottom:12px">
              <label>监测哪些产品</label>
              <div class="seg">
                <button class="seg-btn" :class="{ active: ruleForm.scopeInst === 'specific' }" @click="ruleForm.scopeInst = 'specific'">指定一只产品</button>
                <button class="seg-btn" :class="{ active: ruleForm.scopeInst === 'all' }" @click="ruleForm.scopeInst = 'all'">全部库内产品</button>
              </div>
              <select v-if="ruleForm.scopeInst === 'specific'" class="input" style="margin-top:8px" v-model="ruleForm.instrument_id">
                <option :value="null" disabled>请选择产品</option>
                <option v-for="s in selectableInstruments" :key="s.ref" :value="s.ref">{{ s.label }}</option>
              </select>
            </div>
            <div class="form-grid">
              <div class="form-item"><label>观察指标</label><select class="input" v-model="ruleForm.metric" @change="onRuleMetricChange"><option v-for="(lbl, k) in METRIC_LABELS" :key="k" :value="k">{{ lbl }}</option></select></div>
              <div class="form-item"><label>触发条件</label><select class="input" v-model="ruleForm.operator"><option v-for="(lbl, k) in OP_LABELS" :key="k" :value="k">{{ lbl }}</option></select></div>
              <div v-if="!(isQuotaMetric && ruleForm.metric === 'quota_status_ok')" class="form-item"><label>阈值数值</label><input class="input" v-model="ruleForm.threshold" type="number" step="any" /></div>
              <div v-if="isQuotaMetric" class="form-item"><label>监测渠道 *</label><input class="input" v-model="ruleForm.channel" placeholder="如 微众银行（额度按渠道区分）" /></div>
              <div class="form-item"><label>防打扰去重频率</label><select class="input" v-model="ruleForm.cadence"><option value="fast">重要 · 60 分钟内最多一次</option><option value="normal">日常 · 6 小时内合并</option><option value="daily">低频 · 每天最多一次</option></select></div>
            </div>
            <div class="form-item" style="margin-top:12px"><label>自定义备注/名称（可留空自动命名）</label><input class="input" v-model="ruleForm.name" placeholder="留空时系统按条件自动命名" /></div>
            <p class="small muted" style="margin-bottom:0">提示：提醒只陈述指标满足条件的事实，不会给出买卖建议。外部推送开关请到上方「外部推送通道设置」开启并测试。</p>
            <div v-if="modal.error" class="small" style="color:#C8372D;margin-top:8px">{{ modal.error }}</div>
          </div>
          <div class="modal-foot card-foot" style="padding:12px 18px;display:flex;justify-content:flex-end;gap:8px">
            <button class="btn btn-ghost" @click="closeModal">取消</button>
            <button class="btn btn-primary" :disabled="modal.busy || (ruleForm.scopeInst === 'specific' && !ruleForm.instrument_id)" @click="submitRule">保存规则</button>
          </div>
        </div>

        <!-- 6. 手动补录净值 -->
        <div v-else-if="modal.type === 'manualNav'" class="modal-card">
          <div class="modal-head card-head"><div class="card-title">手动补录净值 / 万份收益</div><button class="icon-btn" aria-label="关闭" @click="closeModal"><span v-html="ICONS.close"></span></button></div>
          <div class="modal-body card-body form-grid">
            <div class="form-item" style="grid-column:1/-1"><label>选择产品</label><select class="input" v-model="manualNavForm.instRef"><option v-for="s in selectableInstruments" :key="s.ref" :value="s.ref">{{ s.label }}</option></select></div>
            <div class="form-item"><label>净值/收益归属日期</label><input type="date" class="input" v-model="manualNavForm.date" /></div>
            <div class="form-item">
              <label>{{ selectedManualNavInst && selectedManualNavInst.unit_kind === 'income' ? '每万份收益（元）' : '单位净值（元）' }}</label>
              <input class="input" v-model="manualNavForm.value" inputmode="decimal" :placeholder="selectedManualNavInst && selectedManualNavInst.unit_kind === 'income' ? '如 0.2056' : '如 1.0234'" />
            </div>
            <div v-if="selectedManualNavInst && selectedManualNavInst.unit_kind === 'income'" class="form-item"><label>7日年化（%，选填）</label><input class="input" v-model="manualNavForm.yield7d" /></div>
          </div>
          <div v-if="modal.error" style="padding:0 18px;color:#C8372D" class="small">{{ modal.error }}</div>
          <div class="modal-foot card-foot" style="padding:12px 18px;display:flex;justify-content:flex-end;gap:8px"><button class="btn btn-ghost" @click="closeModal">取消</button><button class="btn btn-primary" @click="submitManualNav">保存</button></div>
        </div>

        <!-- 7. 危险确认 -->
        <div v-else-if="modal.type === 'dangerConfirm'" class="modal-card">
          <div class="modal-head card-head"><div class="card-title">{{ dangerForm.title }}</div><button class="icon-btn" aria-label="关闭" @click="closeModal"><span v-html="ICONS.close"></span></button></div>
          <div class="modal-body card-body">
            <p class="small" style="line-height:1.7">{{ dangerForm.desc }}</p>
            <div v-if="modal.error" class="small" style="color:#C8372D">{{ modal.error }}</div>
          </div>
          <div class="modal-foot card-foot" style="padding:12px 18px;display:flex;justify-content:flex-end;gap:8px">
            <button class="btn btn-ghost" :disabled="modal.busy" @click="closeModal" autofocus>先不操作</button>
            <button class="btn btn-danger" :disabled="modal.busy" @click="runDanger">{{ modal.busy ? '处理中…' : dangerForm.confirmText }}</button>
          </div>
        </div>

        <!-- 账本口令备份/恢复 与 添加到手机桌面 -->
        <div v-else-if="modal.type === 'ledgerToken'" class="modal-card" style="max-width:620px;width:min(620px,96vw)">
          <div class="modal-head card-head">
            <div>
              <div class="card-title">账本备份、换机恢复与手机桌面</div>
              <div class="card-sub">账本口令不经过任何服务器，可直接发微信「文件传输助手」保存</div>
            </div>
            <button class="icon-btn" :disabled="tokenState.busy" aria-label="关闭" @click="closeModal"><span v-html="ICONS.close"></span></button>
          </div>
          <div class="modal-body card-body">
            <div class="seg" style="margin-bottom:14px;display:flex;flex-wrap:wrap">
              <button class="seg-btn" :class="{ active: tokenState.tab === 'export' }" @click="tokenState.tab = 'export'">1. 复制账本口令</button>
              <button class="seg-btn" :class="{ active: tokenState.tab === 'import' }" @click="tokenState.tab = 'import'">2. 粘贴口令恢复</button>
              <button class="seg-btn" :class="{ active: tokenState.tab === 'install' }" @click="tokenState.tab = 'install'">3. 添加到手机桌面</button>
              <button class="seg-btn" :class="{ active: tokenState.tab === 'sync' }" @click="openSyncTab">4. 多端自动同步</button>
            </div>

            <div v-if="tokenState.tab === 'export'">
              <p class="small muted" style="line-height:1.7">你的持仓和提醒规则只存在当前这台设备的浏览器里。生成口令后<strong>粘贴到微信「文件传输助手」或收藏</strong>：换手机、清理缓存或换浏览器后，在新设备粘贴回来即可恢复。</p>
              <div class="form-item" style="margin-bottom:10px">
                <label>设置备份密码（强烈建议填；填了才真加密）</label>
                <input class="input" type="password" v-model="tokenState.password" placeholder="不填则为普通编码（不含加密），填密码则 AES-GCM 加密" autocomplete="new-password" />
              </div>
              <div v-if="!tokenState.password" class="banner-note warn small" style="margin-bottom:10px">
                未填密码时口令只是压缩编码（Base64），懂技术的人能解开看到持仓金额，请只发给自己；填密码后生成 NPE1. 加密口令，忘记密码无法找回。
              </div>
              <div class="inline-actions" style="margin-bottom:12px">
                <button class="btn btn-primary" :disabled="tokenState.busy" @click="genLedgerTokenNow">{{ tokenState.busy ? '正在打包…' : '生成并自动复制口令' }}</button>
                <button v-if="tokenState.out" class="btn btn-secondary" @click="copyLedgerTokenText">再次复制</button>
                <button class="btn btn-ghost" @click="downloadBackupJson">下载 JSON 备份文件</button>
              </div>
              <textarea v-if="tokenState.out" class="input mono" readonly rows="5" v-model="tokenState.out" style="width:100%;font-size:11px;word-break:break-all" @focus="$event.target.select()"></textarea>
            </div>

            <div v-else-if="tokenState.tab === 'import'">
              <p class="small muted" style="line-height:1.6">把之前保存的 <span class="mono">NPE1.</span>、<span class="mono">NP1.</span> 或 <span class="mono">NP0.</span> 口令完整粘贴到下面，先解析预览确认无误，再点恢复。</p>
              <div class="form-item" style="margin-bottom:10px">
                <label>备份密码（仅加密口令 NPE1. 需要填）</label>
                <input class="input" type="password" v-model="tokenState.password" placeholder="如果是加密口令请填当时设置的密码" autocomplete="current-password" />
              </div>
              <textarea class="input mono" v-model="tokenState.input" rows="5" placeholder="在此粘贴 NP1. 或 NP0. 开头的账本口令" style="width:100%;font-size:12px;word-break:break-all"></textarea>
              <div v-if="tokenState.preview" class="banner-note info" style="margin-top:10px">
                <div>
                  <strong>解析成功，准备恢复到本设备：</strong>
                  <div class="small" style="margin-top:4px">导出时间：{{ tokenState.preview.summary.exportedAt }} · 流水 {{ tokenState.preview.summary.txCount }} 笔 · 自选 {{ tokenState.preview.summary.watchCount }} 项 · 提醒规则 {{ tokenState.preview.summary.ruleCount }} 条 · 解压后 {{ tokenState.preview.summary.sizeKb }} KB</div>
                  <div class="small" style="margin-top:4px">恢复会覆盖当前浏览器账本；覆盖前系统已自动留档，完成后 6 秒内可点“撤销恢复”。</div>
                </div>
              </div>
              <div class="inline-actions" style="margin-top:12px">
                <button class="btn btn-secondary" :disabled="tokenState.busy" @click="previewLedgerTokenNow">{{ tokenState.busy && !tokenState.preview ? '解析中…' : '1. 解析预览' }}</button>
                <button class="btn btn-primary" :disabled="!tokenState.preview || tokenState.busy" @click="applyLedgerTokenNow">2. 确认恢复到本设备</button>
              </div>
            </div>

            <div v-else-if="tokenState.tab === 'sync'">
              <div class="banner-note info" style="margin-bottom:12px">
                <div>开启后：三台设备填<strong>同一个同步地址 + 同一同步口令</strong>，每次新增/删除都会在你的浏览器里<strong>先用 AES-GCM 端到端加密</strong>再上传，云端只存密文，看不到你的产品、份额和金额；其他设备打开或切回前台时自动按条目合并（不会整份覆盖丢账）。同步口令由你自设，忘记无法找回。</div>
              </div>
              <div class="form-item" style="margin-bottom:10px">
                <label>同步服务地址（已预填可用的端到端加密中继，也可改为你自己的 Worker 地址）</label>
                <input class="input mono" v-model="syncState.endpoint" placeholder="https://navpulse-sync-web.pages.dev" :disabled="syncState.busy" />
              </div>
              <div class="form-item" style="margin-bottom:10px">
                <label>同步口令（所有设备必须一致，至少 6 位；建议字母+数字）</label>
                <input class="input" type="password" v-model="syncState.passphrase" placeholder="设置一个只有你和家人知道的同步口令" autocomplete="new-password" :disabled="syncState.busy" />
              </div>
              <div v-if="syncState.enabled" class="banner-note" style="margin-bottom:10px;background:rgba(29,138,99,.08)">
                <div>
                  <strong>多端自动同步已开启</strong>
                  <div class="small" style="margin-top:4px">最近同步：{{ syncState.lastSyncAt ? syncState.lastSyncAt.replace('T',' ').slice(0,19) : '尚未同步' }} · 云端版本 rev={{ syncState.rev || 0 }}</div>
                  <div v-if="syncState.lastError" class="small" style="color:#C8372D;margin-top:4px">最近错误：{{ syncState.lastError }}</div>
                </div>
              </div>
              <div class="inline-actions">
                <button v-if="!syncState.enabled" class="btn btn-primary" :disabled="syncState.busy" @click="enableSyncNow">{{ syncState.busy ? '正在连接并加密同步…' : '开启自动同步' }}</button>
                <template v-else>
                  <button class="btn btn-secondary" :disabled="syncState.busy" @click="manualSyncNow">{{ syncState.busy ? '同步中…' : '立即同步' }}</button>
                  <button class="btn btn-ghost" :disabled="syncState.busy" @click="disableSyncNow">关闭自动同步</button>
                </template>
              </div>
              <p class="small muted" style="margin-top:12px;line-height:1.7">如果还没有同步服务地址：项目仓库 <span class="mono">sync-worker/</span> 里已备好 Cloudflare Worker 代码与说明（登录一次 Cloudflare 免费部署，个人三端免费额度足够）；没配置前可继续用「1. 复制账本口令」手动搬运，或用上面的「导出/导入备份」。</p>
            </div>

            <div v-else>
              <div v-if="isWeChat" class="banner-note warn" style="margin-bottom:12px">
                <div>
                  <strong>你正在微信内置浏览器里打开：</strong>微信里不能直接“添加到桌面”时，请先点右上角 <strong>···</strong> → 选择<strong>「在浏览器打开」</strong>{{ isIOS ? '（iPhone 选 Safari）' : '' }}，再按下面步骤放桌面。
                </div>
              </div>
              <button class="btn btn-primary btn-sm" style="margin-bottom:12px" @click="installPwaNative">尝试一键安装到桌面（支持的浏览器直接弹窗）</button>
              <div class="form-grid">
                <div style="padding:12px;border-radius:10px;background:rgba(127,127,127,.04)">
                  <div style="font-weight:700;margin-bottom:6px">iPhone（iOS）</div>
                  <ol class="small muted" style="padding-left:18px;margin:0;line-height:1.8">
                    <li>用 <strong>Safari</strong> 打开本链接</li>
                    <li>点底部中间的 <strong>分享</strong> 图标（方框向上箭头）</li>
                    <li>向下找并点 <strong>「添加到主屏幕」</strong> → 右上角「添加」</li>
                  </ol>
                </div>
                <div style="padding:12px;border-radius:10px;background:rgba(127,127,127,.04)">
                  <div style="font-weight:700;margin-bottom:6px">安卓手机（Android）</div>
                  <ol class="small muted" style="padding-left:18px;margin:0;line-height:1.8">
                    <li>用系统自带浏览器或 <strong>Chrome</strong> 打开本链接</li>
                    <li>点右上角 <strong>⋮（三个点）</strong> 菜单</li>
                    <li>点 <strong>「添加到主屏幕」/「安装应用」</strong> 并确认</li>
                  </ol>
                </div>
              </div>
              <div class="small" style="margin-top:10px;padding:10px 12px;border-radius:10px;background:rgba(44,75,117,.06);line-height:1.7">
                <div>加到桌面后点开就是独立全屏界面（无地址栏），网站部署在云端，<strong>别人的电脑关机也能正常打开</strong>；有网时每次自动拉最新净值，没网时也能打开本地账本。</div>
                <div style="margin-top:4px;color:#8A5A12"><strong>iPhone 小提醒：</strong>从主屏幕图标打开后属于独立的 App 存储空间，如果你在 Safari 浏览器里已经记过账，切到桌面图标打开后可到「备份 / 装到手机 → 粘贴口令恢复」把账本无缝搬过来（反向也一样）。</div>
              </div>
            </div>

            <div v-if="tokenState.error" class="field-error" style="color:#C8372D;margin-top:10px">{{ tokenState.error }}</div>
          </div>
        </div>

        <!-- 换品对比矩阵弹窗 -->
        <div v-else-if="modal.type === 'compare'" class="modal-card compare-modal-card" style="max-width:1080px;width:min(1080px,96vw)">
          <div class="modal-head card-head">
            <div>
              <div class="card-title">并排对比（{{ compareModal.items.length }} 只）</div>
              <div class="card-sub">只看客观披露指标，不做收益冠军推荐；份额代码和费率差异请以银行 App 为准</div>
            </div>
            <button class="icon-btn" aria-label="关闭对比" @click="closeModal"><span v-html="ICONS.close"></span></button>
          </div>
          <div class="modal-body card-body">
            <div v-if="compareModal.loading" class="small muted" style="padding:20px 0">正在汇总各产品最新指标与序列…</div>
            <div v-else class="table-wrap compare-table-wrap">
              <table class="data-table compare-matrix">
                <thead>
                  <tr>
                    <th style="min-width:140px">对比项</th>
                    <th v-for="it in compareModal.items" :key="it.provider_key" style="min-width:200px">
                      <div style="font-weight:700;font-size:13px;color:var(--text, inherit);white-space:normal;line-height:1.4">{{ it.name }}</div>
                      <div class="small muted mono" style="font-weight:400">{{ it.share_code || '' }}</div>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td class="muted">管理机构 / 口径</td>
                    <td v-for="it in compareModal.items" :key="'m' + it.provider_key">
                      <div class="small">{{ it.manager_org || it.channel_org || '--' }}</div>
                      <span class="badge" :class="it.unit_kind === 'income' ? 'badge-blue' : 'badge-neutral'" style="margin-top:4px">{{ it.unit_kind === 'income' ? '万份收益口径' : '单位净值口径' }}</span>
                    </td>
                  </tr>
                  <tr>
                    <td class="muted">最新万份收益</td>
                    <td v-for="it in compareModal.items" :key="'w' + it.provider_key" class="num" style="font-weight:700;font-size:16px">
                      <span v-if="it.unit_kind === 'income' && it.metrics.wanshou !== null && it.metrics.wanshou !== undefined">{{ fmtNum(it.metrics.wanshou, 4) }}</span>
                      <span v-else class="muted" style="font-weight:400">—</span>
                    </td>
                  </tr>
                  <tr>
                    <td class="muted">七日年化 / 近7日参考</td>
                    <td v-for="it in compareModal.items" :key="'y' + it.provider_key" class="num" style="font-weight:700" :class="trendClass(it.metrics.yield7d_pct !== null && it.metrics.yield7d_pct !== undefined ? it.metrics.yield7d_pct : it.metrics.ann_7d_simple_pct)">
                      {{ pctTxt(it.metrics.yield7d_pct !== null && it.metrics.yield7d_pct !== undefined ? it.metrics.yield7d_pct : it.metrics.ann_7d_simple_pct) }}
                      <div v-if="it.metrics.calc_yield7d_compound_pct !== undefined && it.metrics.calc_yield7d_compound_pct !== null" class="small muted" style="font-weight:400">近7日复利测算 {{ fmtNum(it.metrics.calc_yield7d_compound_pct, 4) }}%</div>
                    </td>
                  </tr>
                  <tr>
                    <td class="muted">单位净值</td>
                    <td v-for="it in compareModal.items" :key="'u' + it.provider_key" class="num">{{ it.unit_kind !== 'income' && it.metrics.unit_nav ? fmtNum(it.metrics.unit_nav, 4) : '—' }}</td>
                  </tr>
                  <tr>
                    <td class="muted">近 7 日平均万份收益</td>
                    <td v-for="it in compareModal.items" :key="'a7' + it.provider_key" class="num">{{ it.metrics.avg7_wanshou !== undefined && it.metrics.avg7_wanshou !== null ? fmtNum(it.metrics.avg7_wanshou, 4) : '—' }}</td>
                  </tr>
                  <tr>
                    <td class="muted">月内挂 0 / 60日回撤</td>
                    <td v-for="it in compareModal.items" :key="'z' + it.provider_key" class="small">
                      <template v-if="it.unit_kind === 'income'">
                        <span>本月挂0 {{ it.metrics.zero_days_month !== undefined ? it.metrics.zero_days_month + ' 天' : '--' }}</span>
                        <div v-if="it.income_disclosed === false" class="small" style="color:#C8821A">（官网未披露，未按挂0计）</div>
                      </template>
                      <template v-else>{{ pctTxt(it.metrics.drawdown_60d_pct) }} <span class="muted">(近60日)</span></template>
                    </td>
                  </tr>
                  <tr>
                    <td class="muted">近 7 日 / 近 30 日净值变动</td>
                    <td v-for="it in compareModal.items" :key="'c' + it.provider_key" class="small num">
                      {{ it.metrics.chg_7d_pct !== undefined && it.metrics.chg_7d_pct !== null ? fmtPct(it.metrics.chg_7d_pct) : '--' }} /
                      {{ it.metrics.ann_30d_simple_pct !== undefined && it.metrics.ann_30d_simple_pct !== null ? fmtNum(it.metrics.ann_30d_simple_pct, 2) + '%' : '--' }}
                      <div class="small muted" style="font-size:11px">左：7日涨跌% · 右：30日年化参考</div>
                    </td>
                  </tr>
                  <tr>
                    <td class="muted">近 1 月 / 近 1 年披露参考</td>
                    <td v-for="it in compareModal.items" :key="'ex' + it.provider_key" class="small">
                      {{ (it.extra_metrics && it.extra_metrics.zprf1mn) || '—' }} / {{ (it.extra_metrics && it.extra_metrics.zprf1ye) || '—' }}
                    </td>
                  </tr>
                  <tr>
                    <td class="muted">风险等级 / 期限</td>
                    <td v-for="it in compareModal.items" :key="'r' + it.provider_key" class="small">{{ it.risk_level || '以说明书为准' }}<span v-if="it.term_text"> · {{ it.term_text }}</span></td>
                  </tr>
                  <tr>
                    <td class="muted">净值归属日</td>
                    <td v-for="it in compareModal.items" :key="'d' + it.provider_key" class="small">
                      <span class="badge" :class="it.metrics.stale_days !== null && it.metrics.stale_days !== undefined && it.metrics.stale_days > 4 ? 'badge-warn' : 'badge-ok'">{{ it.metrics.as_of || '--' }}</span>
                      <div v-if="it.catalog_only" class="small muted" style="margin-top:4px">当前为目录时点值；实时模式可点“拉曲线对比”补齐走势序列</div>
                      <div v-else-if="it.fallback_from_previous" class="small" style="color:#C8821A;margin-top:4px">沿用上次公开快照</div>
                    </td>
                  </tr>
                  <tr>
                    <td class="muted">操作</td>
                    <td v-for="it in compareModal.items" :key="'op' + it.provider_key">
                      <div class="inline-actions">
                        <button class="btn btn-sm btn-primary" @click="buyItem(it)">记一笔买入</button>
                        <a v-if="it.detail_url" :href="it.detail_url" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-ghost" style="text-decoration:none">官网核实</a>
                        <button class="btn btn-sm btn-ghost" @click="removeCompareKey(it.provider_key); openCompareModal()">移出</button>
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <div class="modal-foot card-foot" style="padding:12px 18px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
            <span class="small muted">提示：同名产品 A/B/C 份额费率不同；封闭或最低持有期产品请确认用钱期限匹配。</span>
            <button class="btn btn-sm btn-secondary" @click="closeModal">看完返回</button>
          </div>
        </div>
      </div>
    </transition>

    <!-- ==================== 右侧抽屉（详情与消息中心） ==================== -->
    <transition name="fade">
      <div v-if="drawer.type" class="drawer-backdrop" @click="closeDrawer"></div>
    </transition>
    <transition name="drawer">
      <div v-if="drawer.type" class="drawer-panel">
        <template v-if="drawer.type === 'detail'">
          <div class="drawer-head card-head" style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:18px 20px;border-bottom:1px solid rgba(127,127,127,.12);position:sticky;top:0;z-index:2;backdrop-filter:blur(12px)">
            <div><div class="card-title">{{ detailState.title }}</div><div class="card-sub">净值走势 · 口径核对 · 盘中估算穿透</div></div>
            <button class="icon-btn" @click="closeDrawer"><span v-html="ICONS.close"></span></button>
          </div>
          <div class="drawer-body" style="padding:18px 20px;position:relative">
            <div v-if="drawer.busy" class="loading-line"></div>
            <div v-if="detailState.data && detailState.data.instrument">
              <div class="inline-actions" style="margin-bottom:12px;justify-content:space-between">
                <div class="tag-row">
                  <span v-if="detailState.data.instrument.share_code" class="badge badge-blue">份额/代码 {{ detailState.data.instrument.share_code }}</span>
                  <span v-if="detailState.data.instrument.reg_code" class="badge badge-neutral" title="产品登记编码（Z/C码）">登记编码 {{ detailState.data.instrument.reg_code }}</span>
                  <span class="badge" :class="detailState.data.metrics.stale_days !== null && detailState.data.metrics.stale_days > 4 ? 'badge-warn' : 'badge-ok'">数据归属日 {{ detailState.data.metrics.as_of || '--' }}</span>
                </div>
                <div class="inline-actions">
                  <button class="btn btn-sm btn-primary" @click="closeDrawer(); openTxModalFor(detailState.data.instrument)">记一笔</button>
                </div>
              </div>

              <div v-if="detailChartOption" class="card" style="padding:10px;margin-bottom:14px">
                <VChart :option="detailChartOption" :height="250"></VChart>
              </div>
              <div v-else class="muted small" style="padding:24px;text-align:center">尚未同步历史净值序列。{{ mode === 'live' ? '可点击右侧按钮拉取一次：' : '' }}<button v-if="mode === 'live' && detailState.data.instrument.share_code && !detailState.data.instrument.fund_code" class="btn btn-sm btn-secondary" @click="pullDetailNow(detailState.data.instrument)">立即同步净值</button></div>

              <div class="card" style="padding:14px;margin-bottom:14px">
                <div class="card-title" style="font-size:14px">指标口径与交叉核对</div>
                <div class="kv-grid">
                  <div v-if="detailState.data.metrics.unit_nav" class="kv-item"><dt>最新单位净值</dt><dd>{{ detailState.data.metrics.unit_nav }}</dd></div>
                  <div v-if="detailState.data.metrics.wanshou !== undefined && detailState.data.metrics.wanshou !== null" class="kv-item"><dt>最新万份收益</dt><dd>{{ detailState.data.metrics.wanshou }} 元/万份</dd></div>
                  <div v-if="detailState.data.metrics.yield7d_pct !== null && detailState.data.metrics.yield7d_pct !== undefined" class="kv-item"><dt>管理人披露7日年化</dt><dd>{{ detailState.data.metrics.yield7d_pct }}%</dd></div>
                  <div v-if="detailState.data.metrics.calc_yield7d_compound_pct !== undefined" class="kv-item"><dt>近7日万收复利自算</dt><dd>{{ detailState.data.metrics.calc_yield7d_compound_pct }}%</dd></div>
                  <div v-if="detailState.data.metrics.avg7_wanshou !== undefined" class="kv-item"><dt>近7日均值 / 前14日均值</dt><dd>{{ detailState.data.metrics.avg7_wanshou }} / {{ detailState.data.metrics.avg14_wanshou }}</dd></div>
                  <div v-if="detailState.data.metrics.ann_7d_simple_pct !== undefined && detailState.data.metrics.ann_7d_simple_pct !== null" class="kv-item"><dt>近7日简单年化测算</dt><dd>{{ pctTxt(detailState.data.metrics.ann_7d_simple_pct) }}</dd></div>
                  <div v-if="detailState.data.metrics.zero_days_month !== undefined" class="kv-item"><dt>本月挂0 / 负收益</dt><dd>{{ detailState.data.metrics.zero_days_month }} 天 / {{ detailState.data.metrics.negative_days_month }} 天</dd></div>
                  <div v-if="detailState.data.metrics.drawdown_60d_pct !== undefined" class="kv-item"><dt>近60点最大回撤</dt><dd :class="trendClass(detailState.data.metrics.drawdown_60d_pct)">{{ pctTxt(detailState.data.metrics.drawdown_60d_pct) }}</dd></div>
                </div>
                <p v-if="detailState.data.metrics.yield7d_official_minus_calc_bp !== undefined" class="small muted" style="margin:4px 0 0">交叉核对：官方 7 日年化与自算复利差 {{ detailState.data.metrics.yield7d_official_minus_calc_bp }} bp。小差异多来自四舍五入或起止日口径，大差异需留意披露窗口。</p>
              </div>

              <!-- 盘中估算卡 -->
              <div v-if="detailState.data.metrics.recent_estimates && detailState.data.metrics.recent_estimates.length" class="card" style="padding:14px;margin-bottom:14px">
                <div class="card-title" style="font-size:14px;margin-bottom:8px">盘中估值快照（非官方确认净值）</div>
                <div v-for="(e, i) in detailState.data.metrics.recent_estimates.slice(0, 4)" :key="i" class="small inline-actions" style="justify-content:space-between;padding:4px 0">
                  <span>{{ e.source === 'own_top10_est' ? '自算重仓穿透' : '天天基金批量估算' }} · {{ String(e.time).slice(5, 16) }}</span>
                  <span class="num" :class="trendClass(e.change_pct)">{{ fmtNum(e.price, 4) }}（{{ pctTxt(e.change_pct) }}）</span>
                </div>
              </div>

              <!-- 重仓穿透 -->
              <div v-if="detailState.data.instrument.fund_code" class="card" style="padding:14px">
                <div class="card-head" style="display:flex;justify-content:space-between;align-items:center;padding:0 0 8px">
                  <div class="card-title" style="font-size:14px">季报前十大重仓股穿透估算</div>
                  <button v-if="mode === 'live'" class="btn btn-sm btn-ghost" :disabled="detailState.top10Loading" @click="loadTop10For(refOf(detailState.data.instrument))">{{ detailState.top10Loading ? '计算中…' : '刷新实时贡献' }}</button>
                </div>
                <template v-if="detailState.top10 && !detailState.top10.error">
                  <div class="small muted">{{ detailState.top10.quarter_label }} · 非实时仓位</div>
                  <div style="margin:8px 0" class="small">重仓权重合计覆盖率：<strong>{{ detailState.top10.priced_coverage_pct }}%</strong></div>
                  <div class="meter-track" style="margin-bottom:10px"><div class="meter-fill" :style="{ width: Math.min(100, detailState.top10.priced_coverage_pct || 0) + '%' }"></div></div>
                  <div class="small inline-actions" style="justify-content:space-between;padding:6px 0;border-bottom:1px solid rgba(127,127,127,.12)">
                    <strong>保守估算当日涨跌贡献</strong>
                    <strong class="num" :class="trendClass(detailState.top10.conservative_change_pct)">{{ pctTxt(detailState.top10.conservative_change_pct) }}</strong>
                  </div>
                  <table class="data-table" style="margin-top:8px"><thead><tr><th>股票</th><th class="num-cell">占净值</th><th class="num-cell">今日涨跌</th><th class="num-cell">贡献</th></tr></thead>
                    <tbody><tr v-for="h in detailState.top10.holdings" :key="h.code"><td>{{ h.name }} <span class="small muted">{{ h.code }}</span></td><td class="num-cell num">{{ h.weight_pct }}%</td><td class="num-cell num" :class="trendClass(h.change_pct)">{{ pctTxt(h.change_pct) }}</td><td class="num-cell num">{{ h.contrib_pp !== null && h.contrib_pp !== undefined ? h.contrib_pp : '—' }}</td></tr></tbody>
                  </table>
                  <p class="small muted" style="margin-bottom:0;margin-top:8px">覆盖率闸门：股票贡献按权重×涨跌幅精确相加，未覆盖部分保守按 0 处理；季报调仓期间估算偏差会变大。</p>
                </template>
                <p v-else class="small muted">{{ detailState.top10Loading ? '正在读取重仓与行情…' : (detailState.top10 && detailState.top10.error ? detailState.top10.error : '尚未计算重仓估算。') }}</p>
              </div>
            </div>
          </div>
        </template>

        <!-- 消息中心抽屉 -->
        <template v-else-if="drawer.type === 'alerts'">
          <div class="drawer-head card-head" style="display:flex;justify-content:space-between;align-items:center;padding:18px 20px;border-bottom:1px solid rgba(127,127,127,.12)">
            <div><div class="card-title">消息中心</div><div class="card-sub">规则提醒、数据滞后归因与自动确认记录</div></div>
            <div class="inline-actions">
              <button class="btn btn-sm btn-ghost" @click="ackAll">全部已读</button>
              <button class="icon-btn" @click="closeDrawer"><span v-html="ICONS.close"></span></button>
            </div>
          </div>
          <div class="drawer-body" style="padding:14px 20px">
            <div v-if="alerts.length">
              <div v-for="a in alerts" :key="a.id" class="feed-item" :class="'tone-' + (a.severity === 'warning' ? 'amber' : 'neutral')" :style="{ padding: '12px 10px', borderBottom: '1px solid rgba(127,127,127,.09)', opacity: a.ack ? 0.6 : 1 }">
                <div class="inline-actions" style="justify-content:space-between">
                  <strong class="small">{{ a.title }}</strong>
                  <span class="small muted">{{ a.triggered_at.slice(5, 16) }}</span>
                </div>
                <p class="small" style="margin:6px 0;line-height:1.6">{{ a.message }}</p>
                <div class="inline-actions" style="justify-content:space-between">
                  <span class="small muted" style="font-size:11px">{{ a.delivery_note || (a.delivered ? '已推送' : '站内消息') }}</span>
                  <button v-if="!a.ack" class="link-btn" @click="ackOne(a)">标为已读</button>
                </div>
              </div>
            </div>
            <div v-else class="muted small" style="padding:40px 10px;text-align:center">暂时没有消息。当规则触发、净值自动确认或披露长时间未更新时，这里会收到通知。</div>
          </div>
        </template>
      </div>
    </transition>

    <!-- Toast 消息栈（可悬停暂停、可撤销） -->
    <div class="toast-stack">
      <transition-group name="toast">
        <div v-for="t in toasts" :key="t.id" class="toast-item" :class="t.type" @mouseenter="t.pause()" @mouseleave="t.resume()">
          <div style="flex:1;min-width:0;display:flex;align-items:center;justify-content:space-between;gap:10px">
            <span class="small" style="line-height:1.5">{{ t.text }}</span>
            <div class="inline-actions">
              <button v-if="t.actionLabel" class="btn btn-sm btn-secondary toast-action" @click="runToastAction(t)">{{ t.actionLabel }}</button>
              <button class="icon-btn" style="width:26px;height:26px" @click="dismissToast(t.id)"><span v-html="ICONS.close"></span></button>
            </div>
          </div>
          <div class="toast-bar" :style="{ position: 'absolute', left: 0, bottom: 0, height: '3px', width: '100%', background: t.type === 'error' ? '#C8372D' : (t.type === 'ok' ? '#1D8A63' : '#2C4B75'), animationDuration: t.life + 'ms' }"></div>
        </div>
      </transition-group>
    </div>
  </div>
</div>
`,
  };

  var app = createApp(App);
  app.config.warnHandler = function (msg) {
    window.__VUE_WARNS__ = window.__VUE_WARNS__ || [];
    window.__VUE_WARNS__.push(msg);
  };
  app.mount("#app");
})();
