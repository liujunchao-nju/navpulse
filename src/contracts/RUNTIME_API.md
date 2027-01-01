# NavPulse v2 视图层冻结合同（Vue 单文件组件开发唯一依据）

主运行时已完成并位于 `src/runtime/`（主控独占维护，界面开发者**严禁修改 `src/runtime/`、`src/data/`、`public/`、`src/core/`、`src/storage/`、`src/sync/`**）。视图只通过 `useApp()` 获取状态与方法，保证业务逻辑与 UI 彻底分离。

## 1. 调用方式
```vue
<script setup>
import { onMounted } from 'vue';
import { useApp } from '@/runtime/useApp.js'; // 相对路径 ../runtime/useApp.js 亦可，别名 @ 已在 vite.config.mjs 配置为 src/

const app = useApp();
onMounted(() => {
  if (!app.state.ready && !app.state.bootError) app.rt.init().catch(() => {});
});
</script>
```
- 模板中统一通过 **`app.state.xxx`** 读取响应式状态，通过 **`app.methodName(...)`** 调用动作（`useApp()` 返回的对象上所有方法均已绑定好 `this`，直接解构到 `<script setup>` 变量里用也没问题）。
- 根组件在挂载时调用一次 `app.rt.init()`（幂等只跑一次逻辑由 `AppRoot.vue` 用局部 `inited` 标记防重入）；`app.state.ready === false` 且 `bootError === ''` 时显示精致骨架启动屏；`bootError` 非空时显示错误说明与「重试」按钮（重试可 `location.reload()`）。
- 所有金额显示：当 `app.state.hideAmounts === true` 时显示 `••••`（防窥开关全局生效）。**严禁使用原生 `alert()`、`confirm()`、`prompt()`**，一切确认用 `app.dangerConfirm(...)` 弹窗或危险按钮二次点按，一切反馈用 `app.toast(...)` 轻提示。

