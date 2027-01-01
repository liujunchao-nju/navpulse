# NavPulse v2 并行开发接口契约（所有协作者必须严格遵守，不得私改签名）

> 目的：让账本核心、本地存储、多端同步、服务端 D1 API、行情数据层、视图层在不同工作树独立开发后零返工合并。
> 约定：`src/` 下全部为原生 ES Module（`src/package.json` 已设 `"type":"module"`），不得依赖浏览器专属全局变量（如 `window`、`localStorage`、`document`）出现在 `src/core`、`src/sync` 纯逻辑顶层执行中；需要 fetch/crypto/Date.now 时一律支持注入参数或使用参数默认值。Node 22 内置 `node:sqlite` 可用于测试。

## 1. 账本核心（Qoder 负责 `src/core/`）

所有模块从 `src/core/index.js` 统一导出（视图层只 import `src/core/index.js`）。

### 1.1 输入数据结构（与现有 `domain.js` 兼容）
账本状态 `LedgerState`：
```js
{
  accounts: [{ id: Number|String, uid?: String, name, channel_org, account_type?, updated_at?, _field_clocks? }],
  instruments: [ Instrument ],   // 完整资产列表（由数据层合并公开分片行情与本地 instruments_extra 后传入）
  transactions: [ Tx ],          // 流水（静态/本地统一 instrument_id 为字符串 provider_key）
  balances: [ BalanceSnapshot ], // 手工余额快照
  rules: [ Rule ],
  quotas: [ QuotaSnapshot ],
  alert_events: [ AlertEvent ],
  custom_navs: { [providerKey]: { [date]: unitNav } },
  custom_incomes: { [providerKey]: { [date]: { wanshou, yield7d_pct } } },
  meta_overrides: { [providerKey]: Object },
}
```
`Instrument` 至少包含：`provider_key`（如 `fund:000001`、`icbc:WFDY1D1A`）、`name`、`asset_type`（`fund|money_fund|bank_wealth|etf|stock|reverse_repo|fixed_deposit|manual`）、`unit_kind`（`nav|income|balance|market`）、`currency`（默认 `CNY`）、`price_map`（`{date: unitNav}`）、`income_map`（`{date: {wanshou, yield7d_pct}}`）、`change_pct_map`（可选 `{date: dayGrowthPct}`，用于分红复权涨跌幅）、`manager_org`、`channel_org`、`share_code`、`fund_code`、`risk_level`、`open_status`、`data_tier`（`full_series|cross_section|manual|none`）。
`Tx`：`id`, `uid?`, `account_id`, `instrument_id`（字符串 provider_key）, `side`（`BUY|SELL|DIVIDEND`）, `status`（`confirmed|pending|cancelled`）, `order_date`, `confirm_date`, `expected_confirm_date?`, `amount`, `shares`, `nav`, `fee`, `net_amount`, `is_transfer?`, `note?`, `created_at?`。

