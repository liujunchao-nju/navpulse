/**
 * NavPulse 端到端加密多端同步中继 —— Cloudflare Pages Functions 统一入口
 * 新增：v2 D1 操作日志同步（/v2/...）、公开代码订阅回填队列（/api/subscribe-*）、
 *       公开数据分片分发（/shards/...）、Web Push API（/api/push/...）、采集器服务绑定转发（/collector-api/...）。
 * 向后兼容：原样保留 GET /health、GET /api/health、GET|PUT /v/<vaultId>（及 /api/v/<vaultId>）的 KV 行为。
 */

import { serveShard } from "../lib/shardsBridge.js";
import { handlePushApi, runStaticMarketNotify } from "../lib/pushApi.js";
import { handleV2Api, optionsResponse, jsonResponse as v2Json } from "../lib/v2Api.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,PUT,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
};
const MAX_DOC_BYTES = 512 * 1024;

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS_HEADERS),
  });
}

function timingSafeEqualStr(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

export async function onRequest(context) {
  const request = context.request;
  const env = context.env || {};

  if (request.method === "OPTIONS") return optionsResponse();

  const url = new URL(request.url);
  const pathname = url.pathname;

  if (pathname === "/shards" || pathname.startsWith("/shards/")) {
    return await serveShard(
      request,
      env,
      { waitUntil: context.waitUntil ? context.waitUntil.bind(context) : undefined },
      pathname.replace(/^\/shards\/?/, "")
    );
  }

  if (pathname === "/api/push" || pathname.startsWith("/api/push/")) {
    return await handlePushApi(request, env);
  }

  if (pathname === "/internal/market-notify") {
    if (request.method !== "POST") return v2Json({ ok: false, error: "method_not_allowed" }, 405);
    const expected = env.PUSH_NOTIFY_SECRET || env.COLLECTOR_ADMIN_TOKEN || "";
    if (!expected) return v2Json({ ok: false, error: "notify_secret_not_configured" }, 503);
    const authHdr = request.headers.get("Authorization") || "";
    const bearer = authHdr.startsWith("Bearer ") ? authHdr.slice(7).trim() : "";
    const got = bearer || request.headers.get("X-Admin-Token") || "";
    if (!timingSafeEqualStr(expected, got)) {
      return v2Json({ ok: false, error: "forbidden" }, 403);
    }
    let body = {};
    try { body = await request.json(); } catch (_e) {}
    const res = await runStaticMarketNotify(env, { digestUrl: body && body.digest_url, allowD1Fallback: false });
    return v2Json({ ok: true, result: res }, 200);
  }

  if (pathname === "/collector-api" || pathname.startsWith("/collector-api/")) {
    if (!env.COLLECTOR) {
      return v2Json({ error: "collector_not_bound", message: "未绑定采集器服务 COLLECTOR" }, 503);
    }
    const subPath = pathname.slice("/collector-api".length).replace(/\/+$/, "") || "/";
    // 公开仅放行只读健康/状态查询；触发任务与手动运行必须携带管理员令牌，防止公网滥用额度
    const publicReadPaths = new Set(["/health", "/collector/health", "/status", "/collector/status"]);
    const isPublicRead = request.method === "GET" && publicReadPaths.has(subPath);
    if (!isPublicRead) {
      const expectedAdmin = env.COLLECTOR_ADMIN_TOKEN || "";
      const gotAdmin = request.headers.get("X-Admin-Token") || "";
      if (!expectedAdmin) {
        return v2Json({ ok: false, error: "admin_not_configured" }, 503);
      }
      if (!timingSafeEqualStr(expectedAdmin, gotAdmin)) {
        return v2Json({ ok: false, error: "forbidden" }, 403);
      }
    }
    const targetSub = subPath.startsWith("/collector/") ? subPath : "/collector" + subPath;
    const targetUrl = "https://internal.local" + targetSub + url.search;
    const fwdHeaders = new Headers(request.headers);
    fwdHeaders.delete("X-Admin-Token");
    if (env.COLLECTOR_INTERNAL_TOKEN) {
      fwdHeaders.set("X-Internal-Token", env.COLLECTOR_INTERNAL_TOKEN);
    } else {
      fwdHeaders.delete("X-Internal-Token");
    }
    const hasBody = request.method !== "GET" && request.method !== "HEAD";
    const bodyBytes = hasBody ? await request.arrayBuffer() : undefined;
    return await env.COLLECTOR.fetch(new Request(targetUrl, { method: request.method, headers: fwdHeaders, body: bodyBytes }));
  }

  const v2Resp = await handleV2Api(request, env);
  if (v2Resp) return v2Resp;

  if (pathname === "/health" || pathname === "/api/health") {
    return jsonResponse({ ok: true, service: "navpulse-sync", version: 1, runtime: "pages-functions" });
  }

  const m = pathname.match(/^(?:\/api)?\/v\/([A-Za-z0-9_-]{16,64})$/);
  if (!m) return jsonResponse({ error: "not_found" }, 404);
  const key = "vault:" + m[1];

  if (!env.VAULT) return jsonResponse({ error: "kv_not_bound", message: "Pages 项目未绑定 KV 命名空间 VAULT" }, 500);

  if (request.method === "GET") {
    const raw = await env.VAULT.get(key);
    if (!raw) return jsonResponse({ error: "not_found" }, 404);
    return new Response(raw, {
      status: 200,
      headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS_HEADERS),
    });
  }

  if (request.method === "PUT") {
    let body;
    try { body = await request.json(); } catch (e) { return jsonResponse({ error: "bad_json" }, 400); }
    if (!body || typeof body.doc !== "object" || body.doc === null || Array.isArray(body.doc)) {
      return jsonResponse({ error: "bad_doc" }, 400);
    }
    const d0 = body.doc;
    if (!(d0.v === 1 && typeof d0.salt === "string" && typeof d0.iv === "string" && typeof d0.ct === "string" && d0.ct.length > 20 && d0.ct.length < 480000)) {
      return jsonResponse({ error: "invalid_envelope" }, 400);
    }
    if (JSON.stringify(body.doc).length > MAX_DOC_BYTES) return jsonResponse({ error: "too_large", limit: MAX_DOC_BYTES }, 413);

    const curRaw = await env.VAULT.get(key);
    let cur = null;
    if (curRaw) { try { cur = JSON.parse(curRaw); } catch (e) { cur = null; } }
    const curRev = cur && typeof cur.rev === "number" ? cur.rev : 0;
    const hasBase = Object.prototype.hasOwnProperty.call(body, "base_rev") && body.base_rev !== null && body.base_rev !== undefined;
    if (hasBase && Number(body.base_rev) !== curRev) {
      return jsonResponse({ error: "conflict", rev: curRev, updated_at: cur ? cur.updated_at : null, doc: cur ? cur.doc : null }, 409);
    }
    const next = { rev: curRev + 1, updated_at: new Date().toISOString(), doc: body.doc };
    await env.VAULT.put(key, JSON.stringify(next));
    return jsonResponse({ ok: true, rev: next.rev, updated_at: next.updated_at });
  }

  return jsonResponse({ error: "method_not_allowed" }, 405);
}