## 2. `app.state` 字段结构（响应式）
| 字段 | 结构/含义 |
|---|---|
| `ready`, `bootError`, `online` | 启动完成标记、启动错误文本、网络在线布尔值 |
| `route` | `'today' | 'ledger' | 'picker' | 'mine'`（4 个主入口） |
| `theme` | `'light' | 'dark'`；`hideAmounts` 防窥布尔值 |
| `appVersion` | 当前前端代码构建 ID（字符串）；`updateAvailable` 布尔值表示有新代码版可升级（**数据分片更新不会触发它**，只会静默刷新界面上的行情） |
| `marketStatus` | `{ generated_at, curve_instruments_count, cross_section_instruments_count, sources_health: [{provider,status,as_of,message}], using_fallback }` |
| `lastRefreshAt` | 本地最近刷新时间字符串 |
| `overview` | 核心计算结果：`totals: { confirmed_market_value, in_transit, total_assets, cost_total, float_pnl, realized_pnl, period_gain, total_pnl, reconcile_diff, cost_fallback_count, cost_fallback_value, holding_count? }`、`series: [{date, mv, gain, cum_gain?}]`、`yesterday_summary`（见下）、`by_asset_type`、`by_channel` |
| `overviewLoading` | 布尔值（仅非静默刷新时为 true） |
| `positions` | 当前持仓数组（每项含：`key, ref, instrument_id, name, account_name, channel_org, asset_type, asset_label, unit_kind, shares, market_value, cost_total, float_pnl, float_pnl_pct, avg_cost, current_price, price_date, latest_gain, latest_gain_date, period_gain, total_pnl, reconcile_diff, data_tier, has_real_price, price_is_cost_fallback, open_status, metrics`） |
| `closedPositions` | 已清仓/无持仓剩余分组数组 |
| `pendingTxs` | `status === 'pending'` 在途流水数组（含 `id, side, instrument_name, amount, shares, nav, order_date, expected_confirm_date, channel_org, account_name`） |
| `transactions` | 最近流水（含 `id, side, status, instrument_name, account_name, order_date, confirm_date, amount, shares, nav, fee, net_amount, note, is_transfer`） |
| `accounts` | 账户数组 `[{ id, name, channel_org, account_type }]` |
| `watchlist` | provider_key 字符串数组；`watchlistItems` 自选观察池项数组（每项含 `ref, provider_key, name, code_label, share_code, asset_label, asset_type, unit_kind, manager_short, channel_org, risk_level, open_status, data_tier, metrics`） |
| `metricsMap` | `{ [provider_key]: metrics }`，metrics 含 `as_of, stale_days, unit_nav, wanshou, yield7d_pct, calc_yield7d_compound_pct, avg7_wanshou, nav_change_pct, drawdown_60d_pct` |
| `quotas` | 本地额度打卡快照（含 `id, instrument_name, channel, status, quota_amount, stale, remaining_minutes, raw_text`） |
| `publicQuotas` | 公开快照里的示例/公开额度条目（可展示为只读参考，不混淆为用户持仓） |
| `repoRates` | 逆回购/公开参考利率（字段以对象为主，防御性读取） |
| `dataHealthNotices` | `[{ type, text }]` 顶部诚实提示横幅（如 X 项持仓暂按成本估值） |
| `search` | `{ query, results: [候选], searching, hint, open }` 顶栏全局搜索结果 |
| `picker` | `{ tab: 'ccb'|'icbc'|'cmb'|'fund'|'boc'|'etf'|'watch', keyword, manager, risk, onlyIncome, onlyOpen, page, pageSize, items, total, loading, dist }`。`picker.items` 有两种形状：自选 tab 是 `watchlistItems` 项；其他 tab 是截面候选对象 `{ provider_key, ref, title, code_label, share_code, subtitle, unit_kind, asset_type, manager_org, risk_level, open_status, latest_nav, wanshou, yield7d_pct, nav_date, data_tier, action_label, isWatched }`（**注意截面候选直接读 `wanshou / yield7d_pct / latest_nav / nav_date`，不要读 `c.metrics.xxx`**）。`picker.dist` 为 `{ enough, count, p25, median, p75, metric_label, sample_note }` |
| `compare` | `{ keys: [provider_key], items: [对比产品对象], matrix: [{ label, cells: [字符串数组] }], open }`。`matrix` 已预排版好每一行标签和各产品字符串值，直接渲染表格即可 |
| `detail` | `{ open, key, loading, instrument, metrics, series, tab, data_tier }`，`instrument` 含 `price_map/income_map/series/reg_code/manager_org/open_status/data_tier/cross_info` |
| `modal` | `{ type, payload, busy, error }`。`type` 可能取值（所有弹窗都必须由你的 `ModalHost` 支持）：`'tx'` 记一笔、`'addProduct'` 添加产品、`'confirmTx'` 在途确认、`'manualNav'` 补录净值、`'rule'` 提醒规则、`'token'` 备份口令/装到手机（`payload` 可空）、`'pasteImport'` 智能粘贴导入、`'danger'` 危险确认、`'compare'` 并排对比、`'csvImport'` CSV 导入 |
| `txDraft` | 记一笔草稿 `{ side: 'BUY'|'SELL'|'DIVIDEND', instrument_id, instrument_title, instrument_unit_kind, asset_type, channel_org, order_date, amount, shares, nav, fee, note, confirmedMode: 'pending'|'confirmed', instResults, instQuery, instSearching, previewText }` |
| `confirmDraft` | 在途确认草稿 `{ tx_id, confirm_date, nav, shares, amount, fee, _title, _side }` |
| `manualNavDraft` | `{ provider_key, date, unit_nav, wanshou, yield7d_pct, _unitKind, _name }` |
| `ruleDraft` | `{ id, name, metric, operator, threshold, instrument_key, channel, cooldown_minutes, enabled }` |
| `pasteText`, `pasteItems`, `pasteBusy` | 智能粘贴输入框文本、解析匹配后的预览数组（每项含 `raw, name_hint, amount, shares, nav, candidates, matched, statusText, selected, sharesInput, amountInput, navInput`） |
| `rules`, `alerts`, `unreadAlerts` | 提醒规则数组、提醒消息数组（`title, message, triggered_at, ack, severity`）与未读数 |
| `tokenBox` | `{ tab: 'export'|'import'|'install'|'sync'|'push', password, out, input, preview: {exportedAt,txCount,watchCount,ruleCount,sizeKb,encrypted}|null, busy, message }` |
| `sync` | `{ enabled, vaultId, deviceId, endpoint, deviceLabel, lastSyncAt, statusText, busy, error, conflicts: [...], conflictsCount, legacyDetected }` |
| `push` | `{ supported, permission, subscribed, busy, message, standalone }` |
| `toasts` | Toast 数组（每项含 `id, type: 'ok'|'info'|'error'|'warn', text, actionLabel, pause(), resume()`） |