### 1.2 必须导出函数
1. `computePortfolio(input) -> PortfolioResult`（纯同步，签名与现有 `frontend/js/domain.js` 的 `computePortfolio` 完全一致，`input` 额外支持 `{ window_days? }` 不强制）：
   - `input`: `{ anchor_date, start_date, now?, accounts, instruments, transactions, balances, quotas?, rules? }`
   - 返回字段必须与现有 `domain.js` 兼容：`anchor_date, start_date, totals, positions, series, yesterday_summary, by_asset_type, by_channel` 等（参考 `frontend/js/domain.js` 与 `app/services/calc_pure.py` 现有键名）。
   - **新增字段要求**：
     - 每个 `position` 增加 `price_is_cost_fallback: Boolean`（无 `<=anchor` 净值点时若用买入成本价估值必须 `true`），`latest_gain` 在无真实新净值点时保持 `null` 或按该点真实值并配 `has_real_price: Boolean`（不得拿成本价硬凑成净值已更新）。`totals` 增加 `cost_fallback_count: Number`、`cost_fallback_value: Number`（这些产品的成本暂估市值合计），`reconcile_diff` 仍保持原恒等式口径。
     - **未来日期过滤**：所有指标、价格序列、`computeInstrumentMetrics` 只使用日期 `<= anchor_date` 的点；`value_date > anchor_date` 的万份收益/净值点单独放入 `Instrument` 派生返回或 metrics 的 `pre_disclosed`（如 `{ count, next_date }`），**绝不计入 `as_of`、`stale_days`、`avg7_wanshou`、昨日收益和规则触发**。
     - **昨日收益严格口径**：`yesterday_summary` 按目标日期 `target_date = anchor_date - 1天`（若 input.anchor_date 传今天则 target 为昨天），每个持仓区分 `has_target_data`（归属日恰好等于 `target_date` 或目标日收益区间覆盖到 `target_date`）与 `latest_gain`（最近一期归属日真实区间收益），字段保持 `expected_date, target_date, yesterday_settled_gain, latest_gain_total, updated_count, stale_count, total_count, items` 兼容，并增加 `waiting_disclosed_count`（待披露数）、`non_daily_count`（已知非日频数）与 `is_yesterday_complete`（全部非日频之外的日频持仓是否均已出到 target_date，决定 UI 大字显示金额还是“等待披露”）。昨日已清仓但昨天有持仓的产品也必须计入昨日收益。
     - **复权分红口径**：净值型计算 `nav_change_pct`、`drawdown_60d_pct` 与区间收益时，若 `inst.change_pct_map` 存在对应日 `dayGrowthPct` 优先使用（分红除息不记为暴跌）；没有时回退 `price_map` 单位净值变化。
     - **持仓 yesterday item 字段**：`{ key, instrument_id, name, unit_kind, account_name, val_date, prev_val_date, latest_gain, target_gain, span_days, is_updated_to_yesterday, has_target_data, market_value, yield_estimate_note? }`。
2. `computeInstrumentMetrics(inst, anchorDateStr) -> Metrics`：保持现有 `domain.js` 返回字段（`as_of, stale_days, unit_nav, wanshou, yield7d_pct, ann_7d_simple_pct, calc_yield7d_compound_pct, yield7d_official_minus_calc_bp, avg7_wanshou, wanshou_avg7_chg_pct, zero_days_7d, zero_days_month, nav_change_pct, drawdown_60d_pct` 等），并增加 `data_tier`、`pre_disclosed_count`、`has_real_price: Boolean`、`price_is_cost_fallback: false`。同样过滤未来日期。
3. `computeNavGrowthSeries(inst, anchorDateStr) -> Array`：返回 `[{date, unit_nav, change_pct}]`（change_pct 优先 `change_pct_map` 否则相邻净值计算），供昨日收益精确计算和曲线展示。
4. 记账与状态机纯函数（不读写存储，返回 `{ state: 新状态副本, tx?, mode?, error? }` 或抛 `Error(中文可读消息)`）：
   - `applyTxToState(state, payload, opts?) -> { state, result }`：`payload` 兼容现有 `api.js` `_addTxInner` 的入参 `{ instrument_id, side, order_date, amount, shares?, nav?, fee?, channel_org?, account_id?, note?, is_transfer?, status? }`（`status` 显式 `confirmed` 或给了确认净值/份额则确认，否则在途 pending，计算 `expected_confirm_date` 用自然日+交易日简单规则与现有 `expectedConfirmDate` 对齐）。余额型（`isBalanceBased`）走流水金额增减+超取拦截，份额型走金额↔份额互算与超卖检查。同时保持与 `domain.js` 导出一致的纯函数工具（`dparse`, `fromDayNum`, `todayIso`, `addDaysIso`, `isBalanceBased`, `replayBalanceTimeline`, `evaluateRules`, `compareOp`, `parseCsvRecords`, `buildExpectedConfirmDate` 等现有 `frontend/js/domain.js` 已导出的函数名全部保留再导出，避免旧调用断链）。
   - `confirmTxInState(state, txId, payload) -> { state, tx }`、`cancelTxInState(state, txId) -> { state }`、`deleteTxInState(state, txId) -> { state, deleted }`、`restoreTxInState(state, tx) -> { state }`。
   - `autoConfirmPendingInState(state) -> { state, confirmedCount }`：按 `instruments` 的 `price_map`/`income_map` 对到期 pending 申购自动折算份额确认（与现有 `domain.js` 逻辑一致）。
