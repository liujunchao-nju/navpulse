# NavPulse v2 公开行情分片、曲线编码与倒排搜索索引契约（冻结）

本契约连接「Cloudflare 采集 Worker（写）」与「Pages Function `/shards/*` 分发（读）」及「前端 `src/data/marketStore.js`（消费）」。

## 0. 存储位置与二进制安全红线
- D1 数据库：`navpulse-sync-v2`（`database_id = f8a24e26-7590-42bb-b265-814b2c56e93e`），绑定名统一 `SYNC_DB`。
- 分片表（由采集 Worker 的 `schema.sql` 建表，`IF NOT EXISTS`）：
  `CREATE TABLE IF NOT EXISTS pub_shards (path TEXT PRIMARY KEY, bytes BLOB NOT NULL, sha256 TEXT NOT NULL, byte_len INTEGER NOT NULL, updated_at TEXT NOT NULL);`
- **`pub_shards.bytes` 存 gzip 压缩后的字节**。所有路径指向的文件解压后均为 UTF-8 JSON。
- **D1 BLOB 写入**：必须先 `const ab = u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)` 得到裸 `ArrayBuffer` 再 `.bind(ab)`（禁止直接 bind 子视图 TypedArray，已知部分 workerd 版本会误转成文本）。
- **D1 BLOB 读取**：返回值可能是 `ArrayBuffer`、`TypedArray` 或普通数字数组 `Array<number>`，读取辅助函数必须三者都兼容转成 `ArrayBuffer` 返回。
- 采集 Worker 自有状态表一律用 `col_` 前缀（如 `col_kv`, `col_jobs`, `col_curves`, `col_cross_section`），**绝不建/改/删 `syn_` 开头的表**（`syn_` 属于同步服务端），但只读 `syn_code_requests` 与调用其字段（`code`, `provider_hint`, `request_count`, `last_seen_at`, `resolved_at`）实现订阅代码回填优先级。

## 1. 分发 URL 与响应头
- 主数据基础地址：`https://navpulse-sync-web.pages.dev/shards/`（Pages Function 从 `env.SYNC_DB` 的 `pub_shards` 按 `path` 读取并输出）。
- 请求 `GET /shards/<path>`（`path` 不带前导斜杠）：
  - 响应头：`Content-Type: application/json; charset=utf-8`、`Content-Encoding: gzip`、`Access-Control-Allow-Origin: *`、`Cache-Control: public, max-age=60`（`path === 'manifest.json'`）或 `public, max-age=600`（其他分片，由 `sha256` 内容哈希标识）。
  - `ETag: "<sha256>"`；若请求头 `If-None-Match` 匹配则返回 `304`（无 body）。找不到返回 `404` JSON。
  - Pages Function 用 `caches.default` 做边缘缓存加速（命中缓存直接返回），miss 才查 D1（1 行读取）。
- 同源兜底：GitHub Pages 也会镜像一份核心/全量分片到 `./data/shards/`，前端按 `主数据基础地址` 失败后自动回退同源 `./data/shards/`。

