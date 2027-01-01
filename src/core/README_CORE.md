# NavPulse v2 账本核心、本地存储与同步客户端说明（`src/core` · `src/storage` · `src/sync`）

纯标准 ESM + Web Crypto，零第三方依赖；`src/core`、`src/sync` 顶层无 DOM / `localStorage` 依赖，可在浏览器与 Node 22 直接运行。视图层只从 `src/core/index.js`、`src/storage/index.js`、`src/sync/index.js` 导入。

## 1. 模块结构

- `src/core/`
  - `dates.js`：整数日序（epoch day number，`1970-01-01 = 0`）与 `YYYY-MM-DD` 互转，`dparse` / `fromDayNum`（带缓存）/ `todayIso` / `nowLocalIso` / `addDaysIso` / `addTradingDays`（周一至周五且不在可选 `holidaysObj` 内）/ `isWeekendDayNum` / `normDateIso` / `monthOfDayNum` 及 `r2/r4/r6`。
  - `quant.js`：`xirr`（Newton 快速收敛 + 预计算 log 网格括号二分兜底）、`modifiedDietz`、`wanshouTo7dPct`、`simpleAnnualizedPct`、`compoundAnnualizedPct`、`accruedInterest`、`maxDrawdownPct`、`monthZeroNeg`。
  - `domain.js`：`computePortfolio`、`computeInstrumentMetrics`、`computeNavGrowthSeries`、`isBalanceBased`、`resolveConfirmedFields`、`checkNoOversell`、`replayBalanceTimeline`、`replayStep`、`txFlowForGain`、`txFlowIntoPortfolio`、`sortedConfirmedTx`、`latestOnOrBefore`、`evaluateRules`、`compareOp`、`parsePasteText`。
  - `ledger.js`：记账/确认/取消/删除/恢复/自动确认状态机纯函数，CSV 解析与确认日计算。
  - `identity.js`：`canonicalProviderKey`、`resolveSearchCandidate`、`normalizeSecid` 与代码别名表。
  - `index.js`：统一出口（**完整保留旧 `frontend/js/domain.js` default 对象的全部 21 个导出键**作为命名导出）。
- `src/storage/`：`memory.js`（`createMemoryStorage`）、`idb.js`（`createIndexedDBStorage`）、`common.js`（默认状态、迁移、导入导出）、`index.js`。
- `src/sync/`：`crypto.js`（KEK/DEK、wrap/unwrap、操作加解密、纯 JS base64url）、`hlc.js`（HLC）、`reducer.js`（CRDT 归约/合并/bootstrap/导出清洗）、`engine.js`（增量推拉引擎）、`index.js`。

## 2. 数据层职责与需提供的字段（重要）

`computePortfolio` 本身**只消费传入的 `instruments` 上已挂好的行情 map**，不请求网络、不读分片、不访问 `localStorage`。调用方（视图层/数据层 `marketStore.buildInstrumentsForLedger(localState)`）必须先把公开行情与本地数据合并后传入：

1. **合并本地资产与覆盖元数据**：
   - 把 `localState.instruments_extra` 与公开产品目录按 `provider_key` 合并（同 `provider_key` 本地自定义字段覆盖或补齐公开元数据），再把 `localState.meta_overrides[pk]` 合并到对应 `inst.meta` / 顶层字段（核心只读取 `inst.meta` 等已有字段，不自动展开 `input.meta_overrides`）。
   - 每个 `Instrument` 至少带：`provider_key`、`name`、`asset_type`、`unit_kind`（`nav|income|balance|market`）、`currency`（默认 `CNY`）、`price_map`、`income_map`、`change_pct_map`（可选）、`disclosure_freq`（可选 `'non_daily'` 或 `meta.disclosure_freq`）。
   - 核心内部也会把 `input.custom_navs[pk]`、`input.custom_incomes[pk]` 叠加到该产品的 `price_map`/`income_map`（浅拷贝合并，不改原对象），所以手工净值即便未预合并进 `instruments` 也会生效；但若 `computeInstrumentMetrics` / `computeNavGrowthSeries` 被单独调用，需调用方先自行把 `custom_navs` 合进 `inst.price_map`。
