let fallbackNodeId = null;

function defaultNodeId() {
  if (!fallbackNodeId) {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
      fallbackNodeId = globalThis.crypto.randomUUID().slice(0, 8);
    } else {
      fallbackNodeId = 'n' + Math.random().toString(36).slice(2, 10);
    }
  }
  return fallbackNodeId;
}

export function parseHLC(hlc) {
  if (hlc === null || hlc === undefined) return null;
  const s = String(hlc).trim();
  if (!s) return null;
  const parts = s.split('.');
  const wallMs = Number(parts[0]);
  if (!isFinite(wallMs)) return null;
  const counter = parts.length > 1 ? Number(parts[1]) : 0;
  const deviceId = parts.length > 2 ? parts.slice(2).join('.') : '';
  return { wallMs, counter: isFinite(counter) ? counter : 0, deviceId };
}

export function compareHLC(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined || a === '') return -1;
  if (b === null || b === undefined || b === '') return 1;
  const pa = parseHLC(a), pb = parseHLC(b);
  if (!pa && !pb) return String(a) < String(b) ? -1 : (String(a) > String(b) ? 1 : 0);
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.wallMs !== pb.wallMs) return pa.wallMs < pb.wallMs ? -1 : 1;
  if (pa.counter !== pb.counter) return pa.counter < pb.counter ? -1 : 1;
  if (pa.deviceId === pb.deviceId) return 0;
  return pa.deviceId < pb.deviceId ? -1 : 1;
}

export function maxHLC(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  return compareHLC(a, b) >= 0 ? a : b;
}

export function nextHLC(lastSeenHLC, nowMs, deviceId) {
  const now = nowMs instanceof Date ? nowMs.getTime() : (nowMs !== undefined && nowMs !== null ? Number(nowMs) : Date.now());
  const last = parseHLC(lastSeenHLC);
  let wall = isFinite(now) ? Math.floor(now) : Date.now();
  let counter = 0;
  if (last && last.wallMs >= wall) {
    wall = last.wallMs;
    counter = last.counter + 1;
  }
  const node = deviceId !== undefined && deviceId !== null && deviceId !== ''
    ? String(deviceId)
    : (last && last.deviceId ? last.deviceId : defaultNodeId());
  return wall + '.' + counter + '.' + node;
}
