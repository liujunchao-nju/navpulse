# NavPulse v2 纯云端采集 Worker（`navpulse-collector`）

完全运行在 **Cloudflare Workers 免费额度 + D1（`navpulse-sync-v2`）** 上的全市场基金/银行理财/宽基 ETF 采集器：
- **严格 $0**：无 VPS、无 R2（账号未绑账单）、不依赖 GitHub Actions 定时抓取。
- **入口**：Cloudflare Cron `* * * * *` 每分钟泵取 `col_jobs`；HTTP 管理接口仅供主控 Pages Function 通过 **Service Binding** 调用（`workers_dev = false`，不暴露 `*.workers.dev`）。
- **产出**：所有分片 gzip 压缩后写入 D1 `pub_shards`（路径与编码严格遵循冻结契约 `src/contracts/SHARDS.md`），最后一步才原子覆盖 `manifest.json`。

## 1. 目录与自包含性

所有代码都在 `collector-worker/` 内自包含，不 import 仓库其它目录模块：

```
collector-worker/
  schema.sql                  # 幂等建表 SQL（pub_shards, col_kv, col_jobs, col_cross_section, col_curves, col_rate）
  wrangler.toml               # name=navpulse-collector, workers_dev=false, crons=["* * * * *"], SYNC_DB 绑定
  package.json                # 独立 {"type":"module"} 标记
  src/
    index.js                  # export default { scheduled, fetch }
    lib/
      sm4.js                  # 纯 JS SM4 ECB + PKCS7 + Base64（招行签名）
      codec.js                # 13列编码、packedCurve 合并编码、bucketOf、FNV-1a、gzip/SHA-256
      store.js                # KV、col_cross_section 不变行 upsert、col_curves 增量合并、col_jobs 幂等入队
      http.js                 # col_rate 原子令牌限速、熔断、429/5xx 退避、WAF/HTML 检测、GBK 解码
      seeds.js                # 固定中性初始精选种子池（89 个标的，含思雨5/姐姐4/16 ETF，非收益排行挑选）
      search.js               # 中文倒排/代码前缀倒排纯函数
      jobs.js                 # 各上游任务执行器、bootstrap_seed、syn_code_requests 订阅路由
      scheduler.js            # 周期调度补齐（早晚高峰/闲时窗口、断点游标、 syn_code_requests 轮询）
      exporter.js             # 分段截面/曲线桶/搜索倒排导出、85% 缩水保护、manifest 最后发布
      runner.js               # 有界 job 泵：跨域名并行、同域名串行、租约锁、wall/退避控制
    parsers/                  # fund.js / icbc.js / ccb.js / cmb.js / bocwm.js / tencent.js 纯解析函数
  tests/                      # node:test + node:sqlite D1 shim 离线测试
```

## 2. 部署步骤（主控执行）

### 2.1 先导入 D1 建表 SQL（Worker 冷启动绝不自动执行 DDL）

在仓库根目录执行（表全部 `CREATE TABLE IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS`，无 `DROP`，不建不改 `syn_` 表）：

```bash
# 远程生产 D1（database_name = navpulse-sync-v2, id = f8a24e26-7590-42bb-b265-814b2c56e93e）
npx wrangler d1 execute navpulse-sync-v2 --remote --file=collector-worker/schema.sql

# 可选：本地 wrangler dev 联调建表
npx wrangler d1 execute navpulse-sync-v2 --local --file=collector-worker/schema.sql
```

`col_cross_section` 额外加了普通列索引 `idx_col_cs_code(code_lower)` 用于把无 `provider_hint` 的订阅代码路由到已知的 `provider_key`；`col_curves` 加了 `bucket INTEGER` 列与 `(bucket, provider_key)` 索引，使曲线桶导出无需反复全表扫描（均在自有 `col_` 表内，符合契约）。

### 2.2 配置内部鉴权 Secret（推荐）并部署 Worker