2. **`price_map`**：`{ 'YYYY-MM-DD': unitNav }`。可以是完整日频序列，也可以只有截面最新点或部分历史点：
   - 只有截面点（1 个点）时 `data_tier` 默认 `cross_section`，持仓仍可正常按最新净值估值，`has_real_price = true`；完全无 `<= anchor_date` 点时进入“成本暂估”（见 §3.1）。
   - 余额型产品（`unit_kind` 为 `income`/`balance`，或 `asset_type` 属于 `money_fund|fixed_deposit|demand_deposit|reverse_repo` 且未显式声明 `nav|market`）收益计算优先看 `income_map`；若 `unit_kind` 为 `income` 则昨日/目标收益按“估值日前净本金 × 万份收益 / 10000”估算。
3. **`income_map`**：`{ 'YYYY-MM-DD': { wanshou, yield7d_pct } }`。货基/万份收益型的 `as_of`、`stale_days`、`avg7_wanshou`、`calc_yield7d_compound_pct`、`zero_days_*`、万份收益型昨日收益均取自这里。数据层应保证同一天的 `wanshou` 归属日准确（不是抓取日）。
4. **`change_pct_map`**：`{ 'YYYY-MM-DD': dayGrowthPct }`（单位：百分数数值，如 `1.25` 表示 `+1.25%`）。**用于分红除息日防止把分红记成暴跌**：若提供，净值型产品的 `computeInstrumentMetrics` 中 `nav_change_pct`、`chg_7d/30d_pct`、`ann_7d/30d_simple_pct`、`drawdown_60d_pct` 以及 `yesterday_summary` 中目标日的 `target_gain` 优先用 `change_pct_map`；未提供对应日或字段缺省时回退 `price_map` 相邻净值比值。注意：`computePortfolio` 的持仓市值、`series` 与 `reconcile_diff` 恒等式仍基于真实单位净值 `price_map`（分红现金会经 `DIVIDEND` 流水或现金分红净值回落体现），以保证资产账实恒等式成立。
5. **`transactions` / `balances` / `accounts`**：
   - `transactions[].instrument_id` 传统一字符串 `provider_key`；核心同时支持 `instruments[].id` 或 `provider_key` 命中。
   - `balances` 手工快照只对 `isBalanceBased(inst)` 为真的产品生效，且只取 `snapshot_date <= anchor_date` 的快照；同日多笔快照取 `id` 最大者（再按数组顺序靠后优先）。
   - 可选 `input.anchor_date`（默认 `todayIso()`）、`input.start_date`（默认 `anchor - window_days`）、`input.window_days`（给了则以 `baseline = anchor - window_days` 为窗口基期，`periodDays = anchor - baseline`）、`input.target_date`（默认 `anchor - 1` 天）。若 `input.state` 存在（存储层 `LedgerState` 直接传入），核心会自动从 `input.state` 读取 `transactions/balances/accounts/custom_navs/custom_incomes`（`instruments` 仍需调用方组装好后传入）。

## 3. 关键口径与边界

### 3.1 成本暂估（无真实净值时的诚实标识）

- 判定依据**仅为产品自身真实行情序列 `price_map` 中是否存在日期 `<= anchor_date` 的点**，绝不把流水的买入确认净值 `tx.nav` 当成行情点。
- 当 `price_map` 没有 `<= anchor_date` 的点时：估值回退为 `shares * (cost_total / shares)`（即成本价），此时：
  - `position.price_is_cost_fallback = true`、`is_estimated_price = true`、`has_real_price = false`；
  - `position.current_price` 为估算成本单价、`price_date = null`；
  - `position.latest_gain = null`（不拿成本价硬凑出“今日收益 0”冒充已更新），`latest_gain_date` 为 `priceDateStr`（无真实行情时为 `null`）。
- `totals.cost_fallback_count` 与 `totals.cost_fallback_value` 统计 CNY 且市值 > 0 的成本暂估持仓数量与合计市值（非 CNY 币种单独列入 `other_currencies`，不混入人民币 totals）。

### 3.2 未来日期过滤与预披露（`pre_disclosed`）

- 所有指标、`as_of`、`stale_days`、`avg7_wanshou`、`nav_change_pct`、窗口收益、`yesterday_summary` 只使用日期 `<= anchor_date` 的点。
- `income_map` 或 `price_map` 中日期 `> anchor_date` 的非空点（预披露净值/万份收益）只汇总到 `metrics.pre_disclosed = { count, next_date }` 与 `metrics.pre_disclosed_count` / `metrics.preNext` 对应的 `pre_disclosed.next_date`（`count` 为超过 `anchor_date` 的日期去重计数，`next_date` 为最近的未来日期 ISO 或 `null`），绝不计入 `as_of`、昨日收益或 `evaluateRules` 触发（`evaluateRules` 内部调用 `computeInstrumentMetrics` 已自动遵守该过滤）。