## 3. `app.<方法>` 完整动作清单（均返回 Promise 或直接同步生效，调用即可）
- 导航与全局：`go('today'|'ledger'|'picker'|'mine')`、`toggleTheme()`、`toggleHideAmounts()`、`applyUpdateNow()`、`loadAll({silent:false})`、`refreshMarket({silent:false})`
- Toast：`toast(type, text, opts?)`、`dismissToast(id)`、`runToastAction(id)`
- 搜索与添加：`searchProducts(query, { target: 'search' })`（顶栏）、`quickAddFromText(q)`（回车快速添加）、`addCandidate(cand, { openTxAfter })`、`subscribeCandidateCurve(cand)`、`addWatch(pk)`、`removeWatch(pk)`、`toggleWatch(pk)`
- 选品：`loadPicker({silent?})`、`setPickerFilter({ tab?, keyword?, risk?, onlyIncome?, onlyOpen?, manager?, page? })`（内部自动重置 page 为 1 除非传了 page）、`pickerPage(delta)`（+1/-1 翻页）
- 对比：`toggleCompare(keyOrInst)`、`clearCompare()`、`openCompareView()`（直接把 `compare.open=true` 或打开 `modal.type='compare'` 两者皆可：为统一弹窗焦点建议调用 `openCompareView()` 后 `app.openModal('compare')` 或直接把 `compare.open` 渲染成独立浮层——建议 `openCompareView()` 就是 `compare.open=true` 由独立 `<CompareOverlay>` 显示，由你决定统一用 modal.type='compare' 也可）、`closeCompareView()`
- 详情：`openDetail(keyOrPos)`、`closeDetail()`、`subscribeDetailCurve()`、`openManualNavModal(keyOrInst)`
- 记一笔与流水：`openTxModal(opts)`（opts 可传 `{ provider_key, title|name, unit_kind, asset_type, channel_org, side }` 或空对象打开空白表单）、`openTxModalForPosition(position)`、`chooseTxCandidate(cand)`、`searchTxInstrument(q)`、`setTxDraft(patch)`（自动在金额/份额/净值间互算，直接 v-model 绑定输入框 `@input` 时调用 `setTxDraft({amount: $event.target.value})` 或在 `watch` 里互算；最简单做法：`v-model="app.state.txDraft.amount"` 配 `@input="app.setTxDraft({})"`？为避免 v-model 与 setTxDraft 互相覆盖，建议输入框用 `:value="app.state.txDraft.amount" @input="app.setTxDraft({ amount: $event.target.value })"`，金额和份额互算才会生效！）、`submitTx()`（成功自动关闭弹窗并弹 Toast，失败保留草稿并在 `modal.error` 行内显示）、`openConfirmModal(tx)`、`setConfirmDraft(patch)`、`submitConfirm()`、`cancelPendingTx(txId)`、`deleteTx(txId)`
- 补录净值：`submitManualNav()`（输入绑定用 `app.state.manualNavDraft.xxx`）
- 额度打卡：`addQuotaCheckin({ provider_key, channel, status: 'available'|'limited'|'sold_out', quota_amount, note })`
- 规则与提醒：`openRuleModal(ruleOrNull, preset)`、`submitRule()`、`toggleRule(id, enabled)`、`deleteRule(id)`、`markAllAlertsRead()`、`evaluateRulesNow()`
- 手工建档与导入：`submitManualProduct()`（读 `modal.payload.manualName/manualCode/manualProvider/manualUnitKind/manualChannel`）、`parsePasteNow()`、`importPasteItems()`、`importCsvText(csvText, channelOrg)`
- 备份口令与文件：`openTokenModal(tab)`（tab `'export'|'import'|'install'|'sync'|'push'`，同时把 `modal.type` 设为 `'token'`）、`exportTokenNow()`、`previewTokenNow()`、`applyTokenNow()`、`copyText(text)`（返回 Promise<boolean>）、`downloadBackupJson()`、`importBackupObject(obj)`
- 多端同步 v2：`enableNewSync(passphrase, deviceLabel)`、`joinSyncWithPairText(text)`、`createPairBundleForAnotherDevice()`（返回 `{text, url, note}` 或 null，界面把 `text`/`url` 显示到本地 ref 供复制）、`disableSyncHere()`（建议套 `dangerConfirm` 二次确认文案“本机数据保留”）、`syncNow({silent:false})`、`resolveSyncConflict(index, 'local'|'remote')`
- Web Push：`subscribePushNotifications()`、`unsubscribePushNotifications()`、`sendTestPush()`
- 危险确认与日历：`dangerConfirm(title, desc, confirmText, asyncFn)`（打开 `modal.type='danger'`）、`runDanger()`、`getCalendarMonth('2026-12')` -> Promise<{[date]: gain}>