```bash
# 设置管理接口共享密钥（与 Pages Service Binding 转发时带的 X-Internal-Token 一致）
npx wrangler secret put INTERNAL_TOKEN --config collector-worker/wrangler.toml

# 部署（务必先执行过 2.1 的 schema.sql）
npx wrangler deploy --config collector-worker/wrangler.toml
```

Pages Function 绑定 Service Binding（供主控在 Pages `wrangler.toml` 添加）：

```toml
[[services]]
binding = "COLLECTOR_SERVICE"
service = "navpulse-collector"
```

Pages 侧转发示例：`env.COLLECTOR_SERVICE.fetch('https://collector.internal/collector/status', { headers: { 'X-Internal-Token': env.COLLECTOR_INTERNAL_TOKEN } })`。

鉴权规则：`/collector/health` 无鉴权返回 `{ ok: true, service: 'navpulse-collector' }`；其余 `/collector/*` 在 `env.INTERNAL_TOKEN` 已配置时强制校验请求头 `X-Internal-Token`（不匹配返回 401），未配置时允许通过并打审计日志。

### 2.3 首次初始化 `bootstrap_seed` 与手动触发

上线后几分钟内跑 `bootstrap_seed`，把思雨 5 只工行持仓、姐姐 4 只建行持仓、`000198`/`004121`/`LXTT54A`/`7007`、中性银行池种子和 16 只宽基 ETF 以高优先级（priority 10~15）插入队列并拉取首批曲线与截面。

```bash
# 若主控通过 Pages 路由转发（推荐），在 Pages 域名下调用管理路径（假设 Pages 将 /collector/* 透传至 Service Binding）：
curl -X POST "https://navpulse-sync-web.pages.dev/collector/kick" \
  -H "Content-Type: application/json" -H "X-Internal-Token: <TOKEN>" \
  -d '{"kind":"bootstrap_seed"}'

# 或直接触发一轮 Cron 泵（首次 scheduled 未初始化时也会自动触发 bootstrap_seed）
curl -X POST "https://navpulse-sync-web.pages.dev/collector/run" \
  -H "Content-Type: application/json" -H "X-Internal-Token: <TOKEN>" -d '{}'

# 手动刷新用户自选/持仓公开代码（自动路由 provider，priority 10~12，幂等 MIN(priority)/MIN(next_run_at)）
curl -X POST "https://navpulse-sync-web.pages.dev/collector/kick" \
  -H "Content-Type: application/json" -H "X-Internal-Token: <TOKEN>" \
  -d '{"codes":["120034GH","000198","7007","LXTT54A","110022"],"provider_hint":""}'

# 手动触发全量基金目录分段解析 / 截面分片导出 / 立即泵取一轮
curl -X POST "https://navpulse-sync-web.pages.dev/collector/kick" -H "Content-Type: application/json" -H "X-Internal-Token: <TOKEN>" -d '{"kind":"fund_catalog_start"}'
curl -X POST "https://navpulse-sync-web.pages.dev/collector/kick" -H "Content-Type: application/json" -H "X-Internal-Token: <TOKEN>" -d '{"kind":"export_shards"}'
curl -X POST "https://navpulse-sync-web.pages.dev/collector/cron-run" -H "X-Internal-Token: <TOKEN>"

# 查看采集器健康与各源状态（sources_health、last_run_at、队列数、manifest_version）
curl -s "https://navpulse-sync-web.pages.dev/collector/health"
curl -s "https://navpulse-sync-web.pages.dev/collector/status" -H "X-Internal-Token: <TOKEN>"
```

## 3. 批大小、限速间隔与 CPU / wall 预算设计（Workers Free <10ms CPU）

