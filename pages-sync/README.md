# NavPulse 多端同步中继（Cloudflare Pages Functions + KV 版）

> 为什么不用 `workers.dev`：`*.workers.dev` 域名在国内大量网络被 DNS 污染（解析到假 IP）直连超时；
> `*.pages.dev` 使用的是 Cloudflare Pages 同一批边缘节点且国内多数网络可直达，所以同步中继同时提供 Pages 版本。
> 两者协议完全一致（`GET /health`、`GET/PUT /v/<vaultId>`，`base_rev` 冲突返回 409），共用同一个 KV 命名空间。

## 本仓库已部署的正式地址

`https://navpulse-sync-web.pages.dev`（前端「4. 多端自动同步」已默认预填该地址，三台设备只需填同一个自设口令）

## 重新部署方法

```bash
cd pages-sync
npx wrangler pages deploy public --project-name navpulse-sync-web --branch main
```

`wrangler.toml` 已绑定 KV 命名空间 `VAULT`（id `15b0ad9e39b842338ae6cb4a1091fe13`，与 `sync-worker/` 共用）。
当前项目 `navpulse-sync-web` 已创建并在账号 `ljc2816408380@gmail.com` 下，重新部署无需再创建项目。

## 安全边界

- 服务端只保存客户端 AES-GCM-256 加密后的密文信封（`{v:1, salt, iv, ct}`），校验信封结构并限制单文档 ≤ 512KB；
- 服务端不保存明文口令，`vaultId` 为口令 SHA-256 哈希前 16 字节，不可逆推；
- CORS 允许任意来源（内容已端到端加密）；KV 为最终一致存储，客户端采用“先拉取合并、再带 base_rev 乐观锁写入，409 则重新合并重试”，个人三端场景足够可靠。
