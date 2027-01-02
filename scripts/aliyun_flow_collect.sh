#!/usr/bin/env bash
# NavPulse 阿里云云效 Flow（北京/杭州 1C 免费公共集群）国内 IP 单源热切换补采脚本
# 用途：当某家银行（如 bocwm/ccb/icbc/cmb）封锁 GitHub Actions 海外 IP 时，
#       在阿里云云效 1C 国内机房单独补采该源，并在合并发布前重新核对最新底账版本防止并发覆盖。
#
# 必需环境变量（在阿里云云效流水线变量中配置为机密）：
#   GH_TOKEN               GitHub PAT（仅需本仓库 contents:write，用于读写 Release market-state）
#   CF_PAGES_MARKET_TOKEN  Cloudflare Pages 最小权限 Token（仅 Account -> Cloudflare Pages: Edit）
#   CLOUDFLARE_ACCOUNT_ID  Cloudflare Account ID
# 可选环境变量：
#   TARGET_SOURCES         逗号分隔源名（仅允许 funds,ccb,icbc,cmb,bocwm,etfs），默认 bocwm
#   BACKFILL_LIMIT         单轮曲线抓取上限，默认 600
#   SOFT_BUDGET_MIN        软预算分钟数，默认 25
#   SYNC_API_BASE          订阅队列读取地址（可选，默认 https://navpulse-sync-web.pages.dev）
#   COLLECTOR_ADMIN_TOKEN  订阅队列管理令牌（可选）
#   PUSH_NOTIFY_SECRET     发布后触发 Web Push 回调密钥（可选）

set -euo pipefail

REPO="${GITHUB_REPOSITORY:-liujunchao-nju/navpulse}"
TARGET_SOURCES="${TARGET_SOURCES:-bocwm}"
BACKFILL_LIMIT="${BACKFILL_LIMIT:-600}"
SOFT_BUDGET_MIN="${SOFT_BUDGET_MIN:-25}"
export MARKET_NOTIFY_URL="${MARKET_NOTIFY_URL:-https://navpulse-sync-web.pages.dev/internal/market-notify}"
export SYNC_API_BASE="${SYNC_API_BASE:-https://navpulse-sync-web.pages.dev}"

# 0. 前置校验必需凭据与源名白名单
for req in GH_TOKEN CF_PAGES_MARKET_TOKEN CLOUDFLARE_ACCOUNT_ID; do
  if [ -z "${!req:-}" ]; then
    echo "[aliyun-flow] ERROR: missing required env ${req}" >&2
    exit 1
  fi
done
node -e '
  const allowed = new Set(["funds","ccb","icbc","cmb","bocwm","etfs"]);
  const srcs = String(process.env.TARGET_SOURCES || "").split(",").map(s => s.trim()).filter(Boolean);
  if (!srcs.length || srcs.some(s => !allowed.has(s))) {
    console.error("[aliyun-flow] ERROR: invalid TARGET_SOURCES=" + process.env.TARGET_SOURCES);
    process.exit(1);
  }
' TARGET_SOURCES="${TARGET_SOURCES}"

# 使用独立临时工作目录，杜绝残留旧分片污染合并
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/navpulse-aliyun-XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT
mkdir -p "${WORK_DIR}/state_dl" "${WORK_DIR}/market_state" "${WORK_DIR}/lane_parts" "${WORK_DIR}/market_out"

echo "[aliyun-flow] repo=${REPO} sources=${TARGET_SOURCES} limit=${BACKFILL_LIMIT} budget=${SOFT_BUDGET_MIN}m"

# 1. 下载最新历史底账并记录采集前版本
gh release download market-state -R "${REPO}" --pattern state-latest.tar.gz --dir "${WORK_DIR}/state_dl" --clobber
tar -xzf "${WORK_DIR}/state_dl/state-latest.tar.gz" -C "${WORK_DIR}/market_state"
VER_BEFORE="$(node -e 'const fs=require("node:fs"); const p=process.argv[1]; console.log(fs.existsSync(p)?JSON.parse(fs.readFileSync(p,"utf8")).version||"":"")' "${WORK_DIR}/market_state/manifest.json")"

