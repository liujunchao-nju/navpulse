"use strict";
/* NavPulse 端到端加密与多设备账本合并纯逻辑（浏览器 / Node 通用，零第三方依赖）。 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.NavSyncCore = factory();
})(typeof globalThis !== "undefined" ? globalThis : (typeof window !== "undefined" ? window : this), function () {
  "use strict";

  var COLLECTIONS = ["accounts", "transactions", "balances", "quotas", "rules", "instruments_extra"];
  var KV_DICTS = ["custom_navs", "custom_incomes", "meta_overrides"];
  var SHORT_NAME = {
    accounts: "acc", transactions: "tx", balances: "bal",
    quotas: "quo", rules: "rul", instruments_extra: "inst",
  };
  var LOCAL_PREF_KEYS = {
    settings: true, onboarding_dismissed: true, _rev: true, _sync: true,
  };
  var B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isObj(v) {
    return v !== null && typeof v === "object" && !Array.isArray(v);
  }

  function isValidTs(v) {
    return typeof v === "number" && isFinite(v);
  }

  function tsOr(v, fallback) {
    return isValidTs(v) ? v : fallback;
  }

  function deepClone(v) {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(deepClone);
    var out = {};
    Object.keys(v).forEach(function (k) { out[k] = deepClone(v[k]); });
    return out;
  }

  function b64uEncode(uint8array) {
    var bytes = uint8array instanceof Uint8Array ? uint8array : new Uint8Array(uint8array);
    var out = "", i;
    for (i = 0; i + 3 <= bytes.length; i += 3) {
      var n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out += B64_ALPHABET[(n >>> 18) & 63] + B64_ALPHABET[(n >>> 12) & 63] +
        B64_ALPHABET[(n >>> 6) & 63] + B64_ALPHABET[n & 63];
    }
    var rem = bytes.length - i;
    if (rem === 1) {
      var n1 = bytes[i] << 16;
      out += B64_ALPHABET[(n1 >>> 18) & 63] + B64_ALPHABET[(n1 >>> 12) & 63];
    } else if (rem === 2) {
      var n2 = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out += B64_ALPHABET[(n2 >>> 18) & 63] + B64_ALPHABET[(n2 >>> 12) & 63] + B64_ALPHABET[(n2 >>> 6) & 63];
    }
    return out.replace(/\+/g, "-").replace(/\//g, "_");
  }

  function b64uDecode(str) {
    if (typeof str !== "string") throw new Error("base64url input must be a string");
    var raw = str.replace(/=+$/, "");
    if (!/^[A-Za-z0-9_-]*$/.test(raw) || raw.length % 4 === 1) throw new Error("Invalid base64url string");
    var s = raw.replace(/-/g, "+").replace(/_/g, "/");
    var out = [], i;
    for (i = 0; i + 4 <= s.length; i += 4) {
      var n = (B64_ALPHABET.indexOf(s[i]) << 18) | (B64_ALPHABET.indexOf(s[i + 1]) << 12) |
        (B64_ALPHABET.indexOf(s[i + 2]) << 6) | B64_ALPHABET.indexOf(s[i + 3]);
      out.push((n >>> 16) & 255, (n >>> 8) & 255, n & 255);
    }
    var rem = s.length - i;
    if (rem === 2) {
      var n2 = (B64_ALPHABET.indexOf(s[i]) << 18) | (B64_ALPHABET.indexOf(s[i + 1]) << 12);
      out.push((n2 >>> 16) & 255);
    } else if (rem === 3) {
      var n3 = (B64_ALPHABET.indexOf(s[i]) << 18) | (B64_ALPHABET.indexOf(s[i + 1]) << 12) |
        (B64_ALPHABET.indexOf(s[i + 2]) << 6);
      out.push((n3 >>> 16) & 255, (n3 >>> 8) & 255);
    }
    return new Uint8Array(out);
  }

  function fnv1aHex(str) {
    var bytes = new TextEncoder().encode(String(str));
    var h = 0x811c9dc5;
    for (var i = 0; i < bytes.length; i++) {
      h ^= bytes[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return ("00000000" + h.toString(16)).slice(-8);
  }

  function stableStringify(value) {
    function ser(v, inArray) {
      if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
        return JSON.stringify(v);
      }
      if (Array.isArray(v)) {
        return "[" + v.map(function (x) { return ser(x, true); }).join(",") + "]";
      }
      if (typeof v === "object") {
        if (typeof v.toJSON === "function") return ser(v.toJSON(), inArray);
        var keys = Object.keys(v).sort();
        var parts = [];
        for (var i = 0; i < keys.length; i++) {
          var sv = ser(v[keys[i]], false);
          if (sv !== undefined) parts.push(JSON.stringify(keys[i]) + ":" + sv);
        }
        return "{" + parts.join(",") + "}";
      }
      return inArray ? "null" : undefined;
    }
    return ser(value, false);
  }

  function stripItemMeta(item) {
    var out = {};
    if (!isObj(item)) return out;
    Object.keys(item).forEach(function (k) {
      if (k !== "id" && k !== "uid" && k !== "updated_at") out[k] = item[k];
    });
    return out;
  }

  function contentJson(item) {
    return stableStringify(stripItemMeta(item));
  }

  function getWebCrypto() {
    var c = typeof globalThis !== "undefined" ? globalThis.crypto : null;
    if (!c || !c.subtle) throw new Error("WebCrypto SubtleCrypto is unavailable");
    return c;
  }

  async function deriveVaultId(passphrase) {
    var c = getWebCrypto();
    var raw = new TextEncoder().encode("navpulse-vault-id:v1:" + String(passphrase === undefined || passphrase === null ? "" : passphrase));
    var digest = await c.subtle.digest("SHA-256", raw);
    return b64uEncode(new Uint8Array(digest).slice(0, 16));
  }

  async function deriveAesKey(passphrase, saltBytes) {
    var c = getWebCrypto();
    var pass = String(passphrase === undefined || passphrase === null ? "" : passphrase);
    var baseKey = await c.subtle.importKey("raw", new TextEncoder().encode(pass), "PBKDF2", false, ["deriveKey"]);
    return c.subtle.deriveKey(
      { name: "PBKDF2", salt: saltBytes, iterations: 210000, hash: "SHA-256" },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"]
    );
  }

  async function encryptState(state, passphrase) {
    var c = getWebCrypto();
    var salt = new Uint8Array(16), iv = new Uint8Array(12);
    c.getRandomValues(salt);
    c.getRandomValues(iv);
    var key = await deriveAesKey(passphrase, salt);
    var plain = new TextEncoder().encode(JSON.stringify(state));
    var ct = await c.subtle.encrypt({ name: "AES-GCM", iv: iv }, key, plain);
    return { v: 1, salt: b64uEncode(salt), iv: b64uEncode(iv), ct: b64uEncode(new Uint8Array(ct)) };
  }

  function decodeBlobField(value, label, isCiphertext) {
    if (typeof value !== "string" || value.length === 0) throw new Error("Invalid blob " + label);
    var bytes;
    try { bytes = b64uDecode(value); } catch (e) { throw new Error("Invalid blob base64url for " + label); }
    if (b64uEncode(bytes) !== value.replace(/=+$/, "")) {
      if (isCiphertext) throw new Error("BAD_PASSPHRASE: non-canonical ciphertext encoding");
      throw new Error("Non-canonical blob base64url for " + label);
    }
    return bytes;
  }

  async function decryptState(blob, passphrase) {
    if (!isObj(blob) || blob.v !== 1) throw new Error("Invalid encrypted blob: expected v=1 object");
    var salt = decodeBlobField(blob.salt, "salt", false);
    var iv = decodeBlobField(blob.iv, "iv", false);
    var ct = decodeBlobField(blob.ct, "ct", true);
    if (salt.length !== 16) throw new Error("Invalid blob salt length");
    if (iv.length !== 12) throw new Error("Invalid blob iv length");
    if (ct.length < 16) throw new Error("Invalid blob ciphertext length");

    var plainBuf;
    try {
      var key = await deriveAesKey(passphrase, salt);
      plainBuf = await getWebCrypto().subtle.decrypt({ name: "AES-GCM", iv: iv }, key, ct);
    } catch (e) {
      throw new Error("BAD_PASSPHRASE: wrong passphrase or tampered ciphertext");
    }
    var text = new TextDecoder().decode(plainBuf);
    try {
      return JSON.parse(text);
    } catch (e2) {
      throw new Error("Decrypted payload is not valid JSON");
    }
  }

  function mergeTsMaps(maps) {
    var out = {};
    maps.forEach(function (m) {
      if (!isObj(m)) return;
      Object.keys(m).forEach(function (k) {
        if (!isValidTs(m[k])) return;
        if (!hasOwn(out, k) || m[k] > out[k]) out[k] = m[k];
      });
    });
    return out;
  }

  function compareUid(a, b) {
    var ua = String(a.uid), ub = String(b.uid);
    return ua < ub ? -1 : (ua > ub ? 1 : 0);
  }

  function uniqueStrings(arr) {
    var out = [], seen = {};
    if (!Array.isArray(arr)) return out;
    for (var i = 0; i < arr.length; i++) {
      var v = arr[i];
      if (typeof v !== "string" || seen[v]) continue;
      seen[v] = true;
      out.push(v);
    }
    return out;
  }

  function makeGeneratedUid(col, item, fpCounts, used) {
    var base;
    if (col === "accounts") {
      base = "acc-" + fnv1aHex(stableStringify([item.name || "", item.channel_org || ""]));
    } else {
      var fpHash = fnv1aHex(contentJson(item));
      var occ = fpCounts[fpHash] || 0;
      fpCounts[fpHash] = occ + 1;
      base = "auto-" + SHORT_NAME[col] + "-" + fpHash + "#" + occ;
    }
    if (!used[base]) return base;
    var n = 1;
    while (used[base + "#" + n]) n++;
    return base + "#" + n;
  }

  function resolveListUids(list, col, prevList) {
    var n = list.length, i, j;
    var uids = new Array(n), used = {};
    for (i = 0; i < n; i++) {
      var existing = isObj(list[i]) ? list[i].uid : null;
      if (typeof existing === "string" && existing !== "") {
        uids[i] = existing;
        used[existing] = true;
      }
    }

    var prevCands = [];
    if (Array.isArray(prevList)) {
      var prevUids = resolveListUids(prevList, col, null).uids;
      for (j = 0; j < prevList.length; j++) {
        var pu = prevUids[j];
        prevCands.push({ uid: pu, fp: contentJson(prevList[j]), claimed: !!used[pu] });
      }
    }

    var fpCounts = {};
    for (i = 0; i < n; i++) {
      if (uids[i]) continue;
      var item = isObj(list[i]) ? list[i] : {};
      var fp = contentJson(item), matched = null;
      for (j = 0; j < prevCands.length; j++) {
        if (!prevCands[j].claimed && prevCands[j].fp === fp) { matched = prevCands[j]; break; }
      }
      if (matched) {
        matched.claimed = true;
        uids[i] = matched.uid;
      } else {
        uids[i] = makeGeneratedUid(col, item, fpCounts, used);
      }
      used[uids[i]] = true;
    }
    return { uids: uids };
  }

  function normalizeStateForSync(state, prevState, nowMs) {
    var src = isObj(state) ? state : {};
    var prev = isObj(prevState) ? prevState : null;
    var hasPrev = prev !== null;
    var tsNow = isValidTs(nowMs) ? nowMs : Date.now();
    var out = deepClone(src);
    var changed = false;

    var allCurrentUids = {};
    COLLECTIONS.forEach(function (col) {
      var list = Array.isArray(src[col]) ? src[col] : [];
      var prevHasColArray = !!(prev && Array.isArray(prev[col]));
      var prevList = prevHasColArray ? prev[col] : [];
      var prevByUid = Object.create(null), prevUidsList = [];
      if (hasPrev) {
        var prevUids = resolveListUids(prevList, col, null).uids;
        for (var pi = 0; pi < prevList.length; pi++) {
          var pu = prevUids[pi];
          if (!pu || hasOwn(prevByUid, pu)) continue;
          prevByUid[pu] = { item: prevList[pi], fp: contentJson(prevList[pi]) };
          prevUidsList.push(pu);
        }
      }

      var uids = resolveListUids(list, col, hasPrev ? prevList : null).uids;
      var curUidsInCol = {};
      var normalizedList = list.map(function (rawItem, idx) {
        var obj = isObj(rawItem) ? deepClone(rawItem) : {};
        var uid = uids[idx];
        obj.uid = uid;
        curUidsInCol[uid] = true;
        allCurrentUids[uid] = true;

        var pe = prevByUid[uid];
        var hasTs = obj.updated_at !== undefined && obj.updated_at !== null;
        if (!hasTs) {
          if (pe && pe.item.updated_at !== undefined && pe.item.updated_at !== null) obj.updated_at = pe.item.updated_at;
          else obj.updated_at = tsNow;
        }
        var fp = contentJson(obj);
        if (pe) {
          if (fp !== pe.fp) {
            obj.updated_at = tsNow;
            changed = true;
          }
        } else if (prevHasColArray) {
          changed = true;
        }
        return obj;
      });

      out[col] = normalizedList;
      if (hasPrev) {
        prevUidsList.forEach(function (pu) {
          if (!curUidsInCol[pu]) changed = true;
        });
      }
    });

    var tombs = mergeTsMaps([prev && prev._tombstones, src._tombstones]);
    COLLECTIONS.forEach(function (col) {
      if (!hasPrev) return;
      var prevList = Array.isArray(prev[col]) ? prev[col] : [];
      var prevUids = resolveListUids(prevList, col, null).uids;
      var curMap = {};
      out[col].forEach(function (it) { curMap[it.uid] = true; });
      prevUids.forEach(function (pu) {
        if (pu && !curMap[pu]) {
          if (tombs[pu] !== tsNow) changed = true;
          tombs[pu] = tsNow;
        }
      });
    });
    Object.keys(tombs).forEach(function (k) { if (allCurrentUids[k]) delete tombs[k]; });
    out._tombstones = tombs;

    var watch = uniqueStrings(src.watchlist);
    var prevWatch = prev && Array.isArray(prev.watchlist) ? prev.watchlist : [];
    var prevWatchSet = {};
    prevWatch.forEach(function (k) { prevWatchSet[k] = true; });
    var curWatchSet = {};
    watch.forEach(function (k) { curWatchSet[k] = true; });

    var added = mergeTsMaps([prev && prev._watch_added, src._watch_added]);
    var removed = mergeTsMaps([prev && prev._watch_removed, src._watch_removed]);
    var prevAdded = isObj(prev && prev._watch_added) ? prev._watch_added : {};
    watch.forEach(function (k) {
      if (!hasPrev) {
        added[k] = tsOr(src._watch_added && src._watch_added[k], tsNow);
      } else if (prevWatchSet[k]) {
        added[k] = tsOr(src._watch_added && src._watch_added[k], tsOr(prevAdded[k], tsNow));
      } else {
        added[k] = tsNow;
      }
      if (hasOwn(removed, k)) delete removed[k];
    });
    if (hasPrev) {
      Object.keys(prevWatchSet).forEach(function (k) {
        if (!curWatchSet[k]) {
          removed[k] = tsNow;
          changed = true;
        }
      });
    }
    out.watchlist = watch;
    out._watch_added = added;
    out._watch_removed = removed;

    var kvTs = mergeTsMaps([prev && prev._kv_ts, src._kv_ts]);
    KV_DICTS.forEach(function (dict) {
      var d = isObj(src[dict]) ? deepClone(src[dict]) : {};
      out[dict] = d;
      Object.keys(d).forEach(function (key) {
        var tk = dict + ":" + key;
        var srcTs = src._kv_ts && src._kv_ts[tk];
        if (!hasPrev) {
          kvTs[tk] = isValidTs(srcTs) ? srcTs : (isValidTs(kvTs[tk]) ? kvTs[tk] : tsNow);
          return;
        }
        var unchangedFromPrev = isObj(prev[dict]) && hasOwn(prev[dict], key) &&
          stableStringify(prev[dict][key]) === stableStringify(d[key]);
        if (unchangedFromPrev) {
          if (!isValidTs(kvTs[tk])) kvTs[tk] = tsNow;
          return;
        }
        kvTs[tk] = tsNow;
      });
    });
    out._kv_ts = kvTs;

    return { state: out, changed: changed };
  }

  function accountUidResolver(accounts) {
    var byIdKey = Object.create(null), byUidKey = Object.create(null);
    (accounts || []).forEach(function (a) {
      if (a.id !== undefined && a.id !== null) byIdKey[String(a.id)] = a.uid;
      byUidKey[String(a.uid)] = a.uid;
    });
    return function (accountId) {
      if (accountId === undefined || accountId === null || accountId === "") return null;
      var k = String(accountId);
      return hasOwn(byIdKey, k) ? byIdKey[k] : (hasOwn(byUidKey, k) ? byUidKey[k] : null);
    };
  }

  function numericUpdatedAt(item) {
    return isValidTs(item.updated_at) ? item.updated_at : 0;
  }

  function canonicalForCompare(state) {
    var n = normalizeStateForSync(state, null, 0).state;
    delete n.settings;
    delete n.onboarding_dismissed;
    delete n._rev;
    delete n._sync;
    delete n.next_id;
    delete n.alert_events;

    var resolveAcc = accountUidResolver(n.accounts);
    COLLECTIONS.forEach(function (col) {
      n[col].forEach(function (it) {
        delete it.id;
        if ((col === "transactions" || col === "balances") && it.account_id !== undefined && it.account_id !== null) {
          var au = resolveAcc(it.account_id);
          if (au) it.account_id = "@acc:" + au;
        }
      });
      n[col].sort(compareUid);
    });
    n.watchlist = n.watchlist.slice().sort();
    return n;
  }

  function mergeStates(localState, remoteState) {
    var rawL = isObj(localState) ? localState : {};
    var rawR = isObj(remoteState) ? remoteState : {};
    var L = normalizeStateForSync(rawL, null, 0).state;
    var R = normalizeStateForSync(rawR, null, 0).state;
    var conflicts = [];
    var lResolveAcc = accountUidResolver(L.accounts), rResolveAcc = accountUidResolver(R.accounts);

    var mergedTombs = mergeTsMaps([rawL._tombstones, rawR._tombstones, L._tombstones, R._tombstones]);
    var mergedAdded = mergeTsMaps([rawL._watch_added, rawR._watch_added, L._watch_added, R._watch_added]);
    var mergedRemoved = mergeTsMaps([rawL._watch_removed, rawR._watch_removed, L._watch_removed, R._watch_removed]);
    var mergedKvTs = mergeTsMaps([rawL._kv_ts, rawR._kv_ts, L._kv_ts, R._kv_ts]);

    function mergeFp(col, item, resolveAcc) {
      if ((col === "transactions" || col === "balances") && item.account_id !== undefined && item.account_id !== null) {
        var au = resolveAcc(item.account_id);
        if (au) {
          var c = deepClone(stripItemMeta(item));
          c.account_id = "@acc:" + au;
          return stableStringify(c);
        }
      }
      return contentJson(item);
    }

    function mergeCollection(col) {
      var lMap = Object.create(null), rMap = Object.create(null), uSeen = Object.create(null), uids = [];
      L[col].forEach(function (it) { lMap[it.uid] = it; uSeen[it.uid] = true; });
      R[col].forEach(function (it) { rMap[it.uid] = it; uSeen[it.uid] = true; });
      Object.keys(uSeen).sort().forEach(function (u) { uids.push(u); });

      var out = [];
      uids.forEach(function (uid) {
        var inL = hasOwn(lMap, uid), inR = hasOwn(rMap, uid);
        var chosen = null, side = "L";
        if (inL && inR) {
          var lItem = lMap[uid], rItem = rMap[uid];
          var lt = numericUpdatedAt(lItem), rt = numericUpdatedAt(rItem);
          if (lt > rt) { chosen = lItem; side = "L"; }
          else if (rt > lt) { chosen = rItem; side = "R"; }
          else {
            side = "L"; chosen = lItem;
            if (mergeFp(col, lItem, lResolveAcc) !== mergeFp(col, rItem, rResolveAcc)) conflicts.push({ uid: uid, collection: col });
          }
        } else if (inL) { chosen = lMap[uid]; side = "L"; }
        else { chosen = rMap[uid]; side = "R"; }

        var tombTs = hasOwn(mergedTombs, uid) ? mergedTombs[uid] : null;
        if (tombTs !== null && tombTs > numericUpdatedAt(chosen)) return;
        out.push({ uid: uid, item: deepClone(chosen), side: side });
      });
      out.sort(function (a, b) { return compareUid(a.item, b.item); });
      return out;
    }

    var accEntries = mergeCollection("accounts");
    accEntries.forEach(function (e, idx) { e.item.id = idx + 1; });
    var newAccIdByUid = {};
    accEntries.forEach(function (e) { newAccIdByUid[e.item.uid] = e.item.id; });

    function remapAndAssignIds(entries) {
      entries.forEach(function (e, idx) {
        var it = e.item;
        if (it.account_id !== undefined && it.account_id !== null) {
          var resolve = e.side === "R" ? rResolveAcc : lResolveAcc;
          var accUid = resolve(it.account_id);
          if (accUid && hasOwn(newAccIdByUid, accUid)) it.account_id = newAccIdByUid[accUid];
        }
        it.id = idx + 1;
      });
      return entries.map(function (e) { return e.item; });
    }

    function assignIdsOnly(entries) {
      entries.forEach(function (e, idx) { e.item.id = idx + 1; });
      return entries.map(function (e) { return e.item; });
    }

    var mergedCols = {
      accounts: accEntries.map(function (e) { return e.item; }),
      transactions: remapAndAssignIds(mergeCollection("transactions")),
      balances: remapAndAssignIds(mergeCollection("balances")),
      quotas: assignIdsOnly(mergeCollection("quotas")),
      rules: assignIdsOnly(mergeCollection("rules")),
      instruments_extra: (function () {
        var entries = mergeCollection("instruments_extra");
        var allNumericIds = entries.length > 0 && entries.every(function (e) {
          return typeof e.item.id === "number" && isFinite(e.item.id);
        });
        if (allNumericIds) entries.forEach(function (e, idx) { e.item.id = idx + 1; });
        return entries.map(function (e) { return e.item; });
      })(),
    };

    var mergedDicts = {}, mergedKvOut = mergeTsMaps([mergedKvTs]);
    KV_DICTS.forEach(function (dict) {
      var keySeen = {}, keys = [];
      Object.keys(L[dict]).forEach(function (k) { keySeen[k] = true; });
      Object.keys(R[dict]).forEach(function (k) { keySeen[k] = true; });
      Object.keys(keySeen).sort().forEach(function (k) { keys.push(k); });
      var outDict = {};
      keys.forEach(function (key) {
        var tk = dict + ":" + key;
        var inL = hasOwn(L[dict], key), inR = hasOwn(R[dict], key);
        var lt = tsOr(L._kv_ts[tk], 0), rt = tsOr(R._kv_ts[tk], 0);
        var val, winTs;
        if (inL && inR) {
          if (lt > rt) { val = L[dict][key]; winTs = lt; }
          else if (rt > lt) { val = R[dict][key]; winTs = rt; }
          else {
            val = L[dict][key]; winTs = lt;
            if (stableStringify(L[dict][key]) !== stableStringify(R[dict][key])) conflicts.push({ uid: key, collection: dict });
          }
        } else if (inL) { val = L[dict][key]; winTs = lt; }
        else { val = R[dict][key]; winTs = rt; }
        outDict[key] = deepClone(val);
        if (!isValidTs(mergedKvOut[tk]) || winTs > mergedKvOut[tk]) mergedKvOut[tk] = winTs;
      });
      mergedDicts[dict] = outDict;
    });

    var watchSeen = {}, watchUnion = [];
    L.watchlist.concat(R.watchlist).forEach(function (k) {
      if (!watchSeen[k]) { watchSeen[k] = true; watchUnion.push(k); }
    });
    var mergedWatch = watchUnion.filter(function (k) {
      if (!hasOwn(mergedRemoved, k)) return true;
      var addMax = Math.max(tsOr(mergedAdded[k], 0), 0);
      return !(mergedRemoved[k] > addMax);
    }).sort();

    var merged = deepClone(L);
    Object.keys(R).forEach(function (k) {
      if (!hasOwn(merged, k) && !LOCAL_PREF_KEYS[k]) merged[k] = deepClone(R[k]);
    });
    Object.keys(LOCAL_PREF_KEYS).forEach(function (k) {
      if (hasOwn(rawL, k)) merged[k] = deepClone(rawL[k]);
      else delete merged[k];
    });
    COLLECTIONS.forEach(function (col) { merged[col] = mergedCols[col]; });
    KV_DICTS.forEach(function (dict) { merged[dict] = mergedDicts[dict]; });
    merged.watchlist = mergedWatch;
    merged._tombstones = mergedTombs;
    merged._watch_added = mergedAdded;
    merged._watch_removed = mergedRemoved;
    merged._kv_ts = mergedKvOut;

    var maxEntityId = 0;
    COLLECTIONS.forEach(function (col) {
      merged[col].forEach(function (it) {
        if (typeof it.id === "number" && isFinite(it.id) && it.id > maxEntityId) maxEntityId = it.id;
      });
    });
    merged.next_id = Math.max(1, maxEntityId + 1, tsOr(L.next_id, 0), tsOr(R.next_id, 0));

    var canonMerged = canonicalForCompare(merged);
    var canonLocal = canonicalForCompare(rawL);
    var canonRemote = canonicalForCompare(rawR);
    var mergedStr = stableStringify(canonMerged);

    return {
      merged: merged,
      changedFromLocal: mergedStr !== stableStringify(canonLocal),
      changedFromRemote: mergedStr !== stableStringify(canonRemote),
      conflicts: conflicts,
    };
  }

  return {
    b64uEncode: b64uEncode,
    b64uDecode: b64uDecode,
    fnv1aHex: fnv1aHex,
    stableStringify: stableStringify,
    deriveVaultId: deriveVaultId,
    encryptState: encryptState,
    decryptState: decryptState,
    normalizeStateForSync: normalizeStateForSync,
    mergeStates: mergeStates,
  };
});