5. **性能硬指标**：分组流水预索引 `Map`，整数日序运算，ISO 日期字符串用缓存（不得在内层每日循环重复 `new Date().toISOString()`）。验收基准：200 个持仓组、1,500 天净值历史、30 天窗口，预热后单次 `computePortfolio` 在桌面 Node 下 **<80ms**；结果与旧 `domain.js` 黄金样本误差 `<0.02` 元（除刻意修正的未来日期/成本冒充净值场景外）。
6. 身份解析纯函数 `src/core/identity.js`：
   - `canonicalProviderKey({provider, share_code, fund_code})` -> `fund:xxxxxx` / `icbc:CODE` / `ccb:CODE` / `cmb:CODE` / `bocwm:CODE` / `tencent:sh510300` 等。
   - `resolveSearchCandidate(item)` -> 标准化候选 `{ provider_key, provider, code_label, title, subtitle, unit_kind, asset_type, share_code, fund_code, manager_org, risk_level, open_status, nav_date, latest_nav, wanshou, yield7d_pct, data_tier, in_cross_section, in_curve_pool, action_label }`。**任何候选缺 `provider` 前缀或 `provider_key` 时禁止默认拼 `bocwm:`**，宁可返回 `needs_clarification: true`。

## 2. 本地存储层（Qoder 负责 `src/storage/`）

从 `src/storage/index.js` 导出：
1. `createMemoryStorage(initialState?) -> StorageAdapter`（Node 测试与回退用）。
2. `createIndexedDBStorage(dbName?) -> StorageAdapter`（浏览器 IndexedDB 原生 API，Promise 封装，零第三方依赖）。
3. `StorageAdapter` 接口：
   - `init() -> Promise<void>`
   - `getState() -> Promise<LedgerState>`（返回含 `transactions, accounts, instruments_extra, balances, rules, quotas, alert_events, watchlist, custom_navs, custom_incomes, meta_overrides, settings, next_id, _rev` 的完整账本对象；`instruments_extra` 在核心纯计算时并入 `instruments` 传入）
   - `transact(mutatorFn) -> Promise<{ result, state, changed }>`：在单个读写事务中读取最新状态 -> 调 `mutatorFn(draftState)` -> 若未抛错且状态有变化则提交所有表及 `outbox` 队列（若 `mutatorFn` 通过 `ctx.enqueueOps(ops)` 入队则同事务写入）并更新 `_rev`。`mutatorFn` 支持同步函数（推荐）或第二参数 `ctx`；抛错必须完整回滚，不部分写入。
   - `getOutbox() -> Promise<Array>`、`appendOutbox(ops) -> Promise<void>`、`ackOutbox(opIds) -> Promise<void>`
   - `getKV(key) / setKV(key, val)`（存非敏感界面配置、同步游标、加密 DEK 句柄等；localStorage 仅存纯 UI 偏好如主题与防窥开关）
4. 旧数据迁移 `migrateFromLocalStorage(storage, localStorageLike?) -> Promise<{ migrated, sourceCounts }>`：读取旧键 `navpulse_local_v1`（若存在），合并进空库或已有库（按 `uid`/业务键去重，不重复翻倍），保留旧 `localStorage` 键只读备份不删除；迁移写标记 `kv.migration_from_ls_v1_done = true`，重复调用幂等。解析旧 JSON 失败时绝不返回默认空账本覆盖，而是把原始字符串隔离存到 `kv.corrupt_backup_<ts>` 并抛出带说明的错误。
5. 导出纯 JS 账本快照兼容函数：`exportLegacyShape(state) -> Object`（输出与旧 `localStorage` `navpulse_local_v1` 相同字段形状，供 `NPE1/NP1` 备份口令、CSV、`#np_pack` 复用）和 `importLegacyShape(storage, legacyObj) -> Promise<state>`。

## 3. 同步客户端纯逻辑与引擎（Qoder 负责 `src/sync/`）