## 4. `yesterday_summary` 字段（昨日收益卡口径）
`{ expected_date, target_date, yesterday_settled_gain, latest_gain_total, updated_count, stale_count, total_count, is_yesterday_complete: Boolean, items: [ { name, val_date, latest_gain, target_gain, is_updated_to_yesterday, has_target_data, unit_kind, market_value, ... } ] }`
- 当 `is_yesterday_complete` 为 true 或 `updated_count > 0` 时展示 `yesterday_settled_gain`（标明“已披露 X/N 只”）；当 `updated_count === 0` 且 `total_count > 0` 时大字显示 **「等待披露」** 而不是 `¥0.00`（真实持有 0 元持仓也属正常披露 0.00，可用 `is_yesterday_complete` 判断）；右侧另列「最近一期收益合计 `latest_gain_total`」明确标注不全是昨日。

## 5. 视觉与交互铁律（苹果级细腻动效，克制跟手）
- 视觉令牌沿用现有体系：先 Read `frontend/css/style.css` 顶部 `:root` 变量与深色选择器（`[data-theme="dark"]` 或类似选择器，读源码确认选择器名保持一致，我们运行时设置的是 `document.documentElement.setAttribute('data-theme', ...)`），以及 `frontend/css/motion.css` 的曲线与时长令牌（`--ease-out`、`--dur-fast` 等）。你的 `src/styles/main.css` 把需要的令牌与基础组件样式收拢成干净一套（**不要复制旧的 `.search-pill{display:none!important}` 或 `!important` 补丁层**），支持 `data-theme="dark"` 与系统 `prefers-reduced-motion: reduce`。
- 弹窗与抽屉：`Transition` 平滑淡入+缩放（180~220ms，`cubic-bezier` 缓出），手机窄屏（≤640px）弹窗从底部抽屉滑入并全宽，背景轻微毛玻璃；Esc 关闭、`modal.busy` 时禁止误关导致重复提交。按钮 `:active` 有 `scale(0.97)` 即时按压反馈，提交按钮 busy 时显示轻量转圈且文字变为「处理中…」。所有开关切换、标签切换、收藏星标切换都有丝滑过渡。
- 数字跳动：用 `<AnimatedMoney>` 组件对金额做 350ms easeOutCubic 补间（可打断），`hide=true` 时立即显示 `••••` 且不补间；`prefers-reduced-motion` 时直接显示终值。
- 图表 `<LazyEChart>`：**首屏绝不加载 ECharts**！只在组件进入视口（IntersectionObserver）或详情抽屉打开时才动态 `import('echarts/core')` 按需引入（`LineChart`, `BarChart`, `PieChart` 按需 + `GridComponent`, `TooltipComponent`, `LegendComponent` + `CanvasRenderer`，`echarts` 包在 `package.json` dependencies 已安装）。在进入视口前显示轻量内联 SVG 折线/骨架占位（不闪、不跳动，固定高度容器）。ResizeObserver 自适应尺寸，深浅色切换更新 axis/legend 文字颜色。
- 产品身份防错：任何产品卡/结果行同时清晰展示**简称 + 份额/基金代码 + 管理人 + 风险等级 + 归属日**，对 `data_tier` 如实标注（`full_series` 显示绿色“曲线自动更新”，`cross_section` 显示蓝色“截面自动更新”，`directory_only` 显示灰色“仅目录·订阅曲线”）。像 `107601A` 停在 12-23 的非日频产品显示实际归属日，不冒充最新。遇到 `WFDY1D1A` 命中 `WFDY1D1A01` 别名的候选直接展示副标题里的匹配说明。
- 品牌名保持 **「份额观测台 · NavPulse」**（严禁改成带「理财/基金/银行/金融」字样的品牌名），页脚保留简短免责声明：“数据来自公开渠道，仅供参考，不构成投资建议；实际净值与购买状态以银行 App 及管理人公告为准。”
