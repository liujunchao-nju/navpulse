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
  // 优先读取 KV 覆盖层（用于 D1 写入配额受限期间的即时发布与应急更新；内容为纯 JSON，metadata.sha 作 ETag 版本）
  if (env.SHARDS_KV) {
    try {
      const kvRes = await env.SHARDS_KV.getWithMetadata('shard:' + cleanPath, 'text');
      if (kvRes && kvRes.value !== null && kvRes.value !== undefined) {
        const sha = kvRes.metadata && kvRes.metadata.sha ? String(kvRes.metadata.sha) : '';
        const etag = sha ? `"${sha}"` : '';
        if (etag && request.headers.get('If-None-Match') === etag) {
          return new Response(null, { status: 304, headers: Object.assign({ ETag: etag }, CORS) });
        }
        const headers = Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache' }, CORS);
        if (etag) headers.ETag = etag;
        headers['X-Shard-Source'] = 'kv-overlay';
        return new Response(kvRes.value, { status: 200, headers });
      }
    } catch (e) { /* KV 读取失败时回退 D1 */ }
  }
  if (!env.SYNC_DB) {
    return new Response(JSON.stringify({ error: 'db_not_bound' }), { status: 503, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
  }

  // 注意：cs/*、curves/*、search/* 分片文件路径在每次导出时原地覆盖（非内容哈希路径），
  // 绝不能按路径在 CDN/Cache API 缓存 120~600 秒——否则客户端拿新 manifest 配旧 rows 分片会导致倒排 id 错位。
  // 这里每次直接读 D1 最新 sha256 做 ETag/304 判定（单索引行读取毫秒级），客户端按 expectedHash 做 IndexedDB 缓存，哈希不变零请求。
  const row = await env.SYNC_DB.prepare('SELECT bytes, sha256, byte_len FROM pub_shards WHERE path = ? LIMIT 1').bind(cleanPath).first();
  if (!row) {
    return new Response(JSON.stringify({ error: 'not_found', path: cleanPath }), { status: 404, headers: Object.assign({ 'Content-Type': 'application/json' }, CORS) });
  }
  const sha = String(row.sha256 || '');
  if (sha && request.headers.get('If-None-Match') === `"${sha}"`) {
    return new Response(null, { status: 304, headers: Object.assign({ 'ETag': `"${sha}"` }, CORS) });
  }
  const ab = blobToArrayBuffer(row.bytes);
  // Cloudflare Pages 边缘代理会剥离 Functions 手动设置的 Content-Encoding: gzip 头但保留 gzip 字节，导致浏览器 JSON 解析失败。
  // 因此在 Function 内用标准 DecompressionStream('gzip') 解压成干净 UTF-8 JSON 返回（传输压缩交由 Cloudflare CDN 正常处理），
  // 并缓存解压后的 JSON 响应避免重复解压 CPU 开销。
  let jsonBuf;
  try {
    const gzStream = new Response(ab).body.pipeThrough(new DecompressionStream('gzip'));
    jsonBuf = await new Response(gzStream).arrayBuffer();
  } catch (e) {
    // 兼容库中个别非 gzip 纯 JSON 记录
    jsonBuf = ab;
  }
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-cache',
  }, CORS);
  if (sha) headers['ETag'] = `"${sha}"`;
  return new Response(jsonBuf, { status: 200, headers });
}
