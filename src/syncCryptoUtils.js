// ====================================================
// 🔐 端末同期の暗号化（PBKDF2 + AES-GCM）および
//    項目単位マージ（LWW-Element-Set + Tombstone）ユーティリティ
// ====================================================

export const ENCRYPTED_PREFIX = 'enc_v1:';
export const DEFAULT_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90日
export const DEFAULT_MAX_TOMBSTONES = 500;
const PBKDF2_ITERATIONS = 100000;
const SALT_DOMAIN = 'ep-pfa-papers-sync-v1:';

function getCryptoSubtle() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('Web Crypto API (crypto.subtle) が利用できません');
  }
  return c;
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(b64u) {
  let s = String(b64u || '').replace(/"/g, '').trim().replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function utf8ToBase64Url(str) {
  const bytes = new TextEncoder().encode(String(str || ''));
  return bytesToBase64Url(bytes);
}

export function base64UrlToUtf8(b64u) {
  const bytes = base64UrlToBytes(b64u);
  return new TextDecoder().decode(bytes);
}

/**
 * 同期コード（EP＋8文字）から PBKDF2-SHA256 により AES-GCM 256bit 鍵を導出する
 */
export async function deriveSyncKey(syncCode) {
  const normalized = String(syncCode || '').trim().toUpperCase();
  if (!normalized || normalized.length < 6) {
    throw new Error('無効な同期コードです');
  }
  const c = getCryptoSubtle();
  const enc = new TextEncoder();
  const keyMaterial = await c.subtle.importKey(
    'raw',
    enc.encode(normalized),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  const salt = enc.encode(`${SALT_DOMAIN}${normalized}`);
  return c.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * ペイロードオブジェクトを AES-GCM で暗号化し `enc_v1:<base64url>` 文字列を返す
 */
export async function encryptSyncPayload(payloadObj, syncCode) {
  const c = getCryptoSubtle();
  const key = await deriveSyncKey(syncCode);
  const iv = c.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const cipherBuf = await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  const cipherBytes = new Uint8Array(cipherBuf);
  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);
  return `${ENCRYPTED_PREFIX}${bytesToBase64Url(combined)}`;
}

/**
 * `enc_v1:` 形式の暗号文を復号してオブジェクトを返す（改ざん・鍵不一致時は例外送出）
 */
export async function decryptSyncPayload(rawStr, syncCode) {
  const s = String(rawStr || '').replace(/^"+|"+$/g, '').trim();
  if (!s.startsWith(ENCRYPTED_PREFIX)) {
    throw new Error('暗号化ペイロード形式ではありません');
  }
  const c = getCryptoSubtle();
  const key = await deriveSyncKey(syncCode);
  const combined = base64UrlToBytes(s.slice(ENCRYPTED_PREFIX.length));
  if (combined.length < 13) {
    throw new Error('暗号化ペイロードが破損しています');
  }
  const iv = combined.slice(0, 12);
  const ciphertext = combined.slice(12);
  const plainBuf = await c.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
  const jsonStr = new TextDecoder().decode(plainBuf);
  return JSON.parse(jsonStr);
}

/**
 * クラウドから取得した生文字列を復号・デコードする
 * - `enc_v1:` 形式 → AES-GCM 復号（失敗時は例外送出し、ローカル状態を保護）
 * - 旧平文形式（Base64Url または生JSON）→ 後方互換として読み取り、`wasLegacy: true` を返す
 */
export async function decodeSyncPayload(rawStr, syncCode) {
  const cleaned = String(rawStr || '').trim();
  if (!cleaned || cleaned === 'null') {
    return null;
  }
  const unquoted = cleaned.replace(/^"+|"+$/g, '').trim();
  if (unquoted.startsWith(ENCRYPTED_PREFIX)) {
    const data = await decryptSyncPayload(unquoted, syncCode);
    return { data, wasLegacy: false };
  }
  // 旧形式（ntfy.sh 生JSON または keyvalue Base64Url）
  try {
    if (cleaned.startsWith('{')) {
      const data = JSON.parse(cleaned);
      return { data, wasLegacy: true };
    }
    const jsonStr = base64UrlToUtf8(unquoted);
    const data = JSON.parse(jsonStr);
    return { data, wasLegacy: true };
  } catch (err) {
    throw new Error(`同期データの復号・解析に失敗しました: ${err?.message || err}`);
  }
}

/**
 * 配列または既存マップを項目単位マップ `{ [id]: { state: 'add'|'del', ts: number } }` へ正規化
 */
export function normalizeItemMap(mapOrArray, fallbackTs = 1) {
  const out = {};
  if (Array.isArray(mapOrArray)) {
    for (const rawId of mapOrArray) {
      const id = String(rawId || '').trim();
      if (id) out[id] = { state: 'add', ts: Number(fallbackTs) || 1 };
    }
    return out;
  }
  if (mapOrArray && typeof mapOrArray === 'object') {
    for (const [rawId, entry] of Object.entries(mapOrArray)) {
      const id = String(rawId || '').trim();
      if (!id || !entry || typeof entry !== 'object') continue;
      const state = entry.state === 'del' ? 'del' : 'add';
      const ts = Number(entry.ts) || Number(fallbackTs) || 1;
      out[id] = { state, ts };
    }
  }
  return out;
}

/**
 * 1項目の追加または削除（tombstone）をタイムスタンプ付きで記録する
 */
export function recordItemChange(itemMap, pmid, isActive, now = Date.now()) {
  const id = String(pmid || '').trim();
  const next = { ...(itemMap || {}) };
  if (!id) return next;
  const prevTs = Number(next[id]?.ts || 0);
  const ts = Math.max(Number(now) || Date.now(), prevTs + 1);
  next[id] = { state: isActive ? 'add' : 'del', ts };
  return next;
}

/**
 * 古い tombstone（削除記録）を保持期間と上限で掃除し、ペイロード肥大化を防ぐ
 */
export function pruneTombstones(
  itemMap,
  {
    now = Date.now(),
    tombstoneTtlMs = DEFAULT_TOMBSTONE_TTL_MS,
    maxTombstones = DEFAULT_MAX_TOMBSTONES
  } = {}
) {
  const cutoff = now - tombstoneTtlMs;
  const kept = {};
  const delEntries = [];

  for (const [id, entry] of Object.entries(itemMap || {})) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.state === 'del') {
      if ((Number(entry.ts) || 0) >= cutoff) {
        delEntries.push([id, { state: 'del', ts: Number(entry.ts) || 0 }]);
      }
    } else {
      kept[id] = { state: 'add', ts: Number(entry.ts) || 1 };
    }
  }

  // 上限超過時は新しい削除記録を優先保持
  delEntries.sort((a, b) => b[1].ts - a[1].ts);
  for (const [id, entry] of delEntries.slice(0, maxTombstones)) {
    kept[id] = entry;
  }

  return kept;
}

