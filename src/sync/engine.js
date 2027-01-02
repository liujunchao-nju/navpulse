import { encryptOpsPayload, decryptOpsPayload, randomUuid } from './crypto.js';
import { nextHLC, maxHLC } from './hlc.js';
import { applyOperationsBatch, cleanStateForExport, mergeStates, stableStringify } from './reducer.js';

const SYNC_COLLECTIONS = [
  ['transactions', 'tx'], ['accounts', 'account'], ['instruments_extra', 'instrument_extra'],
  ['balances', 'balance'], ['rules', 'rule'], ['quotas', 'quota'],
];
const SERVER_ENTITY_TYPES = new Set(['tx', 'account', 'instrument_extra', 'balance', 'rule', 'quota', 'watchlist', 'kv_field']);
const SERVER_KINDS = new Set(['put', 'patch', 'delete', 'confirm']);

function shadowEntityKey(item, type) {
  if (!item || typeof item !== 'object') return String(item);
  if (type === 'instrument_extra') return String(item.provider_key || item.uid || item.id || '');
  return String(item.uid || item._eid || item.id || item.provider_key || '');
}

function shadowKeyMap(state, type, ck) {
  const map = new Map();
  for (const it of state[ck] || []) {
    const k = shadowEntityKey(it, type);
    if (k) map.set(k, it);
  }
  return map;
}

function kvMapOf(obj) {
  const out = new Map();
  for (const pk of Object.keys(obj || {})) {
    const inner = obj[pk];
    if (!inner || typeof inner !== 'object') continue;
    for (const sub of Object.keys(inner)) out.set(pk + '||' + sub, { pk, sub, val: inner[sub] });
  }
  return out;
}

function maxFieldHlc(state) {
  let maxH = null;
  const visit = (v) => {
    if (!v || typeof v !== 'object') return;
    if (v._field_hlc && typeof v._field_hlc === 'object') {
      for (const k of Object.keys(v._field_hlc)) maxH = maxHLC(maxH, v._field_hlc[k]);
    }
  };
  // SYNC_COLLECTIONS 每项是 [collectionKey, entityType]，首元素才是集合名
  for (const [ck] of SYNC_COLLECTIONS) for (const it of state[ck] || []) visit(it);
  if (state._sync_meta) {
    for (const k of Object.keys(state._sync_meta)) {
      const m = state._sync_meta[k];
      if (m && m.hlc) for (const f of Object.keys(m.hlc)) maxH = maxHLC(maxH, m.hlc[f]);
      if (m && m.value_hlc) maxH = maxHLC(maxH, m.value_hlc);
      if (m && m.del_hlc) maxH = maxHLC(maxH, m.del_hlc);
      if (m && m.alive_hlc) maxH = maxHLC(maxH, m.alive_hlc);
    }
  }
  if (state._tombstones && typeof state._tombstones === 'object') {
    for (const k of Object.keys(state._tombstones)) maxH = maxHLC(maxH, state._tombstones[k]);
  }
  return maxH;
}

