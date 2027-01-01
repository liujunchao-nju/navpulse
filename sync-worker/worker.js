/**
 * NavPulse 端到端加密多端同步中继（Cloudflare Worker + KV）
 *
 * 零知识设计：服务端只存取密文 JSON（客户端用同步口令派生 AES-GCM 密钥在本机加解密），
 * 服务端无法读取任何产品/份额/金额；vaultId 为口令的 SHA-256 哈希前 16 字节（不可逆）。
 *
 * 路由：
 *   GET  /health                     健康检查
 *   GET  /v/<vaultId>                取密文文档，返回 {rev, updated_at, doc} 或 404
 *   PUT  /v/<vaultId>                写密文文档，body={base_rev?, doc}；base_rev 不匹配返回 409 供客户端合并重试
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,PUT,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store",
};

const MAX_DOC_BYTES = 512 * 1024; // 512KB 密文上限（账本密文通常仅几 KB）

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ "Content-Type": "application/json; charset=utf-8" }, CORS_HEADERS),
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    const url = new URL(request.url);

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse({ ok: true, service: "navpulse-sync", version: 1 });
    }

    const m = url.pathname.match(/^\/v\/([A-Za-z0-9_-]{16,64})$/);
    if (!m) {
      return jsonResponse({ error: "not_found" }, 404);
    }
    const key = "vault:" + m[1];

    if (!env || !env.VAULT) {
      return jsonResponse({ error: "kv_not_bound", message: "Worker 未绑定 KV 命名空间 VAULT" }, 500);
    }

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
      try {
        body = await request.json();
      } catch (e) {
        return jsonResponse({ error: "bad_json" }, 400);
      }
      if (!body || typeof body.doc !== "object" || body.doc === null || Array.isArray(body.doc)) {
        return jsonResponse({ error: "bad_doc" }, 400);
      }
      const d0 = body.doc;
      if (!(d0.v === 1 && typeof d0.salt === "string" && typeof d0.iv === "string" && typeof d0.ct === "string" && d0.ct.length > 20 && d0.ct.length < 480000)) {
        return jsonResponse({ error: "invalid_envelope" }, 400);
      }
      const rawDoc = JSON.stringify(body.doc);
      if (rawDoc.length > MAX_DOC_BYTES) {
        return jsonResponse({ error: "too_large", limit: MAX_DOC_BYTES }, 413);
      }

      const curRaw = await env.VAULT.get(key);
      let cur = null;
      if (curRaw) {
        try {
          cur = JSON.parse(curRaw);
        } catch (e) {
          cur = null;
        }
      }
      const curRev = cur && typeof cur.rev === "number" ? cur.rev : 0;
      const hasBase = Object.prototype.hasOwnProperty.call(body, "base_rev") && body.base_rev !== null && body.base_rev !== undefined;
      if (hasBase && Number(body.base_rev) !== curRev) {
        return jsonResponse({ error: "conflict", rev: curRev, updated_at: cur ? cur.updated_at : null, doc: cur ? cur.doc : null }, 409);
      }

      const next = {
        rev: curRev + 1,
        updated_at: new Date().toISOString(),
        doc: body.doc,
      };
      await env.VAULT.put(key, JSON.stringify(next));
      return jsonResponse({ ok: true, rev: next.rev, updated_at: next.updated_at });
    }

    return jsonResponse({ error: "method_not_allowed" }, 405);
  },
};
