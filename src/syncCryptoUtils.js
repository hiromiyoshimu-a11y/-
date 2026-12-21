// ====================================================
// 🔐 端末同期の暗号化（PBKDF2 ランダムsalt + AES-GCM / enc_v2）
//    識別子と鍵材料の分離（SHA-256 チャネルID導出）
//    および項目単位マージ（LWW-Element-Set + Tombstone）ユーティリティ
// ====================================================

export const ENCRYPTED_PREFIX_V1 = 'enc_v1:';
export const ENCRYPTED_PREFIX_V2 = 'enc_v2:';
export const ENCRYPTED_PREFIX = ENCRYPTED_PREFIX_V2;
export const NTFY_CHUNK_PREFIX = 'ep_chk:';
export const NTFY_MAX_CHUNK_LEN = 3200; // ntfy.sh 4KB上限に対して安全マージンを確保
export const NTFY_BASE_URLS = [
  'https://ntfy.envs.net',
  'https://ntfy.adminforge.de'
]; // 冗長送信先リスト（候補の追加・変更・ntfy.sh復帰はこの1か所で完結）
export const NTFY_PRIMARY_BASE_URL = NTFY_BASE_URLS[0];
export const NTFY_LEGACY_BASE_URLS = ['https://ntfy.sh']; // 移行期は旧ntfy.shからもGET poll併用（並列pull）
export const KV_MAX_URL_PATH_LEN = 250; // IIS/ASP.NET maxUrlLength(実上限260字: 257成功/261失敗)に対する安全上限
export const KV_IIS_HARD_PATH_LIMIT = 260; // IIS実測上限
export const KV_MAX_VALUE_LEN = 180; // 単一値上限（パス62字 + 180字 = 242字 <= 250字）
export const KV_CHUNK_DATA_LEN = 160; // チャンクデータ長（prefix最大11字込み171字、パス66+171=237字 <= 250字）
export const KV_MAX_URL_PAYLOAD_LEN = 250; // 後方互換エイリアス（パス長上限250字）
export const KV_CHUNK_META_PREFIX = 'kvchk_'; // 旧クライアント互換（total <= 20）
export const KV_CHUNK_META_PREFIX_V2 = 'kvchk2_'; // 拡張版（21 <= total <= 60）
export const KV_MAX_CHUNKS_LEGACY = 20;
export const KV_MAX_CHUNKS = 60; // 最大60チャンク（約9.6KB圧縮暗号文まで対応）
const COMPRESSED_MARKER_BYTE = 0x01; // 非JSON先頭バイト（旧非圧縮JSONは '{' = 0x7B）
export const SYNC_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'; // 32文字 (256 % 32 === 0: モジュロバイアスなし)
export const SYNC_CODE_RANDOM_LEN = 12; // EP + 12文字 = 14文字 (32^12 = 2^60 通り: 60bit)
export const DEFAULT_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90日
export const DEFAULT_MAX_TOMBSTONES = 500;
const PBKDF2_ITERATIONS = 100000;
const SALT_DOMAIN_V1 = 'ep-pfa-papers-sync-v1:';
const KEY_DOMAIN_V2 = 'ep-pfa-papers-enc-v2:';
const CHANNEL_DOMAIN_V2 = 'ep-pfa-papers-channel-v2:';
const CHANNEL_DOMAIN_V3 = 'ep-pfa-papers-channel-v3:';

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

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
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
 * 暗号学的乱数（crypto.getRandomValues）を用いて高強度な同期コード（EP + 12文字 = 60bit）を生成する
 */
export function generateSyncCode(randomLen = SYNC_CODE_RANDOM_LEN) {
  const c = getCryptoSubtle();
  const len = Math.max(8, Number(randomLen) || SYNC_CODE_RANDOM_LEN);
  const bytes = c.getRandomValues(new Uint8Array(len));
  let result = 'EP';
  for (let i = 0; i < len; i++) {
    result += SYNC_CODE_ALPHABET.charAt(bytes[i] % SYNC_CODE_ALPHABET.length);
  }
  return result;
}

/**
 * 同期コードの妥当性を検証する
 * 新規14文字（EP + 12文字）および旧10文字（EP + 8文字）の形式のみを受理し、
 * 6文字等の短い入力やEP接頭辞なし・不正文字は拒否する。
 */