- **单轮泵总预算**：跨不同 `domain` `Promise.all` 并行；同一 `domain` 内部严格串行且每次 `fetch` 前经过 `col_rate` 原子预约令牌 + `setTimeout` 等待（sleep 不计 CPU）。外部域名每轮默认最多执行 2 个已到期 job（`POST /collector/run` 可调，默认建议 2~3），`internal` 域名每轮 3 个；每轮墙钟硬保护 `maxWallMs = 40000ms`（40s，远低于 45s 设计目标）。无事可做时每轮只做 `DISTINCT domain` 索引空集查询立即返回。
- **CPU 预算措施**：截面条目与曲线在 DB 中以已编码好的 JSON 字符串保存，导出分片时用字符串拼接组装数组/对象（省去数千次 `JSON.parse` + `JSON.stringify`）；大文本目录只把 32KB 子串送进正则切片解析；每个 product 曲线最多保留最近 150 个披露点。

| 任务 / 上游 | domain（min_interval） | 每 job 批大小 / 请求次数 | 预期 wall / job | 预期 CPU / job |
|---|---|---|---|---|
| `fund_val_batch` FundValuationLast | `fund_em`（600ms） | ≤400 码（=2 次 200 码/批，常规调度只排 200 码=1 次） | ~0.8~2s | ~1~2ms（200 条 JSON.parse ~0.2ms） |
| `fund_curve` pingzhongdata（优先）+ `lsjz` 兜底 | `fund_em_web`（800ms）/ `fund_em`（600ms） | 单基金 1 次 JS（正则切变量段、非全库循环）或 1 页 lsjz 20 点 | ~1.5s | ~2~4ms |
| `rank_hb_page` 货基排行 `pn=100` `dt=hb&ft=hb&sc=7r` | `fund_em_web`（800ms） | 1 页 = 100 条（实测 `allRecords=962`，10 页覆盖全部货基份额） | ~2.5~4s | ~0.5ms |
| `fund_catalog_start` + `fund_catalog_chunk` | `fund_em_web` 下载一次；解析任务 domain=`internal` 不发 fetch | 原文按 64KB（含 8KB 重叠防跨界截断）存 `col_kv`；每 job 解析 ≤32KB（~700 条入库） | 0.1~0.5s（解析 job） | ~2ms / job（分 ~120 轮后台完成 3.6MB） |
| `icbc_list_page` productList | `icbc`（3000ms） | 1 页 = 50 条，1 次 POST | ~3.5s | ~0.5ms |
| `icbc_nav` getNetValueList | `icbc`（3000ms） | 单代码 `pageSize=300` 1 次 POST（拿 ≤300 点直接够 150 点曲线） | ~3.5s | ~0.8ms |
| `ccb_list_page` NLC165 | `ccb`（2300ms） | `REC_IN_PAGE=20`（严禁 50！）调度器每 job 排 1 页（20 条），手动上限 4 页 | ~2.5s / 页 | ~0.4ms / 页 |
| `ccb_curve` NLCZST + `.txt` | `ccb`（2300ms） | 高优/订阅单产品 1 只/job：必要时先查 1 页列表拿 `marketId/agencyId`；现金拉 `01`+`15` 双序列 txt，净值拉 `09` txt | ~8~15s（1 code/job） | ~2ms |
| `cmb_list_page` finprod `queryProdList` | `cmb`（1250ms） | `pageSize=50`（强制 ≤50），调度器每 job 1 页（50 条），手动上限 4 页 | ~1.5s / 页 | ~1ms / 页 |
| `cmb_curve` cfweb SA / non-SA | `cmb`（1250ms） | 单份额：搜索定位 0~1 次 + SA 最多 3 页（或 non-SA 首页+末页 2 次） | ~4~6s | ~1.5ms |
| `bocwm_curve` getNetWorthByCode | `bocwm`（1500ms） | 单份额 1~3 页（订阅/种子 3 页，普通 2 页） | ~3~5s | ~0.6ms |
| `bocwm_catalog_start/chunk` 静态 HTML | `bocwm`（1500ms）下载；解析 `internal` | 64KB 重叠 KV 切片，每 job 正则解析 ≤32KB HTML | ~0.3s（解析 job） | ~2ms |
| `tencent_quote` / `tencent_kline` | `tencent`（800ms） | 16 ETF 1 次批量行情（GBK 解码）；日K 每 job ≤4 个代码（120 点） | ~1~4s | ~0.5ms |
| 导出 `export_cs_group` | `internal` | 每 job 1 个 part（≤2000 行，keyset `provider_key > ?` 分页），多 part 链式 enqueue | 仅 D1+gzip | ~1~2ms |
| 导出 `export_curves_batch` | `internal` | 每 job 16 个桶（16 个 job 覆盖 0..255 桶，走 `bucket` 索引只读本桶） | 仅 D1+gzip | ~2ms |
| 搜索 `rebuild_search` | `internal` | 行块扫描每 job 4 块×1000 条；char 输出每 job 16 桶（共 4 次）；cp 每 job 60 个前缀文件 | 仅 D1+gzip | ~2~4ms |
| `publish_manifest` | `internal` | 所有分片写完后单独最后 1 次 upsert `pub_shards('manifest.json')` | 仅 D1+gzip | <2ms |