### 3.3 昨日收益严格口径（`yesterday_summary`）

- `expected_date = fromDayNum(anchor - 1)`；`target_date = input.target_date ? dparse(target_date) : anchor - 1`（调用方传今天作为 `anchor_date` 时，`target_date` 即昨天）。
- 参与 `items` 的持仓：
  - 仅 `currency === 'CNY'` 且非 `non_daily`（`inst.disclosure_freq === 'non_daily'` 或 `inst.meta.disclosure_freq === 'non_daily'` 的计入 `non_daily_count` 并跳过 items）。
  - 当前市值 `market_value > 0.01`，**或昨天/前天持有过（`mv(target_day) > 0.01` 或 `mv(target_day - 1) > 0.01`）**——因此“昨天已清仓但昨天盘中/区间有持仓”的产品仍会计入昨日收益（与旧 `domain.js` 对齐）。
- 每个 item 字段：`{ key, instrument_id, name, unit_kind, account_name, target_date, val_date, prev_val_date, latest_gain, target_gain, span_days, is_updated_to_yesterday, has_target_data, market_value, yield_estimate_note? }`：
  - `val_date`：最新归属/估值日（净值型取 `<= anchor` 的最新行情日；万份收益型取最新 `wanshou` 日）。
  - `latest_gain`：最近估值日的真实区间收益（净值型为当日净值差收益，万元/份额估值按持仓份额；万份收益型为 `估值日前净本金 × wanshou / 10000` 估算，带 `yield_estimate_note` 提示）。
  - `has_target_data` / `is_updated_to_yesterday`：目标日 `target_date` 是否已有可用收益数据。净值型要求 `price_map[targetIso]` 存在且 `target_date <= anchor`（若该日 `change_pct_map` 有值则优先用官方日涨跌幅 × 目标日前一日份额 × 前净值计算 `target_gain`，`span_days` 为目标日与前一估值日的间隔天数，用于跨周末/节假日区间提示）；万份收益型要求 `income_map[targetIso].wanshou` 非空。
  - `target_gain`：未出目标日数据时为 `null`（不是 `0`），UI 据此显示“等待披露”而不是 `¥0.00`。
- 汇总字段：`yesterday_settled_gain`（仅累加已出 `target_gain` 的非空项）、`latest_gain_total`、`updated_count`、`stale_count = total_count - updated_count`、`waiting_disclosed_count`（等于 `stale_count`）、`non_daily_count`、`is_yesterday_complete = total_count > 0 && updated_count === total_count`（无日频持仓时保持 `false`，与旧版一致）。排序先已更新、再按 `val_date`、再按名称，与旧 `domain.js` 一致。

### 3.4 `reconcile_diff` 恒等式口径

- 净值型：`reconcile_diff = (mvEnd - netInvestedAll) - totalPnl`，其中 `totalPnl = floatPnl + realizedPnl + divIncome`，`|diff| < 1e-6` 归零。正常无超卖流水下恒为 0；若历史流水本身存在超卖，重放会按可用份额截断实现盈亏而现金流 `netInvestedAll` 按全额计，此时 `reconcile_diff` 非零是**刻意保留的真实异常信号**（与旧 `domain.js` 公式完全一致），并伴随 `has_oversell_anomaly: true`。
- 余额型：`mv = 手工快照覆盖后的余额`，`cf = 当日流水本金变动 + 快照校准差额`，`reconcile_diff = 0`。
- 黄金样本验证：20 组随机场景（含分红、超卖、手工快照、未来日期混入、在途单等）与 `frontend/js/domain.js` 对比，16 个 position 字段与 14 个 totals 字段误差 `< 0.02`（刻意修正的成本暂估与未来日期字段除外）。
- 性能：缓存按 `Instrument` 对象引用 + `price_map`/`income_map` 引用做 WeakMap 命中（O(1)），分组流水预索引 `Map` + 事件日前缀份额/成本 + 整数日序二分。实测 200 组 × 1500 天 × 30 天窗口预热后均值 **约 11–14ms**（验收阈值 `<80ms`）。

## 4. 记账与状态机纯函数（`ledger.js`）

所有函数都不改入参，返回新状态副本；校验失败抛 `Error(中文消息)`（不改原状态）。新流水自动生成 `uid`（优先 `crypto.randomUUID()`），并自增 `next_id`。