function computeLocalDiffOps(draft, shadow, hlcState, deviceId, nowMs, opts) {
  const ops = [];
  const genHlc = () => {
    const wall = typeof nowMs === 'function' ? nowMs() : (nowMs !== undefined ? nowMs : undefined);
    hlcState.last = nextHLC(hlcState.last, wall, deviceId);
    return hlcState.last;
  };
  const genOpId = () => (String(deviceId).slice(0, 20) + '-' + randomUuid()).slice(0, 80);
  const baseShadow = shadow || {};

  for (const [ck, type] of SYNC_COLLECTIONS) {
    const curMap = shadowKeyMap(draft, type, ck);
    const oldMap = shadowKeyMap(baseShadow, type, ck);
    for (const [k, item] of curMap) {
      if (!item || typeof item !== 'object') continue;
      const old = oldMap.get(k);
      if (!old) {
        if (!item.uid && type !== 'instrument_extra') item.uid = randomUuid();
        const eid = shadowEntityKey(item, type);
        const fields = {};
        for (const fk of Object.keys(item)) {
          if (fk.startsWith('_') || item[fk] === undefined) continue;
          fields[fk] = item[fk];
        }
        ops.push({ op_id: genOpId(), entity_type: type, entity_id: String(eid), kind: 'put', fields, hlc: genHlc(), device_id: deviceId });
      } else {
        const patch = {};
        const allKeys = new Set(Object.keys(item).concat(Object.keys(old)));
        for (const fk of allKeys) {
          if (fk.startsWith('_') || fk === 'uid') continue;
          if (item[fk] === undefined) continue;
          if (stableStringify(item[fk]) !== stableStringify(old[fk])) patch[fk] = item[fk];
        }
        if (Object.keys(patch).length > 0) {
          const eid = shadowEntityKey(item, type);
          const isConfirm = type === 'tx' && old.status !== 'confirmed' && item.status === 'confirmed';
          ops.push({ op_id: genOpId(), entity_type: type, entity_id: String(eid), kind: isConfirm ? 'confirm' : 'patch', fields: patch, hlc: genHlc(), device_id: deviceId });
        }
      }
    }
    for (const [k, old] of oldMap) {
      if (!curMap.has(k)) {
        const eid = shadowEntityKey(old, type) || k;
        ops.push({ op_id: genOpId(), entity_type: type, entity_id: String(eid), kind: 'delete', hlc: genHlc(), device_id: deviceId });
      }
    }
  }

  const oldWl = new Set((baseShadow.watchlist || []).map(String));
  const curWl = new Set((draft.watchlist || []).map((w) => String(typeof w === 'string' ? w : w && w.provider_key || '')).filter(Boolean));
  for (const w of curWl) {
    if (!oldWl.has(w)) ops.push({ op_id: genOpId(), entity_type: 'watchlist', entity_id: w, kind: 'put', value: w, hlc: genHlc(), device_id: deviceId });
  }
  for (const w of oldWl) {
    if (!curWl.has(w)) ops.push({ op_id: genOpId(), entity_type: 'watchlist', entity_id: w, kind: 'delete', hlc: genHlc(), device_id: deviceId });
  }

  if (!opts || opts.syncKv !== false) {
    for (const root of ['custom_navs', 'custom_incomes', 'meta_overrides']) {
      const curM = kvMapOf(draft[root]);
      const oldM = kvMapOf(baseShadow[root]);
      for (const [k, entry] of curM) {
        const old = oldM.get(k);
        if (!old || stableStringify(old.val) !== stableStringify(entry.val)) {
          ops.push({
            op_id: genOpId(), entity_type: 'kv_field', entity_id: root + '|' + entry.pk + '|' + entry.sub,
            kind: 'put', value: entry.val, hlc: genHlc(), device_id: deviceId,
          });
        }
      }
      for (const [k, old] of oldM) {
        if (!curM.has(k)) {
          ops.push({
            op_id: genOpId(), entity_type: 'kv_field', entity_id: root + '|' + old.pk + '|' + old.sub,
            kind: 'delete', hlc: genHlc(), device_id: deviceId,
          });
        }
      }
    }
  }
  return ops;
}

function replaceDraftContents(draft, nextState) {
  for (const k of Object.keys(draft)) {
    if (!(k in nextState)) delete draft[k];
  }
  for (const k of Object.keys(nextState)) draft[k] = nextState[k];
}