从 `src/sync/index.js` 导出：
1. **密码学与密钥**（`src/sync/crypto.js`，用标准 Web Crypto）：
   - `deriveKEK(passphrase, saltBytes, iterations=210000) -> CryptoKey`
   - `generateDEK() -> Promise<CryptoKey>`（AES-GCM 256，可导出用于配对二维码，存 IndexedDB 时以非导出 `CryptoKey` 或经设备包装密钥加密后存储）
   - `wrapDEK(dek, kek) -> {salt, iv, ct}`（JSON/base64url 字段）与 `unwrapDEK(env, passphrase) -> CryptoKey`（改密码只需重新 wrap DEK，不重加密操作历史）
   - `encryptOpsPayload(plaintextObj, dek) -> base64url iv+ct 字符串`（每条操作独立随机 12B IV；先压缩可选，小操作不必 gzip，检查点 JSON 压缩可用 `CompressionStream`）与 `decryptOpsPayload(encStr, dek)`。
2. **混合逻辑时钟 HLC**（`src/sync/hlc.js`）：
   - `nextHLC(lastSeenHLC, nowMs?) -> String`（格式 `"<wallMs>.<counter>.<deviceId>"` 或数值+节点字典序比较函数 `compareHLC(a,b)`，必须单调递增：即使本机时钟慢 2 分钟，新操作 HLC 也严格大于本实体已见过的所有 HLC）。`compareHLC(a, b)` 全序确定（同 wallMs 比 counter 再比 deviceId）。
3. **操作模型与合并归约器**（`src/sync/reducer.js`，纯函数，无 DOM/存储依赖）：
   - 实体类型支持：`tx`（流水）、`account`、`instrument_extra`、`balance`、`rule`、`quota`、`watchlist`（单字符串集合项 entity_id=provider_key）、`kv_field`（`custom_navs`/`custom_incomes`/`meta_overrides` 的点级键值，entity_id 如 `custom_navs|<pk>|<date>`，防止两人补不同日期互相覆盖）和 `setting`（非敏感设置可选不同步）。
   - `applyOperationToState(state, op, ctx?) -> { state, applied: Boolean, conflict?: Object }`：`op` 形状：
     `{ op_id: String, entity_type: String, entity_id: String, kind: 'put'|'patch'|'delete'|'confirm', fields?: Object, value?: Any, hlc: String, device_id: String }`
   - 字段级 LWW：每个实体存内部元数据 `_field_hlc: { [fieldName]: hlcString }`（导出展示前剥离内部字段由 `cleanStateForExport` 处理），`put`/`patch` 按字段比较 HLC（高者胜，相等按 device_id 字典序大者胜） -> **A 改 amount、B 改 note 两个字段都保留，不再丢更新**。
   - 删除用 `deleted_hlc` 存于实体或墓碑表（state `_tombstones: { [entity_type+'|'+entity_id]: hlc }`）；HLC 更大的 `put/patch` 可明确复活（或 `put` 才允许复活），结果确定。
   - **`kind='confirm'` 幂等确认状态机**：仅当目标流水当前 `status === 'pending'`（或不存在且视为需要新建确认单时按 `put` 语义）才转为 `confirmed` 并写入确认字段；若已是 `confirmed`：同值直接 `applied:false` 不重复；若两端确认值不同（份额或净值不同），**不盲目覆盖已确认值**，在 `state._sync_conflicts` 中记录 `{entity_id, local, incoming, at}` 供界面提示用户人工选择，返回值标记 `conflict`。
   - `applyOperationsBatch(state, ops) -> { state, appliedCount, conflicts }` 按 `op.hlc`（或调用方给定的服务端 `seq` 顺序；测试需保证同一批确定性）归约，纯远端重复操作幂等（应用过的 `op_id` 集合可存 state `_applied_op_ids` 上限最近 20,000 条滚动窗口）。
   - `bootstrapFromLegacyState(legacyState, deviceId, nowMs?) -> { ops, state }`：把现有未同步账本转成 `put` 操作（每个实体 `entity_id` 用已存在的 `uid` 或新生成稳定 UUID `crypto.randomUUID()`，若两设备独立导入同一份 CSV 需要去重则由上层在导入时用业务幂等键阻止重复录入，而不是靠内容哈希吞掉用户独立真实交易）。