- `applyTxToState(state, payload, opts?) -> { state, result, tx, mode }`
  - `payload`：`{ instrument_id, side, order_date, amount, shares?, nav?, fee?, channel_org?, account_id?, note?, is_transfer?, status?, confirm_date?, after_cutoff?, external_ref? }`。
  - 账户解析：`account_id` 优先；未传时按 `channel_org` 匹配现有账户 `channel_org` 或名称；仍无则取第一个账户（无账户时自动建默认账户）。
  - 确认判定：`status === 'confirmed'`、或 `side === 'DIVIDEND'`、或同时给了有效 `nav`（>0）与 `amount`/`shares` 时直接确认；否则 `status = 'pending'`，`expected_confirm_date = buildExpectedConfirmDate(order_date, inst.confirm_t || 1, after_cutoff)`（按工作日 `addTradingDays` 推进 `confirm_t + (after_cutoff ? 1 : 0)` 天，无节假日表时跳过周末）。
  - 余额型产品走金额增减 + 超取拦截（返回 `mode: 'balance_snapshot'`）；份额型走金额↔份额互算（`resolveConfirmedFields` 四舍五入到 2/4 位）与 `checkNoOversell` 超卖检查（抛错拦截）。
  - 写回 `state.transactions` 时 `instrument_id` 统一存为 `inst.provider_key || String(payload.instrument_id)`。
- `confirmTxInState(state, txId, payload?, opts?) -> { state, tx, result: tx }`：按 `uid` 或数值 `id` 定位；仅 `pending` 可确认（非 `pending` 抛错）；用 `resolveConfirmedFields` 计算确认份额/金额，余额型同步校验超取；确认后 `status = 'confirmed'`。
- `cancelTxInState(state, txId) -> { state, tx }`：标记 `status = 'cancelled'`（保留行供追溯与恢复）。
- `deleteTxInState(state, txId) -> { state, deleted, result }`：从 `transactions` 移除并返回被删快照 `deleted`（供撤销）。
- `restoreTxInState(state, txSnapshot) -> { state, tx, result }`：按 `uid`/`id` 幂等恢复（已存在同 `uid` 或同 `id` 时直接返回已存在项，`deduplicated: true`）。
- `autoConfirmPendingInState(state, opts?) -> { state, confirmedCount }`：对所有 `status === 'pending'` 且 `expected_confirm_date <= today`（`opts.today` 或本地今天）的单据，在 `price_map` 找首个 `>= expected_confirm_date` 的有效净值折算份额（万份收益型按金额与万份收益近似确认），重算后做超卖/超取检查；**无可用净值或确认后会超卖/超取的异常单跳过保持 `pending` 不抛错**（与旧自动确认容错行为一致）。
- `parseCsvRecords(text)`：支持 UTF-8 BOM、双引号转义与逗号分隔表头，返回记录对象数组。
- `canonicalProviderKey({ provider, share_code, fund_code })`：统一生成 `fund:000001`、`icbc:WFDY1D1A`（自动剥离份额后缀数字如 `WFDY1D1A01` 归并到主代码，见 `identity.js` 别名规则）、`ccb:CODE`、`cmb:CODE`、`bocwm:CODE`、`tencent:sh510300` 等。`resolveSearchCandidate(item)` 在缺 `provider` 或 `provider_key` 且无法从白名单渠道明确推断时返回 `needs_clarification: true`，**绝不默认拼 `bocwm:`**。

## 5. 本地存储层（`src/storage`）

- `createMemoryStorage(initialState?)`：纯内存实现，供 Node 测试与非浏览器回退。`transact(mutatorFn)` 通过全局 Promise 链 `runExclusive` 串行化（支持 async mutator 交错安全），在 draft 深拷贝上执行，抛错整体回滚不推进 `_rev`；mutator 第二参 `ctx.enqueueOps(ops)` 可在同一事务内把操作写入 `outbox`（按 `op_id` 去重）。提交时按引用/结构变化检测 `changed`，无变化不递增 `_rev`。
- `createIndexedDBStorage(dbName?)`：原生 IndexedDB（Promise 封装），单事务内完成状态读写与 outbox 写入；同样用实例内 Promise 队列串行化 `transact` 防自锁与竞态。`init()` 内检测 `typeof indexedDB !== 'undefined'`，Node 等无 IndexedDB 环境下 `init()` 明确 reject（不污染全局）。KV 存取支持 `CryptoKey` 直接存 IndexedDB 并正常用于加解密。
- 两者共享 `common.js` 契约：`getState/getOutbox/appendOutbox/ackOutbox/getKV/setKV`、旧 `navpulse_local_v1` 迁移 `migrateFromLocalStorage(storage, localStorageLike?)`（按 `uid`/业务键去重、写 `kv.migration_from_ls_v1_done = true` 幂等、不删旧 LS 键；JSON 解析失败把原文隔离存到 `kv.corrupt_backup_<ts>` 并抛错，绝不用空账本覆盖）、`exportLegacyShape` / `importLegacyShape`。
- `storage.getState()` 返回的账本不直接含公开行情 `instruments` 全量（自定义产品在 `instruments_extra`），喂 `computePortfolio` 前请经数据层组装 `instruments`（见 §2）。