export function createSyncEngine(config) {
  const cfg = config || {};
  const storage = cfg.storage;
  if (!storage) throw new Error('createSyncEngine 需要 storage');
  const fetchImpl = cfg.fetchImpl || (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
  if (!fetchImpl) throw new Error('当前环境缺少 fetch');
  const deviceId = String(cfg.deviceId || (globalThis.crypto && globalThis.crypto.randomUUID ? globalThis.crypto.randomUUID() : 'dev-' + Math.random().toString(36).slice(2, 8)));
  const nowImpl = cfg.nowImpl || (() => Date.now());

  let status = {
    ok: true,
    authorized: true,
    unauthorized: false,
    syncing: false,
    last_seq: 0,
    last_sync_at: null,
    error: null,
    errorMessage: null,
    pending_count: 0,
  };
  let hmacKeyCache = null;
  async function entityIdTag(dek, entityId) {
    // 外层 entity_id 用域分离 HMAC 伪名，避免服务端在元数据列直接看到持仓产品代码。
    // 优先使用外部传入的不可导出 HMAC CryptoKey（cfg.entityHmacKey），否则由 DEK 派生。
    // 失败时直接抛错（宁可报同步错误也不把产品代码明文落到服务端），绝不回退明文。
    const subtle = globalThis.crypto.subtle;
    if (cfg.entityHmacKey) {
      const sig0 = await subtle.sign('HMAC', cfg.entityHmacKey, new TextEncoder().encode(String(entityId)));
      const hex0 = Array.from(new Uint8Array(sig0)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
      return 'e_' + hex0;
    }
    if (!hmacKeyCache) {
      const rawDek = await subtle.exportKey('raw', dek);
      const seed = new TextEncoder().encode(':eid-hmac-key-v1');
      const all = new Uint8Array(rawDek.byteLength + seed.byteLength);
      all.set(new Uint8Array(rawDek), 0);
      all.set(seed, rawDek.byteLength);
      const keyBytes = await subtle.digest('SHA-256', all);
      hmacKeyCache = await subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    }
    const sig = await subtle.sign('HMAC', hmacKeyCache, new TextEncoder().encode(String(entityId)));
    const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40);
    return 'e_' + hex;
  }

  let chain = Promise.resolve();
  let timer = null;
  let closed = false;
  const listeners = [];
  if (typeof cfg.onStatus === 'function') listeners.push(cfg.onStatus);

  function emit(next) {
    status = Object.assign({}, status, next);
    const snapshot = getStatus();
    for (const fn of listeners) {
      try { fn(snapshot); } catch (e) { /* 回调异常不影响同步 */ }
    }
    return snapshot;
  }

  function getStatus() {
    return Object.assign({}, status);
  }

  function resolveBaseUrl(opts) {
    let ep = String((opts && opts.endpoint) || cfg.endpoint || '').trim().replace(/\/+$/, '');
    if (!ep) throw new Error('缺少同步 endpoint');
    if (ep.indexOf('/vaults/') !== -1) return ep;
    const vaultId = (opts && (opts.vaultId || opts.vault_id)) || cfg.vaultId || cfg.vault_id;
    const prefix = ep.endsWith('/v2') ? ep : ep + '/v2';
    if (vaultId) return prefix + '/vaults/' + encodeURIComponent(String(vaultId));
    throw new Error('endpoint 未包含 /vaults/:vid，且未提供 vaultId');
  }

  async function authHeaders(extraJson) {
    let token = '';
    if (typeof cfg.getDeviceAuth === 'function') {
      const a = await cfg.getDeviceAuth();
      token = typeof a === 'string' ? a : (a && (a.token || a.device_token)) || '';
    }
    const h = {};
    if (extraJson) h['Content-Type'] = 'application/json';
    if (token) {
      h['Authorization'] = 'Bearer ' + token;
      h['X-Device-Token'] = token;
    }
    return h;
  }

  async function unauthorizedResult(code, pulled, pushed, conflicts, opts) {
    const st = emit({
      ok: false, authorized: false, unauthorized: true, syncing: false,
      code: code || 401, error: '设备授权失效，请重新配对', errorMessage: '设备授权失效，请重新配对',
      last_sync_at: new Date(nowImpl()).toISOString(),
    });
    if (opts && typeof opts.onStatus === 'function') { try { opts.onStatus(st); } catch (e) {} }
    return Object.assign({}, st, { pulled: pulled || 0, pushed: pushed || 0, conflicts: conflicts || [] });
  }

  function scopeSuffixForBase(baseUrl) {
    const m = String(baseUrl || '').match(/\/vaults\/([^/?#]+)/);
    return m ? ':v2:' + m[1] : ':v2:default';
  }

  async function readScopedKv(storageApi, baseKey, suffix) {
    return await storageApi.getKV(baseKey + suffix);
  }

  async function doSyncOnce(opts) {
    const o = opts || {};
    await storage.init();
    const baseUrl = resolveBaseUrl(o);
    const kvSuffix = scopeSuffixForBase(baseUrl);
    const kLastSeq = 'sync_last_seq' + kvSuffix;
    const kShadow = 'sync_shadow' + kvSuffix;
    const kLastHlc = 'sync_last_hlc' + kvSuffix;
    const kCompactSkipSeq = 'sync_compact_skip_seq' + kvSuffix;
    const nowMs = typeof o.nowMs === 'number' ? o.nowMs : nowImpl();
    let pulled = 0, pushed = 0, conflicts = [], kvDeferredCount = 0;
    const lastSeqBefore = Number((await readScopedKv(storage, 'sync_last_seq', kvSuffix)) || 0);
    const compactSkipSeq = Number((await readScopedKv(storage, 'sync_compact_skip_seq', kvSuffix)) || 0);
    const compactThreshold = cfg.compactThreshold !== undefined ? Number(cfg.compactThreshold) : 2000;
    emit({ syncing: true, error: null, errorMessage: null });

    async function tryUploadCheckpoint(uptoSeq, remoteCpSeq, snapSourceState, dekObj, hdrsJson) {
      if (!(compactThreshold > 0 && uptoSeq > 0 && (uptoSeq - remoteCpSeq) >= compactThreshold)) return;
      if (compactSkipSeq >= uptoSeq) return; // 曾报 413 超限，退避直至序号继续增长或手动处理
      try {
        const snapState = Object.assign({}, snapSourceState || {});
        if (Array.isArray(snapState._applied_op_ids) && snapState._applied_op_ids.length > 500) {
          snapState._applied_op_ids = snapState._applied_op_ids.slice(-500);
        }
        const payloadEnc = await encryptOpsPayload({ kind: 'v2_checkpoint', v: 1, upto_seq: uptoSeq, state: snapState }, dekObj);
        const cpPut = await fetchImpl(baseUrl + '/checkpoint', {
          method: 'PUT',
          headers: hdrsJson,
          body: JSON.stringify({ upto_seq: uptoSeq, payload_enc: payloadEnc, compact: true }),
        });
        if (cpPut && cpPut.status === 413) {
          try { await storage.setKV(kCompactSkipSeq, uptoSeq); } catch (_e2) {}
        }
      } catch (_e) { /* 压缩为后台静默优化，失败不影响正常同步 */ }
    }

    try {
      const headers = await authHeaders(false);
      const headResp = await fetchImpl(baseUrl + '/head', { method: 'GET', headers });
      if (headResp.status === 401 || headResp.status === 403) {
        return await unauthorizedResult(headResp.status, 0, 0, [], o);
      }
      if (!headResp.ok) {
        const txt = typeof headResp.text === 'function' ? await headResp.text() : '';
        throw new Error('GET /head 失败 HTTP ' + headResp.status + (txt ? ' ' + String(txt).slice(0, 120) : ''));
      }
      const head = await headResp.json();
      const remoteLatest = Number(head && head.latest_seq) || 0;
      const remoteCheckpointSeq = Number(head && head.checkpoint_seq) || 0;
      const remoteMinOpSeq = Number(head && head.min_op_seq) || 0;

      if (remoteLatest <= lastSeqBefore) {
        const outboxNow = await storage.getOutbox();
        if (outboxNow.length === 0) {
          const curState = await storage.getState();
          const shadow = await readScopedKv(storage, 'sync_shadow', kvSuffix);
          const probeHlc = { last: maxFieldHlc(curState) };
          const diff = computeLocalDiffOps(curState, shadow, probeHlc, deviceId, nowMs, o);
          if (diff.length === 0) {
            if (compactThreshold > 0 && remoteLatest > 0 && (remoteLatest - remoteCheckpointSeq) >= compactThreshold) {
              const dekCompact = await cfg.getDEK();
              await tryUploadCheckpoint(remoteLatest, remoteCheckpointSeq, curState, dekCompact, await authHeaders(true));
            }
            const doneSt = emit({
              ok: true, authorized: true, unauthorized: false, syncing: false,
              last_seq: Math.max(lastSeqBefore, remoteLatest), last_sync_at: new Date(nowMs).toISOString(),
              error: null, errorMessage: null, pending_count: 0,
            });
            if (o.onStatus) { try { o.onStatus(doneSt); } catch (e) {} }
            return { ok: true, pulled: 0, pushed: 0, conflicts: [], status: doneSt };
          }
        }
      }

      const needDek = true;
      const dek = needDek ? await cfg.getDEK() : null;
      const pulledOps = [];
      let sinceSeq = lastSeqBefore;
      let maxSeqPulled = lastSeqBefore;
      let checkpointSnapState = null;

      // 当服务端已裁剪掉 lastSeqBefore 之后的旧操作时，拉取快照是强制要求（失败严禁推进游标）
      const mustBootstrapFromCheckpoint = remoteMinOpSeq > 1 && lastSeqBefore < remoteMinOpSeq - 1;
      const preferCheckpointBootstrap = remoteCheckpointSeq > lastSeqBefore && lastSeqBefore === 0;
      if (mustBootstrapFromCheckpoint || preferCheckpointBootstrap) {
        let loaded = false;
        let cpErr = null;
        try {
          const cpResp = await fetchImpl(baseUrl + '/checkpoint', { method: 'GET', headers });
          if (cpResp && (cpResp.status === 401 || cpResp.status === 403)) {
            return await unauthorizedResult(cpResp.status, 0, 0, [], o);
          }
          if (!cpResp || !cpResp.ok) throw new Error('GET /checkpoint 失败 HTTP ' + (cpResp ? cpResp.status : 'unknown'));
          const cpBody = await cpResp.json().catch(() => null);
          const cpUpto = Number(cpBody && cpBody.upto_seq) || 0;
          if (!cpBody || !cpBody.payload_enc || cpUpto <= lastSeqBefore) {
            throw new Error('远端检查点缺失或序号无效');
          }
          const decSnap = await decryptOpsPayload(cpBody.payload_enc, dek);
          if (!decSnap || decSnap.kind !== 'v2_checkpoint' || !decSnap.state || typeof decSnap.state !== 'object') {
            throw new Error('远端检查点格式非法');
          }
          if (Number(decSnap.upto_seq || 0) !== cpUpto) {
            throw new Error('远端检查点内外序号不一致');
          }
          checkpointSnapState = decSnap.state;
          sinceSeq = cpUpto;
          maxSeqPulled = cpUpto;
          loaded = true;
        } catch (err) {
          cpErr = err;
        }
        if (!loaded && mustBootstrapFromCheckpoint) {
          throw new Error('历史操作已压缩且加密快照恢复失败，已中止同步避免漏拉：' + (cpErr && cpErr.message ? cpErr.message : String(cpErr)));
        }
      }
      let guard = 0;
      while (true) {
        guard++;
        if (guard > 1000) throw new Error('拉取分页超限');
        const resp = await fetchImpl(baseUrl + '/ops?since_seq=' + encodeURIComponent(sinceSeq) + '&limit=500', { method: 'GET', headers });
        if (resp.status === 401 || resp.status === 403) return await unauthorizedResult(resp.status, pulled, pushed, conflicts, o);
        if (!resp.ok) throw new Error('GET /ops 失败 HTTP ' + resp.status);
        const body = await resp.json();
        const rows = (body && Array.isArray(body.ops)) ? body.ops : [];
        for (const row of rows) {
          const seq = Number(row.seq) || 0;
          if (seq <= lastSeqBefore) continue;
          if (seq > maxSeqPulled) maxSeqPulled = seq;
          let decrypted;
          try {
            decrypted = await decryptOpsPayload(row.payload_enc, dek);
          } catch (err) {
            throw new Error('远端操作密文解密失败 seq=' + row.seq + '：' + (err && err.message ? err.message : String(err)));
          }
          const merged = Object.assign({}, decrypted || {}, {
            op_id: row.op_id || (decrypted && decrypted.op_id),
            entity_type: row.entity_type || (decrypted && decrypted.entity_type),
            entity_id: (decrypted && decrypted.entity_id !== undefined && decrypted.entity_id !== null) ? decrypted.entity_id : row.entity_id,
            kind: row.kind || (decrypted && decrypted.kind),
            hlc: row.hlc || (decrypted && decrypted.hlc),
            device_id: row.device_id || (decrypted && decrypted.device_id),
          });
          pulledOps.push({ seq, op: merged });
        }
        if (body && body.has_more && rows.length > 0) {
          sinceSeq = Math.max(sinceSeq, ...rows.map((r) => Number(r.seq) || 0));
          continue;
        }
        // 游标只依据实际收到并成功解密的行推进，绝不因并发写入下的 latest_seq 跳号漏拉操作
        break;
      }
      pulledOps.sort((a, b) => (a.seq - b.seq) || String(a.op.op_id || '').localeCompare(String(b.op.op_id || '')));
      const remoteSorted = pulledOps.map((x) => x.op);
      pulled = remoteSorted.length;

      const shadowBefore = await readScopedKv(storage, 'sync_shadow', kvSuffix);
      const lastHlcKv = await readScopedKv(storage, 'sync_last_hlc', kvSuffix);
      const hlcState = { last: maxHLC(lastHlcKv, null) };
      for (const po of pulledOps) {
        if (po && po.op && po.op.hlc) hlcState.last = maxHLC(hlcState.last, po.op.hlc);
      }
      const nextLastSeqCommitted = Math.max(lastSeqBefore, maxSeqPulled);
      let wroteViaCtxKv = false;
      let txCommittedSnap = null;
      let txHadPendingOutbox = false;

      const txRes = await storage.transact((draft, ctx) => {
        draft._applied_op_ids = Array.isArray(draft._applied_op_ids) ? draft._applied_op_ids : [];
        hlcState.last = maxHLC(hlcState.last, maxFieldHlc(draft));
        if (checkpointSnapState) hlcState.last = maxHLC(hlcState.last, maxFieldHlc(checkpointSnapState));

        const localDiffOps = computeLocalDiffOps(draft, shadowBefore, hlcState, deviceId, nowMs, o);
        if (localDiffOps.length) ctx.enqueueOps(localDiffOps);

        const outboxInside = ctx.getOutbox();
        const outboxById = new Map();
        for (const op of outboxInside) if (op && op.op_id) outboxById.set(op.op_id, op);
        txHadPendingOutbox = outboxById.size > 0;

        const baseForRemote = checkpointSnapState ? mergeStates(draft, checkpointSnapState) : draft;
        const step1 = applyOperationsBatch(baseForRemote, remoteSorted, { conflicts });
        let nextState = step1.state;
        const pendingLocal = Array.from(outboxById.values());
        if (pendingLocal.length) {
          const step2 = applyOperationsBatch(nextState, pendingLocal);
          nextState = step2.state;
        }
        replaceDraftContents(draft, nextState);
        // 记录与 nextLastSeqCommitted 严格一致的事务态快照，避免上传后重读包含未提交新修改的脏状态
        if (!txHadPendingOutbox) {
          txCommittedSnap = JSON.parse(JSON.stringify(draft));
        }
        // 账本状态、同步影子、游标与最大 HLC 在同一事务内原子提交，避免崩溃后影子落后导致把远端改动误判为本机新修改
        if (ctx && typeof ctx.setKV === 'function') {
          ctx.setKV(kShadow, cleanStateForExport(draft));
          ctx.setKV(kLastSeq, nextLastSeqCommitted);
          if (hlcState.last) ctx.setKV(kLastHlc, hlcState.last);
          wroteViaCtxKv = true;
        }
        return { pulledHere: remoteSorted.length };
      });

      if (!wroteViaCtxKv) {
        const committedState = txRes.state;
        const newShadow = cleanStateForExport(committedState);
        await storage.setKV(kShadow, newShadow);
        await storage.setKV(kLastSeq, nextLastSeqCommitted);
        if (hlcState.last) await storage.setKV(kLastHlc, hlcState.last);
      }

      const outboxAfter = await storage.getOutbox();
      const uploadable = outboxAfter.filter((op) => op && SERVER_ENTITY_TYPES.has(op.entity_type) && SERVER_KINDS.has(op.kind));
      const headersJson = await authHeaders(true);

      for (let i = 0; i < uploadable.length; i += 200) {
        const chunk = uploadable.slice(i, i + 200);
        const payloadItems = [];
        for (const op of chunk) {
          const enc = await encryptOpsPayload({
            op_id: op.op_id, entity_type: op.entity_type, entity_id: op.entity_id,
            kind: op.kind, hlc: op.hlc, device_id: op.device_id || deviceId,
            fields: op.fields, value: op.value,
          }, dek);
          payloadItems.push({
            op_id: String(op.op_id).slice(0, 80), entity_type: op.entity_type, entity_id: await entityIdTag(dek, op.entity_id),
            kind: op.kind, hlc: op.hlc, payload_enc: enc,
          });
        }
        let postResp;
        try {
          postResp = await fetchImpl(baseUrl + '/ops', {
            method: 'POST',
            headers: headersJson,
            body: JSON.stringify({ ops: payloadItems }),
          });
        } catch (netErr) {
          const msg = '网络错误，本批操作已保留待重试：' + (netErr && netErr.message ? netErr.message : String(netErr));
          const remain = (await storage.getOutbox()).length;
          const st = emit({ ok: false, syncing: false, error: msg, errorMessage: msg, pending_count: remain, last_sync_at: new Date(nowMs).toISOString() });
          if (o.onStatus) { try { o.onStatus(st); } catch (e) {} }
          return { ok: false, pulled, pushed, conflicts, error: msg, status: st };
        }
        if (postResp.status === 401 || postResp.status === 403) {
          return await unauthorizedResult(postResp.status, pulled, pushed, conflicts, o);
        }
        if (!postResp.ok) {
          const msg = 'POST /ops 失败 HTTP ' + postResp.status + '，本批已保留待重试';
          const remain = (await storage.getOutbox()).length;
          const st = emit({ ok: false, syncing: false, error: msg, errorMessage: msg, pending_count: remain, last_sync_at: new Date(nowMs).toISOString() });
          if (o.onStatus) { try { o.onStatus(st); } catch (e) {} }
          return { ok: false, pulled, pushed, conflicts, error: msg, status: st };
        }
        const postBody = await postResp.json().catch(() => ({}));
        const ids = chunk.map((op) => op.op_id);
        if (postBody && postBody.kv_deferred) {
          // 仅暂存在 16 小时 TTL 的 KV 应急队列，绝不提前 ack 本地 outbox；跳出本轮推送等待 D1 恢复后重推
          kvDeferredCount += ids.length;
          const remainCount = (await storage.getOutbox()).length;
          const deferredLastSeq = Number((await storage.getKV(kLastSeq)) || nextLastSeqCommitted || maxSeqPulled);
          const deferredSt = emit({
            ok: true, authorized: true, unauthorized: false, syncing: false,
            last_seq: deferredLastSeq, last_sync_at: new Date(nowMs).toISOString(),
            error: null, errorMessage: null, pending_count: remainCount, kv_deferred: true,
          });
          if (o.onStatus) { try { o.onStatus(deferredSt); } catch (e) {} }
          return { ok: true, pulled, pushed, conflicts, kv_deferred: true, pending_count: remainCount, status: deferredSt };
        }
        await storage.ackOutbox(ids);
        pushed += ids.length;
      }

      const remainCount = (await storage.getOutbox()).length;
      const nextLocalLastSeq = Number((await storage.getKV(kLastSeq)) || nextLastSeqCommitted || maxSeqPulled);
      // 仅使用与 nextLastSeqCommitted 严格一致的事务快照执行后台压缩（无未提交本地修改时）
      if (remainCount === 0 && kvDeferredCount === 0 && txCommittedSnap && !txHadPendingOutbox) {
        await tryUploadCheckpoint(nextLocalLastSeq, remoteCheckpointSeq, txCommittedSnap, dek, headersJson);
      }
      const okSt = emit({
        ok: true, authorized: true, unauthorized: false, syncing: false,
        last_seq: nextLocalLastSeq, last_sync_at: new Date(nowMs).toISOString(),
        error: null, errorMessage: null, pending_count: remainCount,
        kv_deferred: kvDeferredCount > 0,
      });
      if (o.onStatus) { try { o.onStatus(okSt); } catch (e) {} }
      return { ok: true, pulled, pushed, conflicts, kv_deferred: kvDeferredCount > 0, status: okSt };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      const remain = typeof storage.getOutbox === 'function' ? (await storage.getOutbox()).length : 0;
      const st = emit({ ok: false, syncing: false, error: msg, errorMessage: msg, pending_count: remain, last_sync_at: new Date(nowMs).toISOString() });
      if (o.onStatus) { try { o.onStatus(st); } catch (e) {} }
      return { ok: false, pulled, pushed, conflicts, error: msg, status: st };
    }
  }

  function syncOnce(opts) {
    const run = chain.then(() => doSyncOnce(opts), () => doSyncOnce(opts));
    chain = run.then(() => undefined, () => undefined);
    return run;
  }

  function notifyLocalChange() {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      syncOnce({}).catch(() => {});
    }, 1200);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  return {
    syncOnce,
    notifyLocalChange,
    getStatus,
    onStatus(cb) {
      if (typeof cb === 'function') listeners.push(cb);
      return () => {
        const idx = listeners.indexOf(cb);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    close() {
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}
