# 阿里云云效 Flow（1C 免费国内集群）单源热切换操作手册

## 适用场景

当 `NavPulse 数据源巡检告警` 提示某家国内银行（例如 `bocwm`、`ccb`、`icbc`、`cmb`）连续多日无净值更新，且排查日志确认属于 **GitHub Actions 海外机房 IP 被银行 WAF 拦截**时，可启用本逃生舱方案：

- **只把被封的那一家银行**切到阿里云北京/杭州 **1C 公共构建集群**（原生国内 IP）；
- 其余正常数据源继续留在 GitHub Actions，**同一套代码零改动，直接复用同一个 `market-state` 底账与 `navpulse-market.pages.dev` 静态主站**。

## 费用与防扣费红线

- 阿里云云效 DevOps Flow 基础版（中心版）：**0 元/年，每月赠送 3,000 核分**。
- 选 **1C 公共集群** = **3,000 分钟/月（平均每天 100 分钟）**；单源补采通常 5~15 分钟/天，仅占用约 **5%~15%**。
- **务必确认不要开启「超额按量付费」**：未开按量时，免费额度用尽会自动硬停，**绝不扣费**。

## 5 分钟启用步骤

1. 登录阿里云云效 Flow（`https://flow.aliyun.com/`），新建一条空流水线，代码源绑定 GitHub 仓库 `liujunchao-nju/navpulse`（分支 `main`）。
2. 运行集群选择 **北京或杭州 1C 公共集群**，Node.js 环境选 **Node 22**（如镜像无 `gh` CLI，可在脚本开头加一行安装 `gh` 或用官方 tar 包解压到 `/usr/local/bin`）。
3. 在流水线「变量与缓存」里配置以下机密变量（与 GitHub Secrets 含义完全一致）：
   - `GH_TOKEN`：仅限本仓库 `Contents: Read and write` 的 Fine-grained PAT
   - `CF_PAGES_MARKET_TOKEN`：仅限 `Account -> Cloudflare Pages: Edit` 的最小权限 Token
   - `CLOUDFLARE_ACCOUNT_ID`：Cloudflare Account ID
   - `TARGET_SOURCES`：填被拦的那一家源名，如 `bocwm` 或 `ccb`
   - `SYNC_API_BASE` / `COLLECTOR_ADMIN_TOKEN`（可选）：读取并回执按需订阅队列（若未填仅跳过期订阅，不影响常规补采）
   - `PUSH_NOTIFY_SECRET`（可选）：触发 Web Push 通知
4. 执行命令直接填：
   ```bash
   bash scripts/aliyun_flow_collect.sh
   ```
5. 触发方式选择「定时触发」：建议设为北京时间 **22:45**（彻底避开 GitHub Actions 21:37 主轮 45 分钟窗口，且脚本合并前会自动重新拉取最新底账防并发覆盖）。
6. 切完后，可选择在 GitHub Actions `.github/workflows/market-collect.yml` 的默认 `SOURCES` 里去掉该源，或保留让其自动容错降级。