## 6. 同步客户端（`src/sync`）与合同歧义解释

### 6.1 密钥与密文（`crypto.js`）

- `deriveKEK(passphrase, saltBytes, iterations = 210000)`：PBKDF2-SHA256 派生 AES-GCM 256 `CryptoKey`（`extractable: false`，usages `['encrypt','decrypt']`）。
- `wrapDEK(dek, kekOrPassphrase, options?) -> { salt, iv, ct, iterations }`：`options.salt`（Uint8Array 或 base64url）与 `options.iterations` 可指定（不传则随机 16B salt、210000 次迭代）；`kekOrPassphrase` 既可传 `deriveKEK` 得到的 `CryptoKey` 也可直接传口令字符串。内部用 `subtle.encrypt` 加密导出的 DEK 原始字节；返回额外带 `iterations` 字段方便口令模式直接 unwrap（多出该字段不影响 `{salt, iv, ct}` 解构与 JSON 序列化）。
- `unwrapDEK(env, passphraseOrKek)`：对应使用 `subtle.decrypt` 解密后 `importKey`（兼容只有 `encrypt/decrypt` 权限的 KEK），失败统一抛中文可读错误。改密码只需重新 `wrapDEK` 同一个 DEK，历史密文与操作记录无需重加密。
- `encryptOpsPayload(plaintextObj, dek) -> string`：每条随机 12B IV，拼接 `iv + ct` 后编码为**纯 base64url（`A-Za-z0-9-_`，无 `+`、`/`、`=`）**，纯 JS 查表实现、不用 `Buffer`（满足服务端 `payload_enc` 正则与长度校验）；`decryptOpsPayload` 解码端同时兼容标准 `+/` 字符以便导入旧数据。

### 6.2 HLC 与 CRDT 归约（`hlc.js` / `reducer.js`）

- `nextHLC(lastSeenHLC, nowMs?, deviceId?)`：格式 `"<wallMs>.<counter>.<deviceId>"`。`wallMs = max(当前物理时间, lastSeen.wallMs)`；若 `wallMs` 未推进则 `counter + 1` 否则归 `0`，保证**即便本机时钟回拨 2 分钟，新 HLC 仍严格大于已见过的远端 HLC**（调用方应把本实体或全库已见最大 HLC 作为 `lastSeenHLC` 传入；`deviceId` 缺省用实例/随机稳定节点标识）。`compareHLC` 按数值比 `wallMs`、数值比 `counter`、字符串码元 `<`/`>` 比 `deviceId` 构成严格全序。
- 字段级 LWW：实体元数据记录 `_field_hlc`（或 `_sync_meta` 内的 `hlc` map），`put/patch` 按字段比较 `compareHLC`，HLC 相等按 `device_id` 字典序大者胜。墓碑用 `deleted_hlc`（`_tombstones`），更大 HLC 的 `put` 可复活，结果与到达顺序无关。
- **合同歧义：`confirm` 的“不盲目覆盖已确认值”与“多副本收敛”如何兼得**
  - 合同 §3.3 要求已确认单收到不同值的 `confirm` 时“不盲目覆盖已确认值、记入 `_sync_conflicts`”，而同步收敛测试要求不同到达顺序/分批/重复应用后 `cleanStateForExport` 完全一致。若“仅当当前看到 `confirmed` 就不写字段”，则先收到 `confirm B` 再收到 `confirm A` 与反序的两个副本会停在不同的确认值上（发散）。
  - 本实现的选择：**底层确认字段仍按统一的字段级 LWW max 寄存器写入（与到达顺序无关、各副本必然收敛到同一确认值，且 `status` 幂等为 `confirmed`、绝不新建第二笔或翻倍份额）**；同时基于写入前的本地快照生成界面提示与审计记录——若写入前已是 `confirmed` 且关键确认值不同，则把 `{ entity_id, local, incoming, at, op_id }` push 到 `state._sync_conflicts`（上限 2000 条）并在返回值里带 `conflict`、标 `applied: false`（表示“未作为干净首确应用”），供视图层弹出冲突裁决；同值不同 `op_id` 的重复 `confirm` 返回 `applied: false` 且不记冲突；完全相同 `op_id` 因 `_applied_op_ids` 去重直接 `applied: false`。用户人工裁决后走普通 `patch` 写回最终值即可全端统一。
