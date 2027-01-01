# NavPulse 多端自动同步中继（Cloudflare Worker + KV）

**零知识设计**：账本在你的浏览器里先用同步口令派生密钥（PBKDF2 21 万次 + AES-GCM 256）加密后才上传，
云端只保存一串密文。`vaultId` 是口令的 SHA-256 哈希前 16 字节（不可逆，无法反推口令）。
本服务不需要数据库、不需要账号体系，免费额度（KV 每天 10 万次读 / 1000 次写 / 1GB 存储）对个人三端绰绰有余。

## 一次性部署（约 2 分钟）

```bash
cd sync-worker
npx wrangler login                                  # 浏览器点一次“允许”
npx wrangler kv namespace create VAULT              # 复制输出的 id
# 把 id 填进 wrangler.toml 的 REPLACE_WITH_KV_NAMESPACE_ID
npx wrangler deploy
```

部署成功后会得到一个地址：`https://navpulse-sync.<你的子域>.workers.dev`。
把这个地址和你的同步口令填到网页 →「备份 / 装到手机」→「多端同步」里，三台设备（电脑 / iPad / 小米手机）都填同一地址同一口令即可。

## 也可以交给 GitHub Actions 自动部署

在仓库 Settings → Secrets and variables → Actions 配置：

- `CLOUDFLARE_API_TOKEN`：Cloudflare 控制台 → My Profile → API Tokens → Create Token → 模板 "Edit Cloudflare Workers"
- `CLOUDFLARE_ACCOUNT_ID`：Cloudflare 控制台首页右侧 Account ID
- `CLOUDFLARE_KV_NAMESPACE_ID`：执行过 `npx wrangler kv namespace create VAULT` 后得到的 id

然后在 Actions 页手动运行一次 `Deploy sync worker` 工作流即可。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查 |
| GET | `/v/<vaultId>` | 取密文文档 `{rev, updated_at, doc}`，无则 404 |
| PUT | `/v/<vaultId>` | 写密文文档 `{base_rev?, doc}`；`base_rev` 与当前 `rev` 不一致返回 `409 {rev, doc}`，客户端合并后重试 |

## 安全与限制

- 单文档上限 512KB（账本密文通常 2~20KB）；KV 为最终一致存储，三端编辑有秒级~分钟级延迟，客户端每次先拉取合并再写入，冲突会重试/提示，不静默覆盖。
- 本仓库不收集任何访问统计；如欲自建替换，任意兼容上述 3 个接口的 KV 服务均可直接使用（前端可插拔）。