## 2. `manifest.json`（解压后 JSON）
```json
{
  "schema": 2,
  "version": "20270101-210500-abcd1234",
  "generated_at": "2027-01-01 21:05:00",
  "generated_tz": "Asia/Shanghai",
  "cross_section": {
    "funds": { "count": 29000, "hash": "...", "parts": ["cs/funds.0.json", "cs/funds.1.json"], "as_of": "2026-12-31" },
    "ccb": { "count": 8000, "hash": "...", "parts": ["cs/ccb.0.json"], "as_of": "2026-12-31" },
    "cmb": { "count": 2590, "hash": "...", "parts": ["cs/cmb.0.json"], "as_of": "2026-12-29" },
    "icbc": { "count": 11000, "hash": "...", "parts": ["cs/icbc.0.json"], "as_of": "2026-12-30" },
    "bocwm": { "count": 6272, "hash": "...", "parts": ["cs/bocwm.0.json"], "as_of": "2026-12-29" },
    "etfs": { "count": 16, "hash": "...", "parts": ["cs/etfs.0.json"], "as_of": "2026-12-31" }
  },
  "search_index": { "hash": "sha256hex-of-whole-index-manifest", "count": 120000, "block_size": 1000, "char_buckets": 64 },
  "curve_buckets": { "count": 256, "hashes": { "0": "hash-of-bucket-0-or-null-if-empty", "12": "..." } },
  "aliases": { "hash": "sha256hex" },
  "sources_health": [ { "provider": "icbc", "status": "ok|degraded|error|stale", "as_of": "2026-12-30", "count": 11257, "checked_at": "...", "message": "..." } ],
  "stats": { "cross_section_total": 120000, "curve_total": 5000 }
}
```
- `curve_buckets.hashes` 对 0..255 的每个整数桶给 `hash`（空桶给 `null`），客户端按需只下载持有/自选产品所在桶和哈希变化的桶。桶文件路径固定 `curves/<bucket>.json`。
- `cross_section` 中某组如果数量为 0（暂未抓到），`parts` 为 `[]` 且 `hash` 为 `""`；若本轮某源抓取数量 < 上次成功数量的 85% 且非空源数量缩减非预期，采集器必须沿用上次该源分片并在 `sources_health` 标 `stale` 及说明，不发布缩水新分片。

## 3. 截面条目编码（`cs/<group>.<idx>.json` 与 `search/rows/<blockStart>.json` 内每条目格式完全一致）
每个文件解压后是数组，元素是**定长 13 列数组**（顺序固定）：
`[key, code, name, mgr, uk, nd, nav, w, y7, rk, st, src, ex]`
| 下标 | 字段 | 类型与含义 |
|---|---|---|
| 0 | key | `provider_key` 字符串，如 `fund:000001`、`icbc:21GS2637`、`ccb:AF...`、`cmb:100608A`、`bocwm:LXTT54A`、`tencent:sh510300` |
| 1 | code | 份额/基金/行情代码字符串（如 `000001`、`120034GH`） |
| 2 | name | 产品简称（非空字符串） |
| 3 | mgr | 管理人简称（如 `建信理财`、`信银理财`、`招银理财`、`工银理财`、`华夏基金`；基金可用基金公司或简称） |
| 4 | uk | `'nav'`（净值型）/ `'income'`（万份收益型）/ `'market'`（场内行情价） |
| 5 | nd | 最新净值/万份收益归属日 `'YYYY-MM-DD'`，无归属日（纯目录）为 `''` |
| 6 | nav | 单位净值数值或 `null`（`uk==='income'` 时这里放 `null` 或 1，**绝不能把万份收益放进 nav**） |
| 7 | w | 每万份收益数值（元，如 `0.3681`）或 `null` |
| 8 | y7 | 七日年化百分数数值（如 `1.32` 表示 `1.32%`）或 `null` |
| 9 | rk | 风险等级字符串（`'R1'`..`'R5'` 或 `''`） |
| 10 | st | 开放状态：`'open'`（当前可购/开放中）/ `'unopen'`（未开放/封闭或持有期未满）/ `'closed'`（已终止清盘）/ `'unknown'` |
| 11 | src | 来源标识：`'fund' | 'icbc' | 'ccb' | 'cmb' | 'bocwm' | 'tencent'`（与 `provider_key` 冒号前前缀一致，`fund` 即基金前缀） |
| 12 | ex | 可选扩展数组 `[regCodeOrNull, termOrNull, minBuyOrNull, ret1mOrNull, ret3mOrNull, ret1yOrNull, ret7dOrNull]`（没有给 `null`，ret 均为百分数数值）或 `null` |

- 每个截面分片文件 `cs/<group>.<idx>.json` 最多 2,000 条（gz 后一般 20~60KB）。同一文件内按 `provider_key` 字典序排序。