# 2. 仅在国内 IP 采集指定单源
node scripts/gha_market_collect.mjs \
  --mode=collect \
  --lane=0/1 \
  --sources="${TARGET_SOURCES}" \
  --state-dir="${WORK_DIR}/market_state" \
  --out-part="${WORK_DIR}/lane_parts/part-0.json" \
  --max-curves-per-run="${BACKFILL_LIMIT}" \
  --soft-budget-min="${SOFT_BUDGET_MIN}"

# 2.5 校验本轮目标源确实产出了非错误结果（禁止空采/报错后覆盖发布）
node -e '
  const fs = require("node:fs");
  const part = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const map = { funds: "fund", ccb: "ccb", icbc: "icbc", cmb: "cmb", bocwm: "bocwm", etfs: "tencent" };
  const srcs = String(process.argv[2] || "").split(",").map(s => s.trim()).filter(Boolean);
  for (const s of srcs) {
    const prov = map[s];
    const h = part.sources_health && part.sources_health[prov];
    if (!h || h.status === "error") {
      console.error("[aliyun-flow] ABORT: target source failed or produced no health entry:", s, h);
      process.exit(1);
    }
  }
' "${WORK_DIR}/lane_parts/part-0.json" "${TARGET_SOURCES}"

# 3. 合并前重新拉取最新 market-state，防止采集期间 GitHub Actions 主轮已发布新版被旧底账覆盖
rm -rf "${WORK_DIR}/state_dl_latest" "${WORK_DIR}/market_state_latest"
mkdir -p "${WORK_DIR}/state_dl_latest" "${WORK_DIR}/market_state_latest"
gh release download market-state -R "${REPO}" --pattern state-latest.tar.gz --dir "${WORK_DIR}/state_dl_latest" --clobber
cp "${WORK_DIR}/state_dl_latest/state-latest.tar.gz" "${WORK_DIR}/state_dl_latest/state-prev.tar.gz"
tar -xzf "${WORK_DIR}/state_dl_latest/state-latest.tar.gz" -C "${WORK_DIR}/market_state_latest"
VER_LATEST="$(node -e 'const fs=require("node:fs"); const p=process.argv[1]; console.log(fs.existsSync(p)?JSON.parse(fs.readFileSync(p,"utf8")).version||"":"")' "${WORK_DIR}/market_state_latest/manifest.json")"
echo "[aliyun-flow] state version before=${VER_BEFORE} latest=${VER_LATEST}"

node scripts/gha_market_collect.mjs \
  --mode=merge \
  --parts-dir="${WORK_DIR}/lane_parts" \
  --state-dir="${WORK_DIR}/market_state_latest" \
  --out-dir="${WORK_DIR}/market_out" \
  --prev-manifest=https://navpulse-market.pages.dev/manifest.json

# 4. 先确保备份包上传成功，再上传新版底账并部署纯静态 Cloudflare Pages
tar -czf "${WORK_DIR}/state-latest.tar.gz" -C "${WORK_DIR}/market_state_latest" .
gh release upload market-state "${WORK_DIR}/state_dl_latest/state-prev.tar.gz" -R "${REPO}" --clobber
gh release upload market-state "${WORK_DIR}/state-latest.tar.gz" -R "${REPO}" --clobber

CLOUDFLARE_API_TOKEN="${CF_PAGES_MARKET_TOKEN}" \
  npx --yes wrangler@4 pages deploy "${WORK_DIR}/market_out" --project-name=navpulse-market --branch=main --commit-dirty=true

# 5. 可选触发 Web Push 回调
if [ -n "${PUSH_NOTIFY_SECRET:-}" ]; then
  node -e '
    const fs = require("node:fs");
    const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    fetch(process.env.MARKET_NOTIFY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Push-Notify-Secret": process.env.PUSH_NOTIFY_SECRET,
        "Authorization": "Bearer " + process.env.PUSH_NOTIFY_SECRET,
      },
      body: JSON.stringify({ version: m.version, generated_at: m.generated_at, shard_base: m.shard_base || "", source: "aliyun-flow" }),
      signal: AbortSignal.timeout(20000),
    }).then((r) => console.log("[aliyun-flow] notify status=" + r.status)).catch((e) => console.warn(e.message));
  ' "${WORK_DIR}/market_out/manifest.json"
fi

echo "[aliyun-flow] done!"