## 4. D1 配额、限速与熔断安全设计

1. **10 万行写 / 500 万行读每日额度保护**：
   - `col_cross_section` 使用 `INSERT ... ON CONFLICT(provider_key) DO UPDATE SET ... WHERE excluded.hash != col_cross_section.hash`，不变行 `changes = 0`（已在 `node:sqlite` 实测断言第二次 upsert `changes === 0`）。
   - `col_curves` 先合并 packedCurve（保留最新 150 点），序列化结果未变化则不写；列表类批量任务只对**已有曲线行**的产品追加新日期点（`SELECT provider_key ... WHERE provider_key IN (...)` 先筛存在，每 80 个参数一批，避开 D1 100 参数上限），全量截面抓取代为更新截面行。
   - 所有全量遍历（截面导出、搜索行块扫描、基金估值目录分块、ICBC 长尾游标）一律使用 `WHERE ... > ? ORDER BY ... ASC LIMIT ?` 键集分页，**绝不使用 OFFSET**。
   - 期货/货基类型识别：`FundValuationLast` 本身不返回基金类型，任务先按 80 个一批查本地 `col_cross_section` 已知 `uk`（由目录 `'货币'` 类型或货基排行/lsjz/pingzhongdata 确认），确保货基 `NAV` 只进 `w` 列、绝不进 `nav`。
2. **域名级限速数学保证**：`col_rate(domain, next_at)` 通过单条原子 `INSERT ... ON CONFLICT DO UPDATE SET next_at = MAX(next_at, excluded.next_at) + interval RETURNING next_at` 预约未来槽位，调用方拿槽位与当前时间差 sleep。即使多个 Cron tick 或并发任务交叉，任意两次对同一域名实际 fetch 发起时间间隔 `>= min_interval`。
3. **熔断与退避（绝不绕过风控）**：
   - HTTP `401 / 403 / 412`、或预期 JSON 却返回 HTML 页、或响应头/正文检出验证码/安全验证/WAF 特征（含 `rankhandler`、`pingzhongdata` 的文本响应）-> 立即在 `col_kv` 写 `circuit:<domain> = now + 2h`，Worker 后续该 domain job 不再发 fetch，直接推迟 `next_run_at` 到熔断到期，`sources_health` 标 `error`。绝不轮换 UA/代理绕过。
   - `429 / 5xx / 超时`（`AbortSignal.timeout(12000)`；排行/长 txt 15000~18000ms）-> 域名间隔倍率 `rate_mult:<domain>` ×2（上限 ×4，30 分钟后恢复），job 指数退避 `30s * 2^attempts`（上限 30min），attempts ≥8 停止重试防止队列卡死。