- **KV/集合型实体元数据**：`kv_field`（`entity_id` 形如 `custom_navs|<pk>|<date>`，点级并发写不同日期互不覆盖）、`setting`、`watchlist` 是单值/集合成员语义，其 LWW 时间戳存放在独立 `value_hlc`/`value_dev` 上（不复用字段映射 `hlc/dev` 对象，避免类型串扰）。
- `cleanStateForExport(state)`：剥离所有 `_` 开头顶层键（`_sync_meta`、`_tombstones`、`_applied_op_ids`、`_sync_conflicts`、`_rev` 等）以及 `next_id`、`kv`，剥离实体内部 `_` 前缀字段与 `_field_hlc`，并递归按键名/规范顺序排序对象键和数组，返回纯账本快照供哈希比对/备份/导出。注意 `_sync_conflicts` 只在运行态与 `state` 上保留给 UI 提示，不随导出文件外泄。
- `bootstrapFromLegacyState(legacyState, deviceId, nowMs?)`：为旧账本实体生成稳定 `uid`（缺则 `randomUUID()`）和 `kind: 'put'` 操作序列；`entity_id` 用 `uid`（账户/流水等）或 `provider_key`（`instrument_extra`）等稳定键，**绝不使用内容哈希当 `uid`**，因此同产品同金额的两笔真实独立交易会保留为 2 笔。两设备各自导入同一份 CSV 的业务去重由上层导入流程用 `external_ref`/文件批次幂等键负责，同步层不吞同额独立交易。

### 6.3 同步引擎（`engine.js`）

`createSyncEngine({ storage, fetchImpl, endpoint, getDEK, getDeviceAuth, deviceId, vaultId?, onStatus?, nowImpl? })`：
- `endpoint` 支持直接传 `http(s)://host/v2/vaults/<vid>` 或传根地址配合 `vaultId`。
- `getDeviceAuth()` 返回值支持直接字符串 token 或 `{ token }` 对象；请求带 `Authorization: Bearer <token>`。
- `syncOnce()` 流程：
  1. `GET /head`：若 `latest_seq <= localLastSeq` 且 `outbox` 为空且本地相对 `sync_shadow` 无未入队变更，则立即返回 `{ ok: true, pulled: 0, pushed: 0 }`，**不请求 `/ops`、不解密密文**。
  2. 否则按 `since_seq` 分页 `GET /ops?limit=500`（循环处理 `has_more`），用 `getDEK()` 解密 `payload_enc` 还原操作本体（并合并外层 `op_id/entity_type/entity_id/kind/hlc` 与 `seq`），按服务端 `seq` 升序排列。
  3. 在**单次 `storage.transact`** 内基于事务内最新 `draft` 完成：先把本地自上次同步以来相对 `sync_shadow` 的变更 diff 生成操作入队，再重放远端操作，最后叠加尚未确认的 `outbox` 操作，并更新 `sync_shadow` 与 `sync_last_seq`。**绝不用网络请求前拍的旧 `state` 覆盖写回**，因此 GET/POST 网络在途期间本机直接 `storage.transact` 新记的流水会被保留并在后续同步中推送。
  4. 推送 `outbox`：按 ≤200 条分批 `POST /ops`（密文只放在 `payload_enc`，明文 `op_id` 供服务端幂等去重）。成功 ack 只移除本次成功批次的 `op_id`；若服务端已入库但响应断网/超时，批次保留原 `op_id` 在 `outbox`，下次重试由服务端 `UNIQUE(vault_id, op_id)` 去重，不产生重复流水。
  5. 遇到 `401`/`403`：立即停止重试与后续上传，状态置 `authorized: false, unauthorized: true` 并触发 `onStatus` 回调“设备授权失效，请重新配对”。其他网络错误返回 `{ ok: false, error }` 保留 outbox 供下次手动或防抖重试。
- `notifyLocalChange()`：1.2s 防抖合并多次本地变更触发一次 `syncOnce()`；`close()` 清理定时器（测试结束务必调用，避免悬挂 timer）。