4. **同步传输引擎**（`src/sync/engine.js`）：
   - `createSyncEngine({ storage, fetchImpl, endpoint, getDEK, getDeviceAuth, deviceId, nowImpl? }) -> engine`
   - 方法：`syncOnce(opts?) -> Promise<{ok, pulled, pushed, conflicts, error?}>`、`notifyLocalChange() -> void`（防抖 1.2s 触发，合并多次触发为一次）、`getStatus()`。
   - 协议对接 Codex 的 `/v2` API（见第 4 节）：先 `GET /head`（若 `latest_seq <= localLastSeq` 且 outbox 为空，立即返回 `ok:true, pulled:0, pushed:0`，**不下载不解密任何密文**）；否则 `GET /ops?since_seq=...&limit=500` 拉取远端加密操作并解密。**应用远端时绝不在网络请求前拍一份旧 state 再覆盖写回**：必须在 `storage.transact` 事务内基于事务内最新 state 依次重放远端新操作 + 把本地 `outbox` 里尚未上传的操作重新叠加（或直接重放未确认本地 ops），从根上消灭“GET 期间新记的流水被覆盖”。
   - 上传 outbox：批量 POST `/ops`（每批 ≤200 条，body `{ ops: [ {op_id, entity_type, entity_id, kind, hlc, payload_enc} ] }`，Authorization 头用 `getDeviceAuth()` 返回的 token）。成功后 `ackOutbox` 只移除已成功提交的 `op_id`（失败保留在 outbox 下次重试，`op_id` 不变由服务端幂等去重）。遇到 401/403 停止重试并发出明确“设备授权失效，请重新配对”状态事件（通过 `onStatus` 回调函数参数，不使用 DOM 事件依赖以便 Node 测试）。

## 4. 同步服务端 D1 API 与公开订阅队列（Codex 负责 `pages-sync/` 与 `tests/worker/`）