4. **缩水保护**：发布每组分片前先查该组总数，若 `total < prevManifest.cross_section[group].count * 0.85`（含 `total=0`）则**不覆盖任何 `cs/<group>.*.json`**，manifest 沿用上一版 `count/hash/parts/as_of`，并在 `sources_health` 标 `stale` 及说明，其他健康组照常更新。
5. **`syn_code_requests` 安全协作**：只执行 `SELECT code, provider_hint, request_count, last_seen_at ... WHERE resolved_at IS NULL ORDER BY request_count DESC, last_seen_at DESC LIMIT n` 与按主键 `UPDATE syn_code_requests SET resolved_at = ? WHERE code = ? AND provider_hint = ?`。路由优先显式 `provider_hint` -> 6 位纯数字走基金 -> `col_cross_section` 已知 `code_lower` 索引命中 -> 含 `provider:` 前缀解析；纯字母且无法确认来源时标 `resolved_at = 'needs_hint'`，绝不瞎猜成中银。`resolved_at` 时间戳在**曲线实际拉取成功落库后**才写入；表尚未被同步服务端创建时捕获异常不阻塞调度。
6. **初始精选标的非收益排行合规**：种子池为固定代码清单（思雨 5、姐姐 4、公开代表池与固定 16 宽基/行业 ETF），不按收益率排行前 N 自动选品进曲线；货基排行 `rank_hb` 仅用于更新官方万份收益与 7 日年化截面字段。

## 5. 本地离线测试

Node 22（内置 `node:test` 与 `node:sqlite`，离线运行，无需 Cloudflare 账号）：

```bash
cd <worktree 根目录>
node --test collector-worker/tests/*.test.mjs
```

测试覆盖：SM4 国标向量及与 Python `app.providers.sm4` 交叉固化的 4 组向量（含中文 UTF-8）、各上游真实结构 fixture 解析、13 列与 packedCurve 编码-解码往返精度断言、FNV-1a `bucketOf` 一致性、500 条合成数据的行块/char/cp 导出与客户端倒排搜索召回模拟、3,500 条截面（2,500 funds 跨 2 part）+200 条曲线跨多轮泵导出的完整分片读回校验、不变行 `changes===0`、BLOB `ArrayBuffer` 绑定与 gzip 解压及 sha256 校验、原子限速槽位间隔数学断言、412 熔断后停止 fetch 与 `sources_health.error`、<85% 缩水保护沿用旧版分片、bootstrap/HTTP 管理端点/`syn_code_requests` 路由与完成回写、基金目录跨 KV 切片断点链式解析完整性。

## 6. 部署后需实机冒烟确认的事项

1. **ICBC 在 Workers 边缘的旧版 TLS**：本机 Node `fetch` 直连工行 `getNetValueList` 因旧版 TLS 报 `fetch failed`（本机 curl/Python 需 `SSL_OP_LEGACY_SERVER_CONNECT`），主控 Pages 边缘已实测 200，但需部署后在 CF Worker 边缘用 `/collector/run` 确认 `icbc` 任务成功率与 `sources_health.icbc.status`。
2. **CMB `pastPerf` 与 `7007` 现金口径**：`zprfTyp` 枚举已按任务给定映射（`A` 近1月、`B` 近3月、`D` 近1年、`G` 近1周取 `znavYld`，`-100.00` 置 null；实测样本还出现 `J`/`F` 等其它区间代码未放入 `ex` 固定 7 槽）。`7007` 等现金产品经 SA `rhtAmt>0` 确认后才写 `uk='income'` 与 `w/y7`（列表保守 `uk='nav'`，若 SA 拉不到曲线需实机确认 `7007` 详情字段口径）。
3. **腾讯行情 `qt.gtimg.cn` 在 CF 边缘可达性**：CF 边缘部分 IP 段访问腾讯行情可能超时或被拦；代码已做 800ms 限速 + 独立 `tencent` 熔断 + `sources_health.tencent = degraded`，不阻塞其他源。部署后看 `/collector/status` 中 `tencent` 状态即可确认；`pingzhongdata`（约 470KB/只 JS）在 CF 边缘返回耗时也需观察（目前 timeout 15s）。
4. **`syn_code_requests` 表存在性**：该表由同步服务端创建；若采集 Worker 先于同步服务上线，首轮轮询捕获缺表异常并跳过，建表后自动开始消费。
