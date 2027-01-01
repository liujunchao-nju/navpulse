// Inverted search index helpers (SHARDS.md section 5).

export function isIndexedChar(ch) {
  if (!ch) return false;
  return !(/[\dA-Za-z\s\(\)（）\-\.,\:\;]/).test(ch);
}

export function charBucket(ch) {
  return ch.codePointAt(0) % 64;
}

export function extractIndexChars(name) {
  const set = new Set();
  const s = String(name || '');
  for (const ch of s) {
    if (isIndexedChar(ch)) set.add(ch);
  }
  return Array.from(set);
}

// items: array of 13-col arrays sorted by key ascending (or provide startId global offset).
// Returns { charMap: Map<char, number[]>, cpMap: Map<p2, number[]> } for given batch.
export function buildPostingsForBatch(items, startId = 0) {
  const charMap = new Map();
  const cpMap = new Map();
  for (let i = 0; i < items.length; i++) {
    const id = startId + i;
    const item = items[i];
    const chars = extractIndexChars(item[2]);
    for (const c of chars) {
      if (!charMap.has(c)) charMap.set(c, []);
      charMap.get(c).push(id);
    }
    const codeLower = String(item[1] || '').toLowerCase();
    if (codeLower.length >= 2) {
      const p2 = codeLower.slice(0, 2);
      if (!cpMap.has(p2)) cpMap.set(p2, []);
      cpMap.get(p2).push(id);
    }
  }
  return { charMap, cpMap };
}

export function serializeMapToObject(map, filterFn = null) {
  const out = {};
  const keys = Array.from(map.keys()).sort();
  for (const k of keys) {
    if (filterFn && !filterFn(k)) continue;
    const arr = map.get(k);
    if (arr && arr.length) out[k] = arr;
  }
  return out;
}

export function mergePostingObjects(targetObj, patchObj) {
  const out = targetObj || {};
  for (const k of Object.keys(patchObj || {})) {
    const ids = patchObj[k];
    if (!ids || !ids.length) continue;
    if (!out[k]) out[k] = ids.slice();
    else out[k] = out[k].concat(ids); // scanned in ascending global id order -> stays sorted
  }
  return out;
}

// Reference client-side search simulator per SHARDS.md section 5 (used in tests and for sanity checks).
export function createClientSearcher(fetchShard, getAliases) {
  return async function search(qRaw, limit = 20) {
    const q = String(qRaw || '').trim();
    if (!q) return { items: [], hint: '' };
    const aliases = (getAliases ? await getAliases() : null) || {};
    const aliasKey = q.toUpperCase();
    if (aliases[aliasKey]) {
      // direct provider_key block lookup not known; caller handles alias target
      return { aliasTarget: aliases[aliasKey], items: [] };
    }
    let query = q;
    if (query.includes(':')) query = query.slice(query.indexOf(':') + 1);
    const nonAsciiChars = Array.from(new Set(Array.from(query).filter((ch) => isIndexedChar(ch))));
    let candidateIds = null;
    if (nonAsciiChars.length > 0) {
      for (const ch of nonAsciiChars) {
        const bucket = charBucket(ch);
        const obj = (await fetchShard(`search/char/${bucket}.json`)) || {};
        const ids = obj[ch] || [];
        if (candidateIds === null) candidateIds = ids;
        else {
          const s = new Set(ids);
          candidateIds = candidateIds.filter((id) => s.has(id));
        }
      }
      candidateIds = candidateIds || [];
    } else if (/^[A-Za-z0-9]/.test(query) && query.length >= 2) {
      const p2 = query.slice(0, 2).toLowerCase();
      candidateIds = (await fetchShard(`search/cp/${p2}.json`)) || [];
      if (candidateIds.length > 4000) candidateIds = candidateIds.slice(0, 4000);
    } else {
      return { items: [], hint: '再输入 1 位代码即可精准定位' };
    }
    const blocksNeeded = new Set(candidateIds.map((id) => Math.floor(id / 1000) * 1000));
    const rowCache = new Map();
    for (const bs of blocksNeeded) {
      rowCache.set(bs, (await fetchShard(`search/rows/${bs}.json`)) || []);
    }
    const ql = query.toLowerCase();
    const isAscii = nonAsciiChars.length === 0;
    const matched = [];
    for (const id of candidateIds) {
      const block = rowCache.get(Math.floor(id / 1000) * 1000) || [];
      const item = block[id - Math.floor(id / 1000) * 1000];
      if (!item) continue;
      const ok = isAscii
        ? (item[1].toLowerCase().includes(ql) || item[0].toLowerCase().includes(ql) || item[2].toLowerCase().includes(ql))
        : item[2].toLowerCase().includes(ql);
      if (ok) matched.push({ id, item });
    }
    matched.sort((a, b) => {
      const aCode = a.item[1].toLowerCase() === ql || a.item[0].toLowerCase() === ql ? 1 : 0;
      const bCode = b.item[1].toLowerCase() === ql || b.item[0].toLowerCase() === ql ? 1 : 0;
      if (aCode !== bCode) return bCode - aCode;
      const aPre = a.item[2].toLowerCase().startsWith(ql) ? 1 : 0;
      const bPre = b.item[2].toLowerCase().startsWith(ql) ? 1 : 0;
      if (aPre !== bPre) return bPre - aPre;
      return a.item[2].length - b.item[2].length;
    });
    return { items: matched.slice(0, limit).map((m) => m.item), hint: '' };
  };
}