## 4. 曲线桶编码（`curves/<bucket>.json`）
- 桶计算 `bucketOf(providerKey)`：FNV-1a 32 位哈希模 256。精确算法（JS）：
  ```js
  function bucketOf(key) { let h = 2166136261 >>> 0; for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h % 256; }
  ```
- 文件 JSON：对象映射 `{ [provider_key]: packedCurve }`，只包含属于该桶且有曲线的 `provider_key`（数量可为 0 则文件 `{}`）。
- `packedCurve` 结构：`{ t: 'nav'|'income'|'market', d0: 'YYYY-MM-DD', rows: [ [dayOffsetInt, valInt, extraIntOrNull, y7IntOrNull], ... ] }`
  - `d0` 为该序列**第一个点的日期**；`dayOffsetInt` 为每个点日期减 `d0` 的整数天数（升序排列）。
  - `t` 为 `'nav'` 或 `'market'`：`valInt = Math.round(unit_nav * 100000)`（精度 0.00001），`extraIntOrNull = (change_pct != null ? Math.round(change_pct * 100) : null)`（日增长率百分数 ×100，如 `0.19%` 记为 `19`，分红复权口径）；`y7` 位给 `null`。
  - `t` 为 `'income'`：`valInt = Math.round(wanshou * 10000)`（万份收益精度 0.0001 元），`extraIntOrNull = null`，`y7IntOrNull = (yield7d_pct != null ? Math.round(yield7d_pct * 10000) : null)`（7日年化精度 0.0001 个百分点）。
- 曲线允许保留上游节假日预披露的晚于今日归属日的点（前端与核心按 `anchor` 过滤并单列预披露标记）。每个产品最多保留最近 150 个披露点（足够覆盖 90 个交易日 + 缓冲）。

## 5. 倒排搜索索引分片（客户端按需只下载几个小分片完成任意子串搜索）
全局排序基础：所有已纳入 `col_cross_section` 的条目按 `provider_key` 字符串升序排序后分配整数 `id = 0, 1, ..., N-1`（N 为条目总数，写入 manifest `search_index.count`）。行块大小固定 `block_size = 1000`。

1. **行块文件 `search/rows/<blockStart>.json`**（`blockStart` 为 `0, 1000, 2000...`）：解压为数组，第 `i` 个元素即全局 `id = blockStart + i` 对应的**第 3 节 13 列截面条目**（最后一块不足 1000 条按实际数量）。所以一旦客户端拿到匹配 id 所在的行块，就直接拿到了名称、最新净值、万份收益、归属日、管理人、风险、开放状态，无需再发请求！
2. **中文字符倒排分片 `search/char/<bucket>.json`**（`bucket` 为 `0..63`，`bucket = char.codePointAt(0) % 64`）：
   - 对每个在任意产品 `name` 中出现的“非 ASCII 字母数字且非空白”的字符 `c`（含中文汉字、括号 `（` 等；括号建议跳过只索引汉字与中英文字母以外的实义字符，具体规则：`!/[\dA-Za-z\s\(\)（）\-\.,\:\;]/`），收集所有 `name.includes(c)` 的条目 id 升序数组。
   - 文件 JSON 为对象 `{ [char]: [id1, id2, ...] }`，只包含 `codePointAt(0) % 64 === bucket` 的字符。id 数组升序排列。
   - 查询含中文/非 ASCII 字符时（如 `'成长'`、`'招睿添'`、`'现金'`）：取查询去重后的非 ASCII 字符，按各自 `codePointAt(0)%64` 分组下载对应分片，分别取各字符的 id 列表在内存做**交集**（可用 Set），对交集得到的 id（最多取前 3,000 个做二次精确校验）下载其所在 `search/rows/<blockStart>.json`（只下载候选 id 涉及的 block，通常 1~4 个块），然后在块内对 `item[2]`（name）用 `name.includes(原查询字符串)` 做精确子串过滤（`q.toLowerCase()` 与 `item[2].toLowerCase()` 比较），再按相关性排序（名称以 q 开头优先 > name 短者优先 > 有归属日新鲜者优先）截取 `limit`。若交集 id 超过 5,000（超宽字符如单独搜 `'银'`），提示用户多输入一个字或代码，只对前 5,000 个候选做过滤并给 `hint` 说明。
