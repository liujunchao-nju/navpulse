// Pages Function 公开分片分发桥：从 D1 pub_shards 读取预压缩 gzip BLOB 并带 Content-Encoding: gzip 分发
// 兼容 D1 不同版本 BLOB 返回类型（ArrayBuffer / TypedArray / number[]），支持 ETag/304 与边缘缓存

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
  'Access-Control-Max-Age': '86400',
};

export function blobToArrayBuffer(v) {
  if (!v) return new ArrayBuffer(0);
  if (v instanceof ArrayBuffer) return v;
  if (ArrayBuffer.isView(v)) return v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength);
  if (Array.isArray(v)) return Uint8Array.from(v).buffer;
  throw new Error('Unsupported BLOB type: ' + typeof v);
}

export async function serveShard(request, env, ctx, pathParam) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const cleanPath = decodeURIComponent(String(pathParam || '').replace(/^\/+/, ''));
  // 防路径穿越，只允许字母数字/点/斜杠/下划线/连字符
  if (!cleanPath || cleanPath.length > 180 || !/^[A-Za-z0-9_\-./]+$/.test(cleanPath) || cleanPath.includes('..')) {
    return new Response(JSON.stringify({ error: 'invalid_path' }), { status: 400, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
  }
  if (!env.SYNC_DB) {
    return new Response(JSON.stringify({ error: 'db_not_bound' }), { status: 503, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
  }

  // 检查边缘缓存（manifest 60s 内直接返回，其他分片 120s 内直接返回）
  const cache = typeof caches !== 'undefined' && caches.default ? caches.default : null;
  const url = new URL(request.url);
  const cacheUrl = url.origin + '/__shard_edge_cache/' + cleanPath + (cleanPath === 'manifest.json' ? '' : (url.searchParams.get('v') ? '?v=' + encodeURIComponent(url.searchParams.get('v')) : ''));
  const cacheKey = new Request(cacheUrl, { method: 'GET' });

  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) {
        const etag = hit.headers.get('etag') || '';
        if (etag && request.headers.get('If-None-Match') === etag) {
          return new Response(null, { status: 304, headers: Object.assign({ 'ETag': etag }, CORS) });
        }
        const h = new Headers(hit.headers);
        Object.keys(CORS).forEach((k) => h.set(k, CORS[k]));
        h.set('X-Shard-Cache', 'edge-hit');
        return new Response(hit.body, { status: hit.status, headers: h });
      }
    } catch (e) {}
  }

  const row = await env.SYNC_DB.prepare('SELECT bytes, sha256, byte_len FROM pub_shards WHERE path = ? LIMIT 1').bind(cleanPath).first();
  if (!row) {
    return new Response(JSON.stringify({ error: 'not_found', path: cleanPath }), { status: 404, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
  }
  const sha = String(row.sha256 || '');
  if (sha && request.headers.get('If-None-Match') === `"${sha}"`) {
    return new Response(null, { status: 304, headers: Object.assign({ 'ETag': `"${sha}"` }, CORS) });
  }
  const ab = blobToArrayBuffer(row.bytes);
  const isManifest = cleanPath === 'manifest.json';
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Encoding': 'gzip',
    'Cache-Control': isManifest ? 'public, max-age=60' : 'public, max-age=600',
  }, CORS);
  if (sha) headers['ETag'] = `"${sha}"`;

  const resp = new Response(ab, { status: 200, headers });
  if (cache) {
    try {
      const cacheResp = new Response(ab.slice(0), { status: 200, headers: Object.assign({}, headers, { 'Cache-Control': isManifest ? 'public, max-age=60' : 'public, max-age=120' }) });
      const p = cache.put(cacheKey, cacheResp);
      if (ctx && ctx.waitUntil) ctx.waitUntil(p); else await p;
    } catch (e) {}
  }
  return resp;
}