export function isValidSyncCode(code) {
  const normalized = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^EP[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/.test(normalized)
    || /^EP[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(normalized);
}

/**
 * v3 チャネルID導出（PBKDF2-SHA256 100,000回反復・ドメイン分離）
 * 単一SHA-256によるオフライン全探索を防ぎ、コード長延長（60bit）と併せて現実的な復元を困難にする。
 */
export async function deriveSyncChannelIdV3(syncCode) {
  const normalized = String(syncCode || '').trim().toUpperCase();
  if (!normalized || normalized.length < 6) {
    throw new Error('無効な同期コードです');
  }
  const c = getCryptoSubtle();
  const enc = new TextEncoder();
  const keyMaterial = await c.subtle.importKey(
    'raw',
    enc.encode(`${CHANNEL_DOMAIN_V3}${normalized}`),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const salt = enc.encode(`${CHANNEL_DOMAIN_V3}salt:${normalized}`);
  const bits = await c.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    128
  );
  return bytesToHex(new Uint8Array(bits)).slice(0, 24);
}

/**
 * v2 チャネルID導出（旧フェーズ45の単一SHA-256互換・読み取り移行専用）
 */
export async function deriveSyncChannelIdV2(syncCode) {
  const normalized = String(syncCode || '').trim().toUpperCase();
  if (!normalized || normalized.length < 6) {
    throw new Error('無効な同期コードです');
  }
  const c = getCryptoSubtle();
  const digest = await c.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`${CHANNEL_DOMAIN_V2}${normalized}`)
  );
  return bytesToHex(new Uint8Array(digest)).slice(0, 24);
}

/**
 * デフォルトのチャネルID導出（v3 PBKDF2遅延導出）
 */
export const deriveSyncChannelId = deriveSyncChannelIdV3;

/**
 * v2 鍵導出：ドメイン分離された鍵材料 + 16バイトランダムsalt から PBKDF2-SHA256 で AES-GCM 256bit 鍵を導出
 */