3. **代码前缀倒排分片**：
   - 对查询 `q` 以 ASCII 字母或数字开头（如 `'0000'`、`'1200'`、`'WFDY'`、`'AF26'`、`'510'`）：
     - 若 `q.length >= 2`：前缀键 `p2 = q.slice(0, 2).toLowerCase()`，下载 `search/cp/<p2>.json`（内容为所有 `code.toLowerCase().startsWith(p2)` 的条目 id 升序数组；无匹配该分片内容为空数组 `[]`，若 manifest 标记 `missing` 返回 404 客户端按空处理）。取其中前 4,000 个 id 下载其所在 `search/rows/<block>` 行块，过滤 `item[1].toLowerCase().includes(q.toLowerCase()) || item[0].toLowerCase().includes(q.toLowerCase()) || item[2].toLowerCase().includes(q.toLowerCase())`（同时兼容用户输完整 `provider_key` 如 `icbc:21GS2637` 的情况：若 `q` 含 `:` 则先直接按 `provider_key` 精确匹配或提取冒号后部分走代码搜索）。精确等于代码的排最前。
     - 若 `q.length === 1`：为避免一次拉太大 posting，客户端直接搜索已缓存行块 + 返回提示“再输入 1 位代码即可精准定位”，不强拉 1 字符全量 posting（也可以下载 `search/c1/<ch>.json` 若采集器选择生成；契约不要求生成 `c1`）。
4. **别名文件 `aliases.json`**：JSON 对象 `{ [ALIAS_CODE_UPPER]: canonicalProviderKey }`，如 `{ "WFDY1D1A01": "icbc:WFDY1D1A" }`（只放经过验证的映射，不放猜测截断）。客户端任何搜索与导入先查 `aliases` 精确命中别名表（直接生成 `icbc:WFDY1D1A` 候选并提示已匹配），别名命中优先级最高。
5. **缓存一致性**：客户端按 `manifest.search_index.hash` 缓存行块/字符/前缀分片到 IndexedDB；只要 `search_index.hash` 没变就直接读缓存不重复下载（搜索响应拦截器或 SW 也可缓存，客户端自身缓存兜底保证跨域稳定）。

## 6. 初始精选曲线池（中性非收益排名）
采集器初始内置少量中性代表标的（用于首页演示和 immediately 有曲线的标的，严禁按收益率排行前 N 自动选品）：
- 货币/现金代表：基金 `000198`（余额宝天弘）、`004121`；工行 `20G2901B`；中银 `LXTT54A`；招行 `7007`；建行 `JXFXZDCY30D070302` 与公开池既有代表性代码（保持与当前线上用户自选的 5 只产品曲线覆盖：`icbc:120034GH`、`icbc:132091N`、`icbc:21GS2637`、`icbc:21GS2638`、`icbc:WFDY1D1A`；姐姐的 4 只：`ccb:JXJXZDCY7D0529065`、`ccb:AF263548B00000000`、`ccb:JXRX3MGSL26051402`、`ccb:BKBC00GS260915024`）。
- 宽基 ETF 代表：`510300`（沪深300ETF华泰柏瑞）、`510500`（中证500ETF南方）、`588000`（科创50ETF华夏）、`513100`（纳指ETF国泰）、`518880`（黄金ETF华安）等 16 只常用宽基/行业 ETF（固定清单，非收益排序）。

以上用户的公开产品代码必须保证初始就在 `col_curves` 有曲线（至少 60~120 个披露点）并在 `col_cross_section` 有截面，保证老用户已导入的持仓上线即更新、不断档。