1. 文件范围（Codex 只改这些）：
   - `pages-sync/functions/[[path]].js`（**保留现有所有 KV `/v/<vaultId>` 与 `/health` 行为完全向后兼容**，新增下述 `/v2/...` 路由与 `/api/subscribe-code` 路由；Pages Function 路由文件名固定为 `[[path]].js`）
   - `pages-sync/functions/v2/*.js`（若拆子模块，注意 Cloudflare Pages Functions 会把 `functions/` 下每个 `.js` 都当路由处理！因此**非路由辅助模块必须放在 `pages-sync/lib/` 目录**，不能放在 `pages-sync/functions/` 下。`[[path]].js` 统一分发所有请求，辅助代码放 `pages-sync/lib/`）
   - `pages-sync/lib/*.js`
   - `pages-sync/schema_d1.sql`（完整建表 SQL，支持 `wrangler d1 execute --file` 幂等执行 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`）
   - `pages-sync/wrangler.toml`（保留现有 `VAULT` KV 绑定和 `pages_build_output_dir`，新增 `[[d1_databases]]` 绑定名 `SYNC_DB`，database_name = `navpulse-sync-v2`，database_id = `f8a24e26-7590-42bb-b265-814b2c56e93e`）
   - `tests/worker/*.test.mjs`（Node 22 `node:test` + 内置 `node:sqlite` `DatabaseSync` 写 D1 兼容 shim，真实执行 `schema_d1.sql` 与所有 SQL，测试事务原子性、并发交错、越权、限流与幂等；测试脚本 `node --test tests/worker/*.test.mjs` 无需第三方包）
2. 数据表设计要求：
   - 表名统一前缀 `syn_`：`syn_vaults(vault_id PK, created_at)`、`syn_devices(vault_id, device_id, token_hash, label, revoked INTEGER DEFAULT 0, created_at, PRIMARY KEY(vault_id, device_id))`（`token_hash` 为设备 bearer token 的 SHA-256 hex；服务端只存哈希不存明文 token）、`syn_ops(id INTEGER PRIMARY KEY AUTOINCREMENT, vault_id, seq INTEGER, op_id TEXT, device_id TEXT, entity_type TEXT, entity_id TEXT, kind TEXT, hlc TEXT, payload_enc TEXT, created_at TEXT, UNIQUE(vault_id, op_id), UNIQUE(vault_id, seq))` 加索引 `(vault_id, seq)`、`syn_checkpoints(vault_id PK, upto_seq, payload_enc, updated_at)`、`syn_code_requests(code TEXT, provider_hint TEXT, first_seen_at TEXT, last_seen_at TEXT, request_count INTEGER, resolved_at TEXT, PRIMARY KEY(code, provider_hint))`、`syn_rate_limits(bucket TEXT PRIMARY KEY, count INTEGER, window_start INTEGER)`。
   - **禁止 SQLite `AUTOINCREMENT` 当 per-vault seq**：`seq` 必须在事务内按 `vault_id` 单调递增分配。用 `env.SYNC_DB.batch([...])` 或显式事务确保并发 PUT 不撞 `UNIQUE(vault_id, seq)`；每个客户端 batch 内多条 ops 要么全部成功要么回滚（任一失败整批回滚）。
3. 路由契约（全部 JSON，CORS 头 `Access-Control-Allow-Origin: *`、`Access-Control-Allow-Headers: Content-Type, Authorization, X-Device-Token`、`Access-Control-Allow-Methods: GET,POST,PUT,DELETE,OPTIONS`，错误返回 `{ error: code, message }` 与合适 HTTP 状态码）：
   - `POST /v2/vaults`：创建新账本空间（body `{ label?, device_label? }` 无需鉴权，但限速同 IP 每分钟 ≤5 次）。生成随机 `vault_id`（16 字节 base64url）、首个 `device_id`、随机 32 字节 `device_token`（仅本次响应明文返回一次） -> `{ vault_id, device_id, device_token }`。
   - 鉴权：后续 `/v2/vaults/:vid/...` 请求必须带 `Authorization: Bearer <device_token>`。服务端 `SHA-256(token)` hex 查 `syn_devices` 且 `revoked=0` 且 `vault_id` 匹配；失败 401 `{error:'unauthorized'}`。
   - `POST /v2/vaults/:vid/devices`（需有效设备 token）：配对新增设备 -> `{ device_id, device_token, device_label }`。
   - `DELETE /v2/vaults/:vid/devices/:did`（需有效设备 token）：吊销目标设备（禁止吊销当前请求所用的最后一个未吊销设备以免自锁 -> 若目标是自己或会清空所有有效设备返回 400 `would_lock_out`）-> `{ ok:true }`。
   - `GET /v2/vaults/:vid/head`：`{ latest_seq, updated_at }`（空库 latest_seq=0）。
   - `GET /v2/vaults/:vid/ops?since_seq=0&limit=500`：`limit` 上限 500，返回 `{ ops: [ {seq, op_id, device_id, entity_type, entity_id, kind, hlc, payload_enc} ], latest_seq, has_more: Boolean }`，按 `seq ASC`。
   - `POST /v2/vaults/:vid/ops`：body `{ ops: [...] }`，1..200 条；每条校验 `op_id` 非空字符串 ≤80 字符、`entity_type` 白名单 `tx|account|instrument_extra|balance|rule|quota|watchlist|kv_field`、`kind` 白名单 `put|patch|delete|confirm`、`hlc` 字符串、`payload_enc` 字符串长度 20..32768 且能 base64url 解码（或宽松非空 base64url 字符正则）。非法整条 400 不入库。写入必须在 D1 `batch()` 事务中按客户端数组顺序为每条分配递增 `seq` 插入；遇 `UNIQUE(vault_id, op_id)` 冲突（重试）不得报错，需保证整批幂等（先查出该 vault 已存在的 `op_id` 跳过，注意并发下依靠 UNIQUE 约束兜底不部分重复）。返回 `{ ok:true, accepted: Number(新写入条数), duplicated: Number(幂等跳过条数), latest_seq }`。
   - `GET /v2/vaults/:vid/checkpoint` / `PUT /v2/vaults/:vid/checkpoint`：检查点存取 `{ upto_seq, payload_enc }`（`payload_enc` 长度上限 ≤1,800,000 字符，超出 413）。PUT 返回 `{ ok:true, upto_seq }`。
   - `POST /api/subscribe-code`（公开接口，无需账本 token，供静态网页订阅公开产品代码回填历史曲线）：body `{ items: [{ code, provider_hint? }] }`（1..50 项，`code` 必须匹配 `/^[A-Za-z0-9]{2,24}$/`，`provider_hint` 白名单 `icbc|ccb|cmb|bocwm|fund|tencent` 可空字符串）。按客户端 IP（`CF-Connecting-IP`）SHA-256 哈希计日窗口限速 ≤200 个代码/天（超限 429 `{error:'rate_limited'}`）。写入 `syn_code_requests`（同 code+provider 已存在则 `request_count+1`、`last_seen_at` 更新，`INSERT ... ON CONFLICT ... DO UPDATE` 原子完成）。返回 `{ ok:true, queued: Number }`。
   - `GET /api/subscribe-queue?limit=200`（供采集器读取公开待回填代码，无需密钥，只读公开产品代码不含任何用户信息）：返回 `{ items: [ {code, provider_hint, request_count, last_seen_at} ], server_time }`，按 `request_count DESC, last_seen_at DESC` 排序，优先返回未 `resolved_at` 或超过 7 天未处理的。另提供 `POST /api/subscribe-queue/ack`（body `{ codes: [{code, provider_hint}] }`，标记 `resolved_at`，采集器调用，无需用户账本权限）。

## 5. 数据分片与前端数据层契约（哒哒负责，供视图层参考）

- 公开数据基础地址优先级：前端运行时配置 `window.NAVPULSE_DATA_BASE`（默认 `https://navpulse-sync-web.pages.dev/shards/`，不可达时 2 秒超时回退同源 `./data/`）。分片 manifest `manifest.json` 返回 `{ schema: 2, generated_at, generated_tz: 'Asia/Shanghai', shard_base, cross_section: { [source]: { hash, url, count, as_of } }, search_shards: { manifest_url, hash }, curve_buckets: { count, pattern, index_hash } }`。
- 前端数据层模块 `src/data/marketStore.js` 导出：
  - `initMarketStore(opts?) -> Promise<marketStore>`（幂等单例）
  - `marketStore.search(query, { limit=20 } = {}) -> Promise<{ items: Array<候选>, hint: String }>`（异步通过搜索 Worker/分片索引，带请求序号防旧响应覆盖新响应，直接返回符合第 1.6 节 `resolveSearchCandidate` 形状的候选且带准确 `provider_key`）
  - `marketStore.getInstrumentBundle(providerKey) -> Promise<Object|null>`（返回含 `price_map, income_map, change_pct_map, series` 的合并资产对象：曲线桶已缓存的点 + 全量截面最新点（含归属日 `nav_date`），**截面标的也有真实最新净值日期与价格**）
  - `marketStore.buildInstrumentsForLedger(localState) -> Promise<Array<Instrument>>`（合并公开曲线/截面行情 + `localState.instruments_extra` + `custom_navs`/`custom_incomes`，供每次 `getOverview` 前组装喂给核心 `computePortfolio`）
  - `marketStore.refresh({ force=false } = {}) -> Promise<{ updated: Boolean, message: String, generated_at: String }>`（ETag/`cache:'no-cache'` 拉 manifest 对比 hash，只下载变化的截面与曲线桶，完成后派发 `window` CustomEvent `'navpulse-market-updated'`，不 reload 页面）
  - `marketStore.getCrossSection(filter) -> Promise<{ items, total }>`（建行/招行/基金全市场中性筛选与分布统计 `marketStore.getDistributionStats(filter)` 返回 `{ count, p25, median, p75, metric_label, sample_note }`，不提供收益冠军推荐榜）
  - `marketStore.ensureCurve(providerKey) -> Promise<{ available: Boolean, data_tier: String, message: String }>`（本地有曲线直接返回；没有则先查截面点，再向 `/api/subscribe-code` 提交公开代码订阅回填并立即返回当前可用层级与诚实提示）
  - `marketStore.getStatus() -> { generated_at, sources_health, curve_instruments_count, cross_section_instruments_count }`