export async function deriveSyncKeyV2(syncCode, saltBytes) {
  const normalized = String(syncCode || '').trim().toUpperCase();
  if (!normalized || normalized.length < 6) {
    throw new Error('無効な同期コードです');
  }
  if (!(saltBytes instanceof Uint8Array) || saltBytes.length < 16) {
    throw new Error('無効なsaltです');
  }
  const c = getCryptoSubtle();
  const enc = new TextEncoder();
  const keyMaterial = await c.subtle.importKey(
    'raw',
    enc.encode(`${KEY_DOMAIN_V2}${normalized}`),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return c.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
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
 * v1 鍵導出（旧 enc_v1 復号互換用）：決定的salt による PBKDF2-SHA256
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
  const salt = enc.encode(`${SALT_DOMAIN_V1}${normalized}`);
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

async function compressUtf8Bytes(rawBytes) {
  if (typeof globalThis.CompressionStream !== 'function') return null;
  try {
    const cs = new globalThis.CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(rawBytes);
    writer.close();
    const out = new Uint8Array(await new Response(cs.readable).arrayBuffer());
    return out;
  } catch {
    return null;
  }
}

async function decompressUtf8Bytes(compressedBytes) {
  if (typeof globalThis.DecompressionStream !== 'function') {
    throw new Error('DecompressionStream が利用できません');
  }
  const ds = new globalThis.DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(compressedBytes);
  writer.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

/**
 * ペイロードオブジェクトを（利用可能なら deflate-raw 圧縮したうえで）
 * ランダム16バイトsalt + ランダム12バイトIVの AES-GCM で暗号化し
 * `enc_v2:<base64url(salt16 || iv12 || ciphertext)>` を返す。
 * 旧非圧縮 enc_v2（先頭バイト '{' = 0x7B）と完全後方互換。
 */
export async function encryptSyncPayload(payloadObj, syncCode) {
  const c = getCryptoSubtle();
  const salt = c.getRandomValues(new Uint8Array(16));
  const iv = c.getRandomValues(new Uint8Array(12));
  const key = await deriveSyncKeyV2(syncCode, salt);
  const rawBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  let plaintext = rawBytes;
  const compressed = await compressUtf8Bytes(rawBytes);
  if (compressed && compressed.length + 1 < rawBytes.length) {
    const flagged = new Uint8Array(compressed.length + 1);
    flagged[0] = COMPRESSED_MARKER_BYTE;
    flagged.set(compressed, 1);
    plaintext = flagged;
  }
  const cipherBuf = await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  const cipherBytes = new Uint8Array(cipherBuf);
  const combined = new Uint8Array(salt.length + iv.length + cipherBytes.length);
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(cipherBytes, salt.length + iv.length);
  return `${ENCRYPTED_PREFIX_V2}${bytesToBase64Url(combined)}`;
}

/**
 * 旧 enc_v1 形式暗号化（後方互換テスト用）
 */
export async function encryptSyncPayloadV1(payloadObj, syncCode) {
  const c = getCryptoSubtle();
  const key = await deriveSyncKey(syncCode);
  const iv = c.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(payloadObj));
  const cipherBuf = await c.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
  const cipherBytes = new Uint8Array(cipherBuf);
  const combined = new Uint8Array(iv.length + cipherBytes.length);
  combined.set(iv, 0);
  combined.set(cipherBytes, iv.length);
  return `${ENCRYPTED_PREFIX_V1}${bytesToBase64Url(combined)}`;
}

/**
 * `enc_v2:` または `enc_v1:` 形式の暗号文を復号してオブジェクトを返す（改ざん・鍵不一致時は例外送出）
 */
export async function decryptSyncPayload(rawStr, syncCode) {
  const s = String(rawStr || '').replace(/^"+|"+$/g, '').trim();
  const c = getCryptoSubtle();

  if (s.startsWith(ENCRYPTED_PREFIX_V2)) {
    const combined = base64UrlToBytes(s.slice(ENCRYPTED_PREFIX_V2.length));
    if (combined.length < 29) {
      throw new Error('暗号化ペイロード(v2)が破損しています');
    }
    const salt = combined.slice(0, 16);
    const iv = combined.slice(16, 28);
    const ciphertext = combined.slice(28);
    const key = await deriveSyncKeyV2(syncCode, salt);
    const plainBuf = await c.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    const plainBytes = new Uint8Array(plainBuf);
    if (plainBytes.length > 1 && plainBytes[0] === COMPRESSED_MARKER_BYTE) {
      const decompressed = await decompressUtf8Bytes(plainBytes.slice(1));
      return JSON.parse(new TextDecoder().decode(decompressed));
    }
    return JSON.parse(new TextDecoder().decode(plainBytes));
  }

  if (s.startsWith(ENCRYPTED_PREFIX_V1)) {
    const combined = base64UrlToBytes(s.slice(ENCRYPTED_PREFIX_V1.length));
    if (combined.length < 13) {
      throw new Error('暗号化ペイロード(v1)が破損しています');
    }
    const iv = combined.slice(0, 12);
    const ciphertext = combined.slice(12);
    const key = await deriveSyncKey(syncCode);
    const plainBuf = await c.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
    const plainBytes = new Uint8Array(plainBuf);
    if (plainBytes.length > 1 && plainBytes[0] === COMPRESSED_MARKER_BYTE) {
      const decompressed = await decompressUtf8Bytes(plainBytes.slice(1));
      return JSON.parse(new TextDecoder().decode(decompressed));
    }
    return JSON.parse(new TextDecoder().decode(plainBytes));
  }

  throw new Error('暗号化ペイロード形式ではありません');
}

/**
 * クラウドから取得した生文字列を復号・デコードする
 * - `enc_v2:` → ランダムsalt AES-GCM 復号（wasLegacy: false）
 * - `enc_v1:` → 旧決定的salt AES-GCM 復号（wasLegacy: true、enc_v2 へ自動移行対象）
 * - 旧平文形式（Base64Url または生JSON）→ 後方互換読み取り（wasLegacy: true）
 */
export async function decodeSyncPayload(rawStr, syncCode) {
  const cleaned = String(rawStr || '').trim();
  if (!cleaned || cleaned === 'null') {
    return null;
  }
  const unquoted = cleaned.replace(/^"+|"+$/g, '').trim();
  if (unquoted.startsWith(ENCRYPTED_PREFIX_V2)) {
    const data = await decryptSyncPayload(unquoted, syncCode);
    return { data, wasLegacy: false, format: 'enc_v2' };
  }
  if (unquoted.startsWith(ENCRYPTED_PREFIX_V1)) {
    const data = await decryptSyncPayload(unquoted, syncCode);
    return { data, wasLegacy: true, format: 'enc_v1' };
  }
  try {
    if (cleaned.startsWith('{')) {
      const data = JSON.parse(cleaned);
      return { data, wasLegacy: true, format: 'legacy_plain' };
    }
    const jsonStr = base64UrlToUtf8(unquoted);
    const data = JSON.parse(jsonStr);
    return { data, wasLegacy: true, format: 'legacy_plain' };
  } catch (err) {
    throw new Error(`同期データの復号・解析に失敗しました: ${err?.message || err}`);
  }
}

/**
 * 暗号化済みペイロードが ntfy のサイズ上限（既定4KB）を超える場合に分割する。
 * 上限以内であれば単一要素配列 `[encrypted]` をそのまま返す（後方互換）。
 */
export function splitEncryptedPayloadForNtfy(encrypted, maxChunkLen = NTFY_MAX_CHUNK_LEN) {
  const s = String(encrypted || '');
  if (!s) return [];
  if (s.length <= maxChunkLen) return [s];
  const randBytes = getCryptoSubtle().getRandomValues(new Uint8Array(3));
  const batchId = `${Date.now().toString(36)}${bytesToHex(randBytes)}`;
  const total = Math.ceil(s.length / maxChunkLen);
  const chunks = [];
  for (let i = 0; i < total; i++) {
    const part = s.slice(i * maxChunkLen, (i + 1) * maxChunkLen);
    chunks.push(`${NTFY_CHUNK_PREFIX}${batchId}:${i + 1}/${total}:${part}`);
  }
  return chunks;
}

/**
 * ntfy から受信したメッセージ配列（古い順または新しい順）から、
 * 単一メッセージおよび分割チャンク（ep_chk:batchId:i/total:part）を再結合して
 * 新しい順の完全ペイロード文字列配列を返す。
 */
export function reassembleNtfyChunks(messages = []) {
  const complete = [];
  const batches = new Map();
  for (const raw of messages) {
    const msg = String(raw || '').trim();
    if (!msg) continue;
    if (msg.startsWith(NTFY_CHUNK_PREFIX)) {
      const m = msg.slice(NTFY_CHUNK_PREFIX.length).match(/^([a-z0-9]+):(\d+)\/(\d+):([\s\S]+)$/i);
      if (!m) continue;
      const batchId = m[1];
      const idx = parseInt(m[2], 10);
      const total = parseInt(m[3], 10);
      const part = m[4];
      if (!idx || !total || idx < 1 || idx > total) continue;
      if (!batches.has(batchId)) {
        batches.set(batchId, { total, parts: new Map(), lastOrder: complete.length });
      }
      const entry = batches.get(batchId);
      entry.parts.set(idx, part);
      if (entry.parts.size === entry.total) {
        let joined = '';
        for (let i = 1; i <= entry.total; i++) joined += entry.parts.get(i) || '';
        complete.push(joined);
        batches.delete(batchId);
      }
    } else {
      complete.push(msg);
    }
  }
  return complete.reverse();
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

/**
 * 同期コード再発行時に、旧コードの既読・ブックマーク・設定・お気に入り誌を欠損なく新コードへ引き継ぐ
 */
export function buildRegeneratedSyncState({ oldCode, newCode = generateSyncCode(), localState = {}, now = Date.now() }) {
  const normalizedOld = String(oldCode || '').trim().toUpperCase();
  let nextCode = String(newCode || '').trim().toUpperCase();
  if (!nextCode || nextCode === normalizedOld) {
    nextCode = generateSyncCode();
  }
  const ts = Math.max(Number(localState?.ts || 0) + 1, Number(now) || Date.now());
  const readMap = localState?.readMap
    ? normalizeItemMap(localState.readMap, ts)
    : normalizeItemMap(localState?.read || [], ts);
  const bookmarkMap = localState?.bookmarkMap
    ? normalizeItemMap(localState.bookmarkMap, ts)
    : normalizeItemMap(localState?.bookmarks || [], ts);
  const settings = localState?.settings && typeof localState.settings === 'object'
    ? { ...localState.settings }
    : null;
  const favoriteJournals = Array.isArray(localState?.favoriteJournals)
    ? [...localState.favoriteJournals]
    : null;

  const payload = buildSyncPayload({ readMap, bookmarkMap, settings, favoriteJournals, ts });
  return {
    oldCode: normalizedOld,
    newCode: nextCode,
    ts,
    readMap: payload.rm,
    bookmarkMap: payload.bm,
    read: payload.r,
    bookmarks: payload.b,
    settings,
    favoriteJournals,
    payload
  };
}

/**
 * コード再発行を原子的に実行し、送信失敗時はコードと項目マップ・タイムスタンプを送信前スナップショットへ完全復元する
 */
export async function attemptRegenerateSyncCode({ oldCode, localState = {}, pushFn, newCode, now = Date.now() }) {
  const snapshot = {
    code: String(oldCode || '').trim().toUpperCase(),
    ts: Number(localState?.ts || 0),
    readMap: JSON.parse(JSON.stringify(localState?.readMap || {})),
    bookmarkMap: JSON.parse(JSON.stringify(localState?.bookmarkMap || {})),
    settings: localState?.settings ? { ...localState.settings } : null,
    favoriteJournals: Array.isArray(localState?.favoriteJournals) ? [...localState.favoriteJournals] : null
  };

  const regen = buildRegeneratedSyncState({ oldCode: snapshot.code, newCode, localState: snapshot, now });
  let pushed = false;
  try {
    pushed = Boolean(await pushFn(regen.newCode, regen.payload));
  } catch {
    pushed = false;
  }

  if (!pushed) {
    return {
      ok: false,
      code: snapshot.code,
      ts: snapshot.ts,
      readMap: snapshot.readMap,
      bookmarkMap: snapshot.bookmarkMap,
      read: extractActiveIds(snapshot.readMap),
      bookmarks: extractActiveIds(snapshot.bookmarkMap),
      settings: snapshot.settings,
      favoriteJournals: snapshot.favoriteJournals
    };
  }

  return {
    ok: true,
    code: regen.newCode,
    ts: regen.ts,
    readMap: regen.readMap,
    bookmarkMap: regen.bookmarkMap,
    read: regen.read,
    bookmarks: regen.bookmarks,
    settings: regen.settings,
    favoriteJournals: regen.favoriteJournals
  };
}

/**
 * 論文データJSONの妥当な形状を検証する（loadPaperData / syncWithCloud 共通）
 */
export function isValidPaperDataset(data) {
  return Boolean(data && Array.isArray(data.papers) && data.papers.length > 0);
}

/**
 * KV更新エンドポイントの完全URLを構築し、URL全体長・値長・URLパス安全文字を送信前に検証する
 * （keyvalue.immanuel.co は URLパス経由のため ':' や '.' を含むと HTTP 400 になる）
 */
export function isValidKvAppKey(appKey) {
  return /^[a-z0-9]{8}$/i.test(String(appKey || '').trim());
}

export function encodeKvPathSafeValue(raw) {
  const s = String(raw || '');
  if (s.startsWith(ENCRYPTED_PREFIX_V2)) return `enc_v2_${s.slice(ENCRYPTED_PREFIX_V2.length)}`;
  if (s.startsWith(ENCRYPTED_PREFIX_V1)) return `enc_v1_${s.slice(ENCRYPTED_PREFIX_V1.length)}`;
  return s;
}

export function decodeKvPathSafeValue(stored) {
  const s = String(stored || '').trim();
  if (s.startsWith('enc_v2_')) return `${ENCRYPTED_PREFIX_V2}${s.slice('enc_v2_'.length)}`;
  if (s.startsWith('enc_v1_')) return `${ENCRYPTED_PREFIX_V1}${s.slice('enc_v1_'.length)}`;
  return s;
}

export function buildKvUpdateUrl(appKey, keyOrChannelId, value, isRawKey = false) {
  const kvKey = isRawKey ? String(keyOrChannelId) : `ep3_${keyOrChannelId}`;
  return `https://keyvalue.immanuel.co/api/KeyVal/UpdateValue/${appKey}/${kvKey}/${value}`;
}

export function getUrlPathLength(url) {
  try {
    return new URL(String(url || '')).pathname.length;
  } catch {
    return String(url || '').length;
  }
}

export function isKvUrlWithinLimit(url, maxPathLen = KV_MAX_URL_PATH_LEN) {
  if (typeof url !== 'string' || !url) return false;
  return getUrlPathLength(url) <= maxPathLen;
}

export function validateKvValueForSend(value, fullUrl = '') {
  const v = String(value || '');
  if (!v) return { ok: false, reason: '空データ' };
  if (/[:./?#%\s]/.test(v)) {
    return { ok: false, reason: 'URLパス不安定文字を含む' };
  }
  if (fullUrl) {
    const pathLen = getUrlPathLength(fullUrl);
    if (pathLen > KV_MAX_URL_PATH_LEN) {
      return { ok: false, reason: `URLパス長超過(${pathLen}字 > 安全上限${KV_MAX_URL_PATH_LEN}字 / IIS上限${KV_IIS_HARD_PATH_LIMIT}字)` };
    }
  }
  if (v.length > KV_MAX_VALUE_LEN) {
    return { ok: false, reason: `値長超過(${v.length}字 > 上限${KV_MAX_VALUE_LEN}字)` };
  }
  return { ok: true, reason: '' };
}

/**
 * KV保存用にURLパス長≦250字基準で分割する（':' を '_' へ変換しURLパス安全化）
 * 180字以内なら単一保存（chunked: false）、超過時は160字データ片に分割。
 * total <= 20 は旧互換メタ（kvchk_）、21 <= total <= 60 は拡張メタ（kvchk2_）を使用。
 */
export function splitEncryptedPayloadForKv(encryptedStr, maxValLen = KV_MAX_VALUE_LEN, chunkDataLen = KV_CHUNK_DATA_LEN) {
  const safeVal = encodeKvPathSafeValue(encryptedStr);
  if (safeVal.length <= maxValLen) {
    return { chunked: false, metaValue: safeVal, chunks: [] };
  }
  const c = getCryptoSubtle();
  const batchBytes = c.getRandomValues(new Uint8Array(3));
  const batchId = bytesToHex(batchBytes);
  const parts = [];
  for (let i = 0; i < safeVal.length; i += chunkDataLen) {
    parts.push(safeVal.slice(i, i + chunkDataLen));
  }
  const total = parts.length;
  const metaPrefix = total <= KV_MAX_CHUNKS_LEGACY ? KV_CHUNK_META_PREFIX : KV_CHUNK_META_PREFIX_V2;
  const metaValue = `${metaPrefix}${batchId}_${total}`;
  const chunks = parts.map((part, idx) => ({
    index: idx,
    value: `c${idx}_${batchId}_${part}`
  }));
  return { chunked: true, batchId, total, metaValue, chunks };
}

/**
 * KVのメタ値を解析し、分割保存かどうかを判定する（kvchk_: 1..20 旧互換 / kvchk2_: 1..60 拡張版）
 */
export function parseKvChunkMeta(raw) {
  const m = String(raw || '').trim().match(/^(kvchk2?)_([a-f0-9]{4,16})_(\d{1,3})$/i);
  if (!m) return null;
  const prefix = m[1].toLowerCase();
  const total = Number(m[3]);
  const maxAllowed = prefix === 'kvchk2' ? KV_MAX_CHUNKS : KV_MAX_CHUNKS_LEGACY;
  if (!Number.isInteger(total) || total < 1 || total > maxAllowed) return null;
  return { batchId: m[2], total, version: prefix === 'kvchk2' ? 2 : 1 };
}

/**
 * KVチャンク配列（順序・batchId・欠落を厳格検証）を再結合し、元の暗号文へ戻す
 */
export function reassembleKvChunks(batchId, total, rawChunkValues = []) {
  if (!Array.isArray(rawChunkValues) || rawChunkValues.length !== total) {
    return { ok: false, reason: `チャンク数不足(${rawChunkValues?.length || 0}/${total})` };
  }
  const assembled = [];
  for (let i = 0; i < total; i++) {
    const val = String(rawChunkValues[i] || '').trim();
    const prefix = `c${i}_${batchId}_`;
    if (!val.startsWith(prefix)) {
      return { ok: false, reason: `チャンク${i}欠落または不整合` };
    }
    assembled.push(val.slice(prefix.length));
  }
  return { ok: true, value: decodeKvPathSafeValue(assembled.join('')) };
}

/**
 * HTTPステータスおよび例外から詳細なエラー分類文言を生成する
 * （CORS非許可応答ではfetch例外となりHTTP別メッセージが読めない前提でサーバ拒否の可能性を明示）
 */
export function classifySyncHttpError(status, err) {
  if (typeof status === 'number') {
    if (status === 400 || status === 413 || status === 414) {
      return `HTTP ${status}（パス長超過またはURL形式エラーの疑い）`;
    }
    if (status === 403) {
      return 'HTTP 403（サーバ拒否またはトラッキング防止・拡張機能による遮断）';
    }
    if (status === 429) {
      return 'HTTP 429（レート制限：しばらく時間をおいて再試行してください）';
    }
    return `HTTP ${status}`;
  }
  const msg = String(err?.name || err?.message || '');
  if (/AbortError|timeout/i.test(msg)) return 'タイムアウト';
  return '接続失敗（サーバ拒否〔IIS 400 / ntlb 403等〕・CORS非許可または通信遮断の可能性）';
}

/**
 * 復号・データ破損由来の例外かどうかを e.name と e.message の双方から判定する
 * （Web Crypto AES-GCM の DOMException name='OperationError' を接続失敗へ誤分類しない）
 */
export function isSyncDecryptionError(err) {
  if (!err) return false;
  const name = String(err?.name || '');
  const message = String(err?.message || '');
  if (name === 'OperationError' || name === 'InvalidCharacterError' || name === 'DataError') {
    return true;
  }
  return /OperationError|復号|破損|暗号化|Decryption|InvalidCharacterError/i.test(`${name} ${message}`);
}

/**
 * pull後の書き戻しpush完了時、送信側と取得側の部分失敗詳細を重複なく合成する
 */
export function formatPullPushStatusMessage({ pushMsg, pullPartialFailureDesc }) {
  const base = String(pushMsg || '');
  const pullDesc = String(pullPartialFailureDesc || '').trim();
  if (!pullDesc) return base;
  if (base.includes(`取得時一部経路失敗: ${pullDesc}`) || base.includes(`一部経路失敗: ${pullDesc})`) || base.includes(`一部経路失敗: ${pullDesc}）`)) {
    return base;
  }
  return `${base}（取得時一部経路失敗: ${pullDesc}）`;
}

/**
 * 両経路接続失敗時の診断案内メッセージを生成する（Firefox強化型トラッキング防止の対処手順を含む）
 */
export function formatAllChannelsFailedMessage(reasons) {
  const detail = String(reasons || '通信エラー').trim();
  return `同期サーバーに接続できませんでした（${detail}）。サーバ側拒否（IIS 400 / ntlb 403等）またはブラウザのトラッキング防止・拡張機能で通信が遮断されている可能性があります（Firefoxではアドレスバー左の盾アイコンから当サイトの強化型トラッキング防止をOFFにしてお試しください）`;
}

/**
 * デバウンス＋実行中ガード付きランナー（連続トグルでの並行push・ntfy 429・pull競合を防止）
 * 実行中に再要求が来た場合は完了後に最新状態で1回だけ再実行する
 */
export function createDebouncedSerialRunner(taskFn, delayMs = 400) {
  let timer = null;
  let inFlight = false;
  let pendingArgs = null;
  let hasPending = false;
  let idleResolvers = [];

  const notifyIdleIfDone = () => {
    if (!inFlight && !timer && !hasPending) {
      const list = idleResolvers;
      idleResolvers = [];
      for (const r of list) r();
    }
  };

  const execute = async (args) => {
    inFlight = true;
    try {
      await taskFn(...args);
    } finally {
      inFlight = false;
      if (hasPending) {
        const nextArgs = pendingArgs;
        pendingArgs = null;
        hasPending = false;
        await execute(nextArgs);
      } else {
        notifyIdleIfDone();
      }
    }
  };

  return {
    schedule(...args) {
      if (inFlight) {
        pendingArgs = args;
        hasPending = true;
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        execute(args);
      }, delayMs);
    },
    isBusy() {
      return Boolean(inFlight || timer || hasPending);
    },
    waitUntilIdle() {
      if (!inFlight && !timer && !hasPending) return Promise.resolve();
      return new Promise((resolve) => {
        idleResolvers.push(resolve);
      });
    },
    cancel() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      hasPending = false;
      pendingArgs = null;
      notifyIdleIfDone();
    }
  };
}