/**
 * 2つの項目マップを項目ごとに LWW マージ（同時刻は追加優先）し、tombstone を掃除する
 */
export function mergeItemMaps(localMap, remoteMap, opts = {}) {
  const lMap = normalizeItemMap(localMap, 1);
  const rMap = normalizeItemMap(remoteMap, 1);
  const merged = {};
  const allKeys = new Set([...Object.keys(lMap), ...Object.keys(rMap)]);

  for (const key of allKeys) {
    const l = lMap[key];
    const r = rMap[key];
    if (l && !r) {
      merged[key] = { ...l };
    } else if (!l && r) {
      merged[key] = { ...r };
    } else if (l.ts > r.ts) {
      merged[key] = { ...l };
    } else if (r.ts > l.ts) {
      merged[key] = { ...r };
    } else {
      // 同一タイムスタンプ時は add 優先（データ消失防止）
      merged[key] = { state: (l.state === 'add' || r.state === 'add') ? 'add' : 'del', ts: l.ts };
    }
  }

  return pruneTombstones(merged, opts);
}

/**
 * 項目マップから有効（state === 'add'）な ID 配列を抽出する
 */
export function extractActiveIds(itemMap) {
  return Object.entries(itemMap || {})
    .filter(([, entry]) => entry && entry.state === 'add')
    .map(([id]) => String(id));
}

/**
 * ローカル状態とクラウドペイロードを統合する（通常同期・mergeMode 共通ロジック）
 * - 既読・ブックマーク: 項目単位 CRDT（追加和集合 + tombstone LWW）
 * - 設定・お気に入り誌: タイムスタンプ後勝ち
 */
export function mergeSyncStates(localState, remotePayload, opts = {}) {
  const now = opts.now ?? Date.now();
  const localTs = Number(localState?.ts || 0);
  const remoteTs = Number(remotePayload?.ts || 0);

  const localReadMap = localState?.readMap
    ? normalizeItemMap(localState.readMap, localTs || 1)
    : normalizeItemMap(localState?.read || [], localTs || 1);
  const localBmMap = localState?.bookmarkMap
    ? normalizeItemMap(localState.bookmarkMap, localTs || 1)
    : normalizeItemMap(localState?.bookmarks || [], localTs || 1);

  const remoteReadMap = remotePayload?.rm
    ? normalizeItemMap(remotePayload.rm, remoteTs || 1)
    : normalizeItemMap(remotePayload?.r || [], remoteTs || 1);
  const remoteBmMap = remotePayload?.bm
    ? normalizeItemMap(remotePayload.bm, remoteTs || 1)
    : normalizeItemMap(remotePayload?.b || [], remoteTs || 1);

  const readMap = mergeItemMaps(localReadMap, remoteReadMap, { ...opts, now });
  const bookmarkMap = mergeItemMaps(localBmMap, remoteBmMap, { ...opts, now });
  const read = extractActiveIds(readMap);
  const bookmarks = extractActiveIds(bookmarkMap);

  // 設定・お気に入り誌はタイムスタンプ後勝ち
  const useRemotePrefs = remoteTs > localTs;
  const settings = useRemotePrefs && remotePayload?.settings
    ? { ...(localState?.settings || {}), ...remotePayload.settings }
    : (localState?.settings || null);
  const favoriteJournals = useRemotePrefs && Array.isArray(remotePayload?.favoriteJournals)
    ? [...remotePayload.favoriteJournals]
    : (Array.isArray(localState?.favoriteJournals) ? [...localState.favoriteJournals] : null);

  const nextTs = Math.max(localTs, remoteTs, now);

  return {
    v: 2,
    readMap,
    bookmarkMap,
    read,
    bookmarks,
    settings,
    favoriteJournals,
    ts: nextTs
  };
}

/**
 * クラウド送信用の v2 ペイロードを構築する（後方互換のため r/b 配列も同梱）
 */
export function buildSyncPayload({ readMap, bookmarkMap, settings = null, favoriteJournals = null, ts = Date.now() }) {
  const prunedRead = pruneTombstones(readMap, { now: ts });
  const prunedBm = pruneTombstones(bookmarkMap, { now: ts });
  const payload = {
    v: 2,
    r: extractActiveIds(prunedRead),
    b: extractActiveIds(prunedBm),
    rm: prunedRead,
    bm: prunedBm,
    ts
  };
  if (settings && typeof settings === 'object') payload.settings = settings;
  if (Array.isArray(favoriteJournals)) payload.favoriteJournals = favoriteJournals;
  return payload;
}
