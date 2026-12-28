/**
 * ⚡ カテーテル / パルスフィールドアブレーション 最新論文ナビ
 * モバイル・スマホ最適化 Web アプリケーション フロントエンド Script
 */

import { SplashScreen } from '@capacitor/splash-screen';
import { JOURNAL_SCHEDULES } from './journalScheduleData.js';
import { normalizeDoi, buildDoiUrl, extractTrialAndGroupMetadata, groupPapersByTopic } from './doiUtils.js';
import { isNonArticleRecord, hasPaperAbstract } from './nonArticleFilter.js';
import { YOUTUBE_CHANNEL_URL, REMOTE_YOUTUBE_VIDEO_URLS, getPaperYoutubeVideo, getYoutubeThumbnailUrl, setRuntimeYoutubeVideos } from './youtubeVideos.js';
import { findPaperByUrlParam, normalizeAbstractHeadings, getEffectiveSummary, matchesPaperSearch, isSubgroupSampleBadge, isCrossrefNoAbstract, isNewPaperWithinDays, getGroupNewStatus, matchesNewFilterForPaper, getEvidenceLevelMeta, matchesDesignFilter, computeFilterBarScrollState, normalizeDisplayJotai, normalizeMedicalTerms, computeDatasetQualityStats, formatDataUpdateBadgeText } from './paperDisplayUtils.js';
import { generateSyncCode, isValidSyncCode, deriveSyncChannelId, deriveSyncChannelIdV2, encryptSyncPayload, decodeSyncPayload, normalizeItemMap, recordItemChange, extractActiveIds, mergeSyncStates, buildSyncPayload, buildRegeneratedSyncState, attemptRegenerateSyncCode, splitEncryptedPayloadForNtfy, reassembleNtfyChunks, NTFY_BASE_URLS, NTFY_PRIMARY_BASE_URL, NTFY_LEGACY_BASE_URLS, KV_MAX_URL_PATH_LEN, KV_MAX_URL_PAYLOAD_LEN, KV_MAX_CHUNKS, isValidPaperDataset, isValidKvAppKey, decodeKvPathSafeValue, buildKvUpdateUrl, isKvUrlWithinLimit, validateKvValueForSend, splitEncryptedPayloadForKv, parseKvChunkMeta, reassembleKvChunks, classifySyncHttpError, isSyncDecryptionError, formatPullPushStatusMessage, formatAllChannelsFailedMessage, createDebouncedSerialRunner } from './syncCryptoUtils.js';

let allPapers = [];
let latestDatasetMeta = null;
let bookmarks = JSON.parse(localStorage.getItem('ep_paper_bookmarks') || '[]');
let readPapers = JSON.parse(localStorage.getItem('ep_paper_read') || '[]');
let readItemMap = normalizeItemMap(
  JSON.parse(localStorage.getItem('ep_paper_read_map') || 'null') || readPapers,
  Number(localStorage.getItem('ep_user_state_ts') || 1)
);
let bookmarkItemMap = normalizeItemMap(
  JSON.parse(localStorage.getItem('ep_paper_bookmarks_map') || 'null') || bookmarks,
  Number(localStorage.getItem('ep_user_state_ts') || 1)
);
let currentFilterTab = 'all';
let currentDomainFilter = localStorage.getItem('ep_paper_domain_filter') || 'all';
let clinicalOnlyFilter = localStorage.getItem('ep_paper_clinical_only') === 'true';
let hideCrossrefNoAbstract = localStorage.getItem('ep_paper_hide_crossref_no_abs') === 'true';
let newOnlyFilter = localStorage.getItem('ep_paper_new_7d_only') === 'true';
let videoOnlyFilter = localStorage.getItem('ep_paper_video_only') === 'true';
let selectedJournals = null; // Set of selected journal keys. null = initial state (all selected)
let currentDetailPaper = null;

let deferredPrompt;

document.addEventListener('DOMContentLoaded', () => {
  initApp();
});

async function initApp() {
  // 大容量の論文キャッシュがlocalStorageを圧迫しiOSで他設定が消えるのを防ぐ
  try { localStorage.removeItem('ep_papers_cache'); } catch (_) {}
  initDeviceSyncCode(true);
  setupEventListeners();
  loadThemePreference();
  loadFontSizePreference();
  registerServiceWorker();
  setupPwaInstaller();
  initPullToRefresh();
  await loadPaperData();

  // スプラッシュスクリーンのスムーズなフェードアウト
  try {
    if (window.Capacitor) {
      await SplashScreen.hide({ fadeOutDuration: 500 });
    }
  } catch (e) {
    console.log('SplashScreen hide skipped:', e);
  }

  // 起動完了後、論文データ同期と端末間同期を並行実行し、結果確定後にそれぞれの状態を明示
  setTimeout(async () => {
    const [paperRes, deviceRes] = await Promise.allSettled([
      syncWithCloud(false),
      pullUserStateFromCloud(getSyncCode(), false, false, { notifyOnError: true })
    ]);
    const paperOk = paperRes.status === 'fulfilled' && paperRes.value === true;
    if (!paperOk) {
      console.warn('[Startup Sync] Paper data sync failed; showing current local dataset.');
    }
    if (deviceRes.status === 'rejected') {
      console.warn('[Startup Sync] Device sync rejected:', deviceRes.reason);
    }
  }, 500);

  // 別端末で操作した後に画面へ戻ってきた際にも自動同期（pushデバウンス/実行中は競合回避のためスキップ）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !debouncedPushRunner.isBusy()) {
      pullUserStateFromCloud(getSyncCode(), false, false);
    }
  });
}

function setSearchDrawerOpen(open, focusInput = false) {
  const drawer = document.getElementById('searchRevealDrawer');
  const searchInput = document.getElementById('searchInput');
  if (!drawer) return;

  if (open) {
    drawer.classList.add('is-open');
    drawer.setAttribute('aria-hidden', 'false');
    if (focusInput && searchInput) {
      setTimeout(() => {
        try { searchInput.focus(); } catch (_) {}
      }, 60);
    }
  } else {
    drawer.classList.remove('is-open');
    drawer.setAttribute('aria-hidden', 'true');
    if (searchInput && document.activeElement === searchInput) {
      searchInput.blur();
    }
  }
}

/**
 * 📲 下に引っ張って検索表示 & さらに引っ張って更新 (2段階 Pull to Search / Refresh)
 */
function initPullToRefresh() {
  const ptrEl = document.getElementById('pullToRefresh');
  const ptrIcon = document.getElementById('ptrIcon');
  const ptrText = document.getElementById('ptrText');
  if (!ptrEl || !ptrIcon || !ptrText) return;

  let startY = 0;
  let isTracking = false;
  let isRefreshing = false;
  let maxPullDistance = 0;
  const THRESHOLD = 85; // ピクセル（誤作動防止のため少し深めに設定）
  const SEARCH_PULL_THRESHOLD = 20;

  // 検索バー開閉ボタン・閉じるボタン・スクロール自動収納
  const toggleSearchBtn = document.getElementById('toggleSearchBtn');
  if (toggleSearchBtn) {
    toggleSearchBtn.addEventListener('click', () => {
      const drawer = document.getElementById('searchRevealDrawer');
      const isOpen = drawer && drawer.classList.contains('is-open');
      setSearchDrawerOpen(!isOpen, !isOpen);
    });
  }

  const closeSearchDrawerBtn = document.getElementById('closeSearchDrawerBtn');
  if (closeSearchDrawerBtn) {
    closeSearchDrawerBtn.addEventListener('click', () => {
      setSearchDrawerOpen(false, false);
    });
  }

  window.addEventListener('scroll', () => {
    if (window.scrollY > 45) {
      const drawer = document.getElementById('searchRevealDrawer');
      const searchInput = document.getElementById('searchInput');
      if (drawer && drawer.classList.contains('is-open') && searchInput && !searchInput.value.trim() && document.activeElement !== searchInput) {
        setSearchDrawerOpen(false, false);
      }
    }
  }, { passive: true });

  window.addEventListener('touchstart', (e) => {
    if (isRefreshing) return;
    // ボタン・セレクト・入力欄などの操作要素やヘッダー上部のタップ時は引っ張り更新を無効化
    if (e.target && e.target.closest('button, select, input, a, .header-top, .header-actions')) {
      isTracking = false;
      return;
    }
    // 画面が最上部にあり、モーダルが開いていない場合のみ監視
    const isModalOpen = document.querySelector('.modal-overlay[style*="display: flex"]');
    if (window.scrollY <= 1 && !isModalOpen && e.touches.length === 1) {
      startY = e.touches[0].pageY;
      maxPullDistance = 0;
      isTracking = true;
    } else {
      isTracking = false;
    }
  }, { passive: true });

  window.addEventListener('touchmove', (e) => {
    if (!isTracking || isRefreshing) return;
    const currentY = e.touches[0].pageY;
    const diff = currentY - startY;

    // 25px以上の明確な下引っ張りのみ反応させる（わずかな指ブレでの誤発動防止）
    if (diff > 25 && window.scrollY <= 0) {
      // 指の引きに抵抗感（ダンピング）を付加
      const pullDistance = Math.min((diff - 25) * 0.45, 85);
      if (pullDistance > maxPullDistance) maxPullDistance = pullDistance;
      ptrEl.style.transition = 'none';
      ptrEl.style.transform = `translate(-50%, ${pullDistance}px)`;
      ptrEl.style.opacity = String(Math.min(pullDistance / 35, 1));

      if (pullDistance >= THRESHOLD * 0.7) {
        ptrIcon.textContent = '⬇️';
        ptrIcon.style.transform = 'rotate(180deg)';
        ptrText.textContent = '離して最新論文を更新';
        ptrEl.classList.add('ptr-ready');
      } else if (pullDistance >= SEARCH_PULL_THRESHOLD) {
        const drawer = document.getElementById('searchRevealDrawer');
        const isAlreadyOpen = drawer && drawer.classList.contains('is-open');
        ptrIcon.textContent = isAlreadyOpen ? '⬇️' : '🔍';
        ptrIcon.style.transform = 'rotate(0deg)';
        ptrText.textContent = isAlreadyOpen
          ? 'さらに下に引っ張って更新'
          : '離すと検索を表示（さらに引くと更新）';
        ptrEl.classList.remove('ptr-ready');
      } else {
        ptrIcon.textContent = '⬇️';
        ptrIcon.style.transform = 'rotate(0deg)';
        ptrText.textContent = '下に引っ張って検索 / 更新';
        ptrEl.classList.remove('ptr-ready');
      }
    } else if (diff < 0) {
      // 上にスクロールした場合は追従解除
      isTracking = false;
      maxPullDistance = 0;
      ptrEl.style.transition = 'transform 0.2s ease, opacity 0.2s ease';
      ptrEl.style.transform = 'translate(-50%, -130%)';
      ptrEl.style.opacity = '0';
    }
  }, { passive: true });

  window.addEventListener('touchend', async () => {
    if (!isTracking || isRefreshing) return;
    isTracking = false;

    if (ptrEl.classList.contains('ptr-ready')) {
      // 更新処理の実行
      isRefreshing = true;
      ptrEl.style.transition = 'transform 0.25s ease, opacity 0.25s ease';
      ptrEl.style.transform = 'translate(-50%, 55px)';
      ptrIcon.textContent = '🔄';
      ptrIcon.classList.add('ptr-spin');
      ptrText.textContent = '最新論文を同期中...';

      try {
        await window.syncWithCloud(true);
        if (typeof pullUserStateFromCloud === 'function') {
          await pullUserStateFromCloud(getSyncCode(), false, false);
        }
        ptrIcon.classList.remove('ptr-spin');
        ptrIcon.textContent = '✓';
        ptrText.textContent = '最新データに更新完了';
      } catch (err) {
        ptrIcon.classList.remove('ptr-spin');
        ptrIcon.textContent = '✓';
        ptrText.textContent = '更新完了';
      } finally {
        setTimeout(() => {
          ptrEl.style.transition = 'transform 0.35s ease, opacity 0.35s ease';
          ptrEl.style.transform = 'translate(-50%, -130%)';
          ptrEl.style.opacity = '0';
          setTimeout(() => {
            ptrEl.style.transition = '';
            ptrEl.classList.remove('ptr-ready');
            ptrIcon.textContent = '⬇️';
            ptrIcon.style.transform = 'rotate(0deg)';
            ptrText.textContent = '下に引っ張って更新';
            isRefreshing = false;
          }, 350);
        }, 700);
      }
    } else {
      // 閾値未満で指を離した場合：検索表示閾値を超えていれば検索バーを開く
      const shouldOpenSearch = maxPullDistance >= SEARCH_PULL_THRESHOLD;
      maxPullDistance = 0;
      ptrEl.style.transition = 'transform 0.25s ease, opacity 0.25s ease';
      ptrEl.style.transform = 'translate(-50%, -130%)';
      ptrEl.style.opacity = '0';
      setTimeout(() => {
        ptrEl.style.transition = '';
        ptrIcon.textContent = '⬇️';
        ptrIcon.style.transform = 'rotate(0deg)';
      }, 250);
      if (shouldOpenSearch) {
        setSearchDrawerOpen(true, true);
      }
    }
  });
}

// ====================================================
// 🔗 同期コード（新規14文字・旧10文字互換）による複数端末（iPhone / Mac / iPad / Android）同期機能
// ====================================================
const KV_APP_KEY = 'y3liigs4';

function generateTenCharCode() {
  return generateSyncCode();
}

function getSyncCode() {
  let code = localStorage.getItem('ep_sync_code');
  if (!code || code.length < 6) {
    code = generateTenCharCode();
    localStorage.setItem('ep_sync_code', code);
  }
  return code;
}

let lastSyncPayloadBytes = Number(localStorage.getItem('ep_last_sync_bytes') || 0);
let lastSyncStatusMsg = '';
let lastSyncStatusIsError = false;
const SYNC_FETCH_TIMEOUT_MS = 6000;

async function fetchWithTimeout(url, options = {}, timeoutMs = SYNC_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(tid);
  }
}

function classifyHttpError(status, err) {
  return classifySyncHttpError(status, err);
}

function initDeviceSyncCode(resetToPending = false) {
  const code = getSyncCode();
  const displayEl = document.getElementById('mySyncCodeDisplay');
  if (displayEl) displayEl.textContent = code;
  // 直近の同期結果がある場合は保持表示し、初回・コード切替時のみ「同期中...」とする
  if (!resetToPending && lastSyncStatusMsg) {
    updateSyncStatusUI(lastSyncStatusMsg, lastSyncStatusIsError);
  } else {
    updateSyncStatusUI('🔄 端末間同期：同期中...');
  }
}

function formatLastSyncTime(ts) {
  const n = Number(ts || 0);
  if (!n) return '未同期';
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return '未同期';
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function updateSyncStatusUI(statusMsg, isError = false) {
  lastSyncStatusMsg = statusMsg;
  lastSyncStatusIsError = Boolean(isError);
  const statusEl = document.getElementById('syncStatusText');
  const lastSyncTs = Number(localStorage.getItem('ep_last_sync_at') || 0);
  const sizeLabel = lastSyncPayloadBytes > 0 ? ` ｜ ペイロード ${lastSyncPayloadBytes.toLocaleString()}B` : '';
  if (statusEl) {
    statusEl.style.color = isError ? '#EF4444' : 'var(--text-muted)';
    statusEl.innerHTML = `
      <div>${escapeHtml(statusMsg)}</div>
      <div style="margin-top:4px; font-size:11px; color: var(--text-secondary);">
        🔒 AES-GCM暗号化：有効 ｜ 最終同期：${escapeHtml(formatLastSyncTime(lastSyncTs))}${sizeLabel} ｜ 既読 ${readPapers.length}件 / ブックマーク ${bookmarks.length}件
      </div>
    `;
  }
  const errBanner = document.getElementById('syncErrorBanner');
  if (errBanner) {
    // ステータス行（#syncStatusText）に集約表示し、モーダル内の同一文言2箇所重複を防止
    errBanner.style.display = 'none';
    errBanner.textContent = '';
  }
  const displayEl = document.getElementById('mySyncCodeDisplay');
  if (displayEl) {
    displayEl.textContent = getSyncCode();
  }
}

function persistItemMaps() {
  readPapers = extractActiveIds(readItemMap);
  bookmarks = extractActiveIds(bookmarkItemMap);
  try {
    localStorage.setItem('ep_paper_read', JSON.stringify(readPapers));
    localStorage.setItem('ep_paper_bookmarks', JSON.stringify(bookmarks));
    localStorage.setItem('ep_paper_read_map', JSON.stringify(readItemMap));
    localStorage.setItem('ep_paper_bookmarks_map', JSON.stringify(bookmarkItemMap));
  } catch (_) {}
}

function getLocalSyncPreferences() {
  return {
    settings: {
      fontSize: localStorage.getItem('ep_font_size') || 'normal',
      theme: localStorage.getItem('ep_theme') || 'dark',
      summaryVisibility: localStorage.getItem('ep_paper_summary_visibility') || 'show'
    },
    favoriteJournals: selectedJournals ? Array.from(selectedJournals) : null
  };
}

async function pushUserStateToCloud(code = getSyncCode(), overridePayload = null) {
  if (!code) return false;
  const ts = overridePayload?.ts || Date.now();
  const prevTs = localStorage.getItem('ep_user_state_ts');

  const prefs = getLocalSyncPreferences();
  const payload = overridePayload || buildSyncPayload({
    readMap: readItemMap,
    bookmarkMap: bookmarkItemMap,
    settings: prefs.settings,
    favoriteJournals: prefs.favoriteJournals,
    ts
  });

  let encrypted;
  let channelId;
  try {
    channelId = await deriveSyncChannelId(code);
    encrypted = await encryptSyncPayload(payload, code);
  } catch (encErr) {
    console.error('[Device Sync] Encryption failed:', encErr);
    if (prevTs !== null) localStorage.setItem('ep_user_state_ts', prevTs);
    updateSyncStatusUI('⚠️ 同期データの暗号化に失敗したため送信を中止しました（ローカル状態は保持されています）', true);
    showToast('⚠️ 同期暗号化エラー：送信を中止しました');
    return false;
  }

  lastSyncPayloadBytes = new TextEncoder().encode(encrypted).length;
  try { localStorage.setItem('ep_last_sync_bytes', String(lastSyncPayloadBytes)); } catch (_) {}
  updateSyncStatusUI(`☁️ 端末間同期：暗号化してクラウドへ保存中（${lastSyncPayloadBytes.toLocaleString()}B）...`);

  // 識別子分離（v3 PBKDF2遅延導出）：同期コード自体をURL・トピックに含めず、
  // KVパス長≦250字（IIS上限260字）＋URLパス安全文字種に合わせて分割保存し、プリフライト不要な単純リクエストで送信
  const kvPush = (async () => {
    if (!isValidKvAppKey(KV_APP_KEY)) {
      return { ok: false, channel: 'KV', reason: 'AppKey形式エラー（8桁英数字が必要）' };
    }
    const kvPlan = splitEncryptedPayloadForKv(encrypted);
    if (kvPlan.chunked && kvPlan.total > KV_MAX_CHUNKS) {
      return { ok: false, channel: 'KV', reason: `サイズ超過（チャンク数${kvPlan.total} > 上限${KV_MAX_CHUNKS}）` };
    }
    const baseKey = `ep3_${channelId}`;
    const chunkWrites = kvPlan.chunked
      ? kvPlan.chunks.map(c => ({ key: `${baseKey}_c${c.index}`, value: c.value }))
      : [];
    const metaWrite = { key: baseKey, value: kvPlan.metaValue };
    const allWrites = [...chunkWrites, metaWrite];

    // 送信前チェック（URLパス長<=250字・値長<=180字・URLパス不安定文字なし）
    for (const w of allWrites) {
      const kvUrl = buildKvUpdateUrl(KV_APP_KEY, w.key, w.value, true);
      const check = validateKvValueForSend(w.value, kvUrl);
      if (!check.ok || !isKvUrlWithinLimit(kvUrl, KV_MAX_URL_PATH_LEN)) {
        return { ok: false, channel: 'KV', reason: check.reason || `URLパス長超過(${kvUrl.length}文字)` };
      }
    }

    try {
      // チャンクは4並列バッチで高速保存し、全チャンク成功後にメタキーを更新
      const KV_CONCURRENCY = 4;
      for (let i = 0; i < chunkWrites.length; i += KV_CONCURRENCY) {
        const batch = chunkWrites.slice(i, i + KV_CONCURRENCY);
        const batchRes = await Promise.all(
          batch.map(w => fetchWithTimeout(buildKvUpdateUrl(KV_APP_KEY, w.key, w.value, true), { method: 'POST' }))
        );
        const failedRes = batchRes.find(r => !r.ok);
        if (failedRes) {
          return { ok: false, channel: 'KV', status: failedRes.status, reason: classifyHttpError(failedRes.status) };
        }
      }
      const metaUrl = buildKvUpdateUrl(KV_APP_KEY, metaWrite.key, metaWrite.value, true);
      const metaRes = await fetchWithTimeout(metaUrl, { method: 'POST' });
      if (!metaRes.ok) {
        return { ok: false, channel: 'KV', status: metaRes.status, reason: classifyHttpError(metaRes.status) };
      }
      return { ok: true, channel: 'KV', chunks: kvPlan.chunked ? kvPlan.total : 1 };
    } catch (err) {
      return { ok: false, channel: 'KV', reason: classifyHttpError(null, err) };
    }
  })();

  const ntfyPush = (async () => {
    const chunks = splitEncryptedPayloadForNtfy(encrypted);
    const errors = [];
    for (let idx = 0; idx < NTFY_BASE_URLS.length; idx++) {
      const baseUrl = NTFY_BASE_URLS[idx];
      const hostLabel = baseUrl.replace(/^https?:\/\//, '');
      let hostFailedReason = '';
      try {
        for (const chunk of chunks) {
          // 単純POST（text/plain・プリフライト不要）。主送信先失敗時は次候補へ自動フェイルオーバー
          const res = await fetchWithTimeout(
            `${baseUrl}/ep_pfa_s3_${channelId}`,
            { method: 'POST', body: chunk }
          );
          if (!res.ok) {
            hostFailedReason = classifyHttpError(res.status);
            break;
          }
        }
      } catch (err) {
        hostFailedReason = classifyHttpError(null, err);
      }
      if (!hostFailedReason) {
        const failoverLabel = idx > 0 ? `ntfy(代替:${hostLabel})` : 'ntfy';
        return { ok: true, channel: failoverLabel, chunks: chunks.length, failover: idx > 0, host: hostLabel };
      }
      errors.push(`${hostLabel}:${hostFailedReason}`);
    }
    return { ok: false, channel: 'ntfy', reason: errors.join(' / ') };
  })();

  const [kvRes, ntfyRes] = await Promise.all([kvPush, ntfyPush]);
  const succeeded = [kvRes, ntfyRes].filter(r => r.ok).map(r => r.channel);
  const failed = [kvRes, ntfyRes].filter(r => !r.ok).map(r => `${r.channel}:${r.reason}`);

  if (succeeded.length > 0) {
    localStorage.setItem('ep_user_state_ts', String(ts));
    localStorage.setItem('ep_last_sync_at', String(Date.now()));
    try { localStorage.setItem(`ep_sync_migrated_v3_${code}`, '1'); } catch (_) {}
    const partialNote = failed.length > 0 ? `（一部経路失敗: ${failed.join(', ')}）` : '';
    updateSyncStatusUI(`✅ 端末間同期完了（${succeeded.join('+')} / ${lastSyncPayloadBytes.toLocaleString()}B）${partialNote}`);
    return true;
  }

  console.warn('[Device Sync] Cloud push failed on all channels:', { kvRes, ntfyRes });
  if (prevTs !== null) localStorage.setItem('ep_user_state_ts', prevTs);
  const reasonText = failed.join(' / ');
  updateSyncStatusUI(`⚠️ ${formatAllChannelsFailedMessage(reasonText)}（ローカル状態は保持）`, true);
  showToast(`⚠️ 端末間同期に失敗しました（${reasonText}）`);
  return false;
}

const debouncedPushRunner = createDebouncedSerialRunner((code) => pushUserStateToCloud(code), 400);

async function fetchFromChannelEndpoints(kvKey, ntfyTopic, code, fromLegacyChannel) {
  const results = [];
  let decryptError = null;
  let kvError = null;
  let ntfyError = null;

  const p1 = (async () => {
    try {
      // キャッシュバスター付き単純GET（cache:'no-store'によるFirefoxプリフライト発動を回避）
      const res = await fetchWithTimeout(`https://keyvalue.immanuel.co/api/KeyVal/GetValue/${KV_APP_KEY}/${kvKey}?_=${Date.now()}`);
      if (res.ok) {
        const raw = (await res.text()).replace(/^"+|"+$/g, '').trim();
        if (raw && raw !== 'null') {
          let payloadStr = '';
          const chunkMeta = parseKvChunkMeta(raw);
          if (chunkMeta) {
            const chunkValues = new Array(chunkMeta.total).fill('');
            const KV_CONCURRENCY = 4;
            for (let i = 0; i < chunkMeta.total; i += KV_CONCURRENCY) {
              const indices = [];
              for (let j = i; j < Math.min(i + KV_CONCURRENCY, chunkMeta.total); j++) indices.push(j);
              const batchRes = await Promise.all(
                indices.map(idx => fetchWithTimeout(`https://keyvalue.immanuel.co/api/KeyVal/GetValue/${KV_APP_KEY}/${kvKey}_c${idx}?_=${Date.now()}`))
              );
              const failedRes = batchRes.find(r => !r.ok);
              if (failedRes) {
                kvError = classifyHttpError(failedRes.status);
                return;
              }
              const texts = await Promise.all(batchRes.map(r => r.text()));
              for (let k = 0; k < indices.length; k++) {
                const cRaw = texts[k].replace(/^"+|"+$/g, '').trim();
                chunkValues[indices[k]] = cRaw === 'null' ? '' : cRaw;
              }
            }
            const reassembled = reassembleKvChunks(chunkMeta.batchId, chunkMeta.total, chunkValues);
            if (!reassembled.ok) {
              kvError = `KVチャンク不整合（${reassembled.reason}）`;
              return;
            }
            payloadStr = reassembled.value;
          } else {
            // 単一保存（新パス安全形式 enc_v2_ および旧形式 enc_v2: / enc_v1: / 平文）後方互換
            payloadStr = decodeKvPathSafeValue(raw);
          }
          lastSyncPayloadBytes = new TextEncoder().encode(payloadStr).length;
          try { localStorage.setItem('ep_last_sync_bytes', String(lastSyncPayloadBytes)); } catch (_) {}
          const decoded = await decodeSyncPayload(payloadStr, code);
          if (decoded?.data && (Array.isArray(decoded.data.b) || decoded.data.bm)) {
            results.push({ ...decoded, fromLegacyChannel, source: 'KV' });
          }
        }
      } else {
        kvError = classifyHttpError(res.status);
      }
    } catch (e) {
      if (isSyncDecryptionError(e)) {
        decryptError = e;
      } else {
        kvError = classifyHttpError(null, e);
      }
    }
  })();

  const p2 = (async () => {
    // 移行期の二重pull：新送信先（ntfy.envs.net）と旧送信先（ntfy.sh）の両方から並列pollして旧メッセージも取りこぼさない
    const pollOneNtfyHost = async (baseUrl, isLegacyHost) => {
      try {
        const res = await fetchWithTimeout(`${baseUrl}/${ntfyTopic}/json?poll=1&since=all&_=${Date.now()}`);
        if (!res.ok) {
          return { ok: false, error: classifyHttpError(res.status), isLegacyHost };
        }
        const lines = (await res.text()).trim().split('\n').filter(Boolean);
        const rawMessages = [];
        for (const line of lines) {
          try {
            const evt = JSON.parse(line);
            if (evt && evt.message) rawMessages.push(evt.message);
          } catch (_) {}
        }
        const candidates = reassembleNtfyChunks(rawMessages);
        for (const candidate of candidates) {
          try {
            const decoded = await decodeSyncPayload(candidate, code);
            if (decoded?.data && (Array.isArray(decoded.data.b) || decoded.data.bm)) {
              lastSyncPayloadBytes = new TextEncoder().encode(candidate).length;
              try { localStorage.setItem('ep_last_sync_bytes', String(lastSyncPayloadBytes)); } catch (_) {}
              results.push({
                ...decoded,
                fromLegacyChannel: fromLegacyChannel || isLegacyHost,
                source: 'ntfy'
              });
              return { ok: true, found: true, isLegacyHost };
            }
          } catch (e) {
            if (isSyncDecryptionError(e)) {
              decryptError = e;
            }
          }
        }
        return { ok: true, found: false, isLegacyHost };
      } catch (e) {
        return { ok: false, error: classifyHttpError(null, e), isLegacyHost };
      }
    };

    // 全冗長候補（NTFY_BASE_URLS）＋移行期の旧ntfy.shへ並列pollし、どれか1つでも成功すれば取得
    const hosts = [
      ...NTFY_BASE_URLS.map((u, idx) => ({ baseUrl: u, isLegacyHost: false, isFailover: idx > 0 })),
      ...NTFY_LEGACY_BASE_URLS.filter(u => !NTFY_BASE_URLS.includes(u)).map(u => ({ baseUrl: u, isLegacyHost: true, isFailover: false }))
    ];
    const outcomes = await Promise.all(hosts.map(h => pollOneNtfyHost(h.baseUrl, h.isLegacyHost)));
    const activeOutcomes = outcomes.filter(o => !o.isLegacyHost);
    if (activeOutcomes.length > 0 && activeOutcomes.every(o => !o.ok)) {
      ntfyError = activeOutcomes.map(o => o.error).filter(Boolean).join(' / ') || '接続失敗';
    }
  })();

  await Promise.allSettled([p1, p2]);
  const networkFailedCount = (kvError ? 1 : 0) + (ntfyError ? 1 : 0);
  return { results, decryptError, networkFailedCount, kvError, ntfyError };
}

async function fetchCloudPayloads(code) {
  const channelIdV3 = await deriveSyncChannelId(code);
  const v3 = await fetchFromChannelEndpoints(`ep3_${channelIdV3}`, `ep_pfa_s3_${channelIdV3}`, code, false);
  let results = [...v3.results];
  let decryptError = v3.decryptError;
  // 現行チャネル（v3）の失敗を旧チャネル成功で上書き・隠蔽しないよう保持する
  const v3FailedParts = [v3.kvError ? `KV:${v3.kvError}` : null, v3.ntfyError ? `ntfy:${v3.ntfyError}` : null].filter(Boolean);
  let activeFailedParts = [...v3FailedParts];

  // 新識別子（v3）にデータがなく、まだ移行完了していない既存利用者のみ v2 → v1 の順で読み取って移行する
  const alreadyMigrated = localStorage.getItem(`ep_sync_migrated_v3_${code}`) === '1';
  if (results.length === 0 && !decryptError && !alreadyMigrated) {
    const channelIdV2 = await deriveSyncChannelIdV2(code);
    const v2 = await fetchFromChannelEndpoints(`ep2_${channelIdV2}`, `ep_pfa_s2_${channelIdV2}`, code, true);
    results = [...v2.results];
    if (!decryptError && v2.decryptError) decryptError = v2.decryptError;
    if (results.length > 0) {
      const v2Parts = [v2.kvError ? `KV:${v2.kvError}` : null, v2.ntfyError ? `ntfy:${v2.ntfyError}` : null].filter(Boolean);
      activeFailedParts = Array.from(new Set([...v3FailedParts, ...v2Parts]));
    }

    if (results.length === 0 && !decryptError) {
      const legacy = await fetchFromChannelEndpoints(`ep_${code}`, `ep_pfa_sync_${code}`, code, true);
      results = [...legacy.results];
      if (!decryptError && legacy.decryptError) decryptError = legacy.decryptError;
      if (results.length > 0) {
        const legParts = [legacy.kvError ? `KV:${legacy.kvError}` : null, legacy.ntfyError ? `ntfy:${legacy.ntfyError}` : null].filter(Boolean);
        activeFailedParts = Array.from(new Set([...v3FailedParts, ...legParts]));
      }
    }
  }

  if (results.length === 0) {
    if (decryptError) {
      throw new Error('同期データの復号に失敗しました（コード不一致またはデータ破損）');
    }
    if (v3.networkFailedCount >= 2) {
      throw new Error(formatAllChannelsFailedMessage(v3FailedParts.join(' / ')));
    }
    if (v3.networkFailedCount === 1) {
      return { emptyWithPartialFailure: true, failedDesc: v3FailedParts.join(', ') };
    }
    return null;
  }
  // KV・ntfy双方に候補がある場合はタイムスタンプ最新（同値ならKV優先）
  results.sort((a, b) => ((b.data?.ts || 0) - (a.data?.ts || 0)) || (a.source === 'KV' ? -1 : 1));
  return {
    ...results[0],
    partialFailureDesc: activeFailedParts.length > 0 ? activeFailedParts.join(', ') : ''
  };
}

async function pullUserStateFromCloud(code = getSyncCode(), mergeMode = false, showFeedback = false, options = {}) {
  if (!code) return false;
  updateSyncStatusUI('🔄 端末間同期：クラウドから取得中...');

  let fetched = null;
  try {
    fetched = await fetchCloudPayloads(code);
  } catch (err) {
    console.warn('[Device Sync] Cloud pull/decrypt failed:', err);
    updateSyncStatusUI(`⚠️ 端末間同期失敗：${err.message || '復号または通信エラー'}（ローカル状態は保持）`, true);
    if (showFeedback) {
      showToast(`⚠️ 端末間同期に失敗しました：${err.message || '通信エラー'}`);
    } else if (options.notifyOnError) {
      showToast('ℹ️ 端末間同期に接続できませんでした（同期モーダルで詳細を確認できます）');
    }
    return false;
  }

  const localTs = Number(localStorage.getItem('ep_user_state_ts') || 0);

  if (!fetched || fetched.emptyWithPartialFailure) {
    const partialMsg = fetched?.emptyWithPartialFailure ? `（一部経路失敗: ${fetched.failedDesc}）` : '';
    if (bookmarks.length > 0 || readPapers.length > 0 || showFeedback) {
      const ok = await pushUserStateToCloud(code);
      if (ok && showFeedback) {
        showToast(`✅ 同期コード「${code}」のデータを暗号化してクラウドに保存しました`);
      }
      return ok;
    } else {
      if (partialMsg) {
        updateSyncStatusUI(`⚠️ 端末間同期：クラウドデータなし${partialMsg}`, true);
        if (options.notifyOnError) {
          showToast(`ℹ️ 端末間同期の一部経路でエラーが発生しました${partialMsg}`);
        }
        return false;
      }
      // 未送信・未受信の空状態では ep_last_sync_at を更新せず待機中と明示
      updateSyncStatusUI('ℹ️ 端末間同期：待機中（送受信データなし・既読やブックマークを追加すると自動同期されます）');
      return true;
    }
  }

  const { data: cloudData, wasLegacy, fromLegacyChannel, partialFailureDesc, source } = fetched;
  const prefs = getLocalSyncPreferences();
  const prevReadKey = [...readPapers].sort().join(',');
  const prevBmKey = [...bookmarks].sort().join(',');

  // 通常同期・mergeMode 共通の項目単位マージ（追加和集合 + 削除tombstone LWW）
  const merged = mergeSyncStates(
    {
      readMap: readItemMap,
      bookmarkMap: bookmarkItemMap,
      settings: prefs.settings,
      favoriteJournals: prefs.favoriteJournals,
      ts: localTs
    },
    cloudData
  );

  readItemMap = merged.readMap;
  bookmarkItemMap = merged.bookmarkMap;
  persistItemMaps();
  localStorage.setItem('ep_user_state_ts', String(merged.ts));

  // 設定・お気に入り誌（タイムスタンプ後勝ち）
  if ((cloudData.ts || 0) > localTs && merged.settings) {
    if (merged.settings.fontSize) {
      localStorage.setItem('ep_font_size', merged.settings.fontSize);
      applyFontSize(merged.settings.fontSize);
    }
    if (merged.settings.theme) {
      localStorage.setItem('ep_theme', merged.settings.theme);
    }
  }

  const nextReadKey = [...readPapers].sort().join(',');
  const nextBmKey = [...bookmarks].sort().join(',');
  const stateChanged = prevReadKey !== nextReadKey || prevBmKey !== nextBmKey;

  if (stateChanged || mergeMode) {
    renderPapers();
  }

  // 旧平文/v1形式・旧識別子からの自動移行・連携時・ローカル更新時は新識別子へenc_v2で書き戻す
  const needPush = mergeMode || wasLegacy || fromLegacyChannel || localTs > (cloudData.ts || 0) || stateChanged;
  if (needPush) {
    const pushOk = await pushUserStateToCloud(code);
    if (pushOk && partialFailureDesc) {
      const mergedMsg = formatPullPushStatusMessage({
        pushMsg: lastSyncStatusMsg,
        pullPartialFailureDesc: partialFailureDesc
      });
      if (mergedMsg !== lastSyncStatusMsg) {
        updateSyncStatusUI(mergedMsg);
      }
    }
  } else {
    localStorage.setItem('ep_last_sync_at', String(Date.now()));
    try { localStorage.setItem(`ep_sync_migrated_v3_${code}`, '1'); } catch (_) {}
    const partialNote = partialFailureDesc ? `（一部経路失敗: ${partialFailureDesc}）` : '';
    updateSyncStatusUI(`✅ クラウドと最新状態で同期済み（${source || 'KV/ntfy'}）${partialNote}`);
  }

  if (mergeMode && showFeedback) {
    showToast(`🔗 コード「${code}」で暗号化連携完了！（既読 ${readPapers.length}件 / ブックマーク ${bookmarks.length}件）`);
  } else if (wasLegacy && showFeedback) {
    showToast('🔒 旧形式の同期データを暗号化形式へ自動移行しました');
  } else if (showFeedback || stateChanged) {
    showToast(stateChanged ? '🔄 別端末の既読・ブックマークをマージ同期しました' : '✅ 既読・ブックマークは最新の状態です');
  }
}

function loadFontSizePreference() {
  const size = localStorage.getItem('ep_font_size') || 'normal';
  applyFontSize(size);
  const select = document.getElementById('fontSizeSelect');
  if (select) select.value = size;
}

function applyFontSize(size) {
  document.body.classList.remove('font-small', 'font-normal', 'font-large', 'font-xlarge');
  document.body.classList.add(`font-${size}`);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js')
        .then(reg => {
          console.log('ServiceWorker registered:', reg.scope);
          reg.update();
        })
        .catch(err => console.log('ServiceWorker registration failed:', err));
    });
  }
}

function setupPwaInstaller() {
  const installBtn = document.getElementById('pwaInstallBtn');
  if (!installBtn) return;

  // デフォルトは非表示
  installBtn.style.display = 'none';

  // Android 端末のみ判定
  const isAndroid = /Android/i.test(navigator.userAgent);
  if (!isAndroid) {
    // iPhone / iPad / PC等ではボタンを非表示
    return;
  }

  // Android端末のみ beforeinstallprompt を検知してボタン表示
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    installBtn.style.display = 'inline-flex';
    console.log('PWA installer prompt captured for Android.');
  });

  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      console.log(`PWA install outcome: ${outcome}`);
      deferredPrompt = null;
      installBtn.style.display = 'none';
    } else {
      showAndroidInstallGuideModal();
    }
  });
}

function showAndroidInstallGuideModal() {
  const modalBody = document.getElementById('modalBody');
  modalBody.innerHTML = `
    <div style="text-align: center; padding: 10px 0;">
      <div style="font-size: 48px; margin-bottom: 8px;">🤖</div>
      <h3 style="font-size: 18px; font-weight: 700; color: var(--text-primary); margin-bottom: 12px;">Android アプリの追加方法</h3>
      
      <div style="background: var(--bg-secondary); border-radius: var(--radius-md); padding: 16px; text-align: left; margin-bottom: 16px; font-size: 13px; line-height: 1.8;">
        <p style="font-weight: 700; color: var(--accent-blue); margin-bottom: 6px;">Android (Chrome) での手順:</p>
        <ol style="padding-left: 20px;">
          <li>画面右上のメニューアイコン <strong>「⋮」</strong> (3点マーク) をタップ</li>
          <li><strong>「ホーム画面に追加」</strong> または <strong>「アプリをインストール」</strong> を選択</li>
          <li>「追加」を押すと、ホーム画面にアプリが追加されます！</li>
        </ol>
      </div>

      <button onclick="closeModal()" style="width: 100%; padding: 12px; background: var(--accent-blue); color: white; border: none; border-radius: var(--radius-sm); font-weight: 700; font-size: 14px; cursor: pointer;">
        閉じる
      </button>
    </div>
  `;
  document.getElementById('detailModal').style.display = 'flex';
}

// リモートクラウド上の最新論文URL (GitHub Raw / GitHub Pages)
const REMOTE_DATA_URLS = [
  'https://raw.githubusercontent.com/hiromiyoshimu-a11y/-/main/public/papers.json',
  'https://hiromiyoshimu-a11y.github.io/-/papers.json'
];

const YOUTUBE_VIDEO_CACHE_KEY = 'ep_youtube_videos_cache';

// 起動時にキャッシュ済みクラウド動画マップがあれば即復元
try {
  const cachedYt = JSON.parse(localStorage.getItem(YOUTUBE_VIDEO_CACHE_KEY) || 'null');
  if (cachedYt && typeof cachedYt === 'object') {
    setRuntimeYoutubeVideos(cachedYt);
  }
} catch {}

/**
 * クラウド上の最新 youtube_videos.json を取得して実行時動画マップを更新する。
 * iOSアプリ本体を再申請・再ビルドせず、GitHub push だけで「解説動画あり！」タグを自動反映する。
 */
async function fetchLatestYoutubeVideos(reRenderIfUpdated = true) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
  for (const remoteUrl of REMOTE_YOUTUBE_VIDEO_URLS) {
    try {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`${remoteUrl}?_=${Date.now()}`, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(tid);
      if (res.ok) {
        const parsed = await res.json();
        if (parsed && typeof parsed === 'object') {
          setRuntimeYoutubeVideos(parsed);
          try {
            localStorage.setItem(YOUTUBE_VIDEO_CACHE_KEY, JSON.stringify(parsed));
          } catch {}
          if (reRenderIfUpdated && allPapers.length > 0) {
            updateDomainChipCounts();
            renderPapers();
            if (currentDetailPaper && document.getElementById('detailModal')?.style.display === 'flex') {
              openDetail(String(currentDetailPaper.pmid));
            }
          }
          return true;
        }
      }
    } catch {}
  }
  return false;
}

/**
 * 論文データの読み込み (Network-First with Short Timeout: オンライン時は最新クラウドデータを優先取得し
 * 同梱旧データの残像表示を防止。オフライン・タイムアウト時は同梱 papers.json へフォールバック)
 */
async function loadPaperData() {
  const paperListEl = document.getElementById('paperList');
  // 解説動画リストも並行でクラウド最新化（失敗時はキャッシュ・同梱フォールバックを維持）
  fetchLatestYoutubeVideos(true);

  // 1. オンライン時は最新クラウド papers.json を優先取得（スケルトン維持のまま旧データ残像を防ぐ）
  let data = null;
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    for (const remoteUrl of REMOTE_DATA_URLS) {
      try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 3000);
        const res = await fetch(`${remoteUrl}?_=${Date.now()}`, { signal: controller.signal, cache: 'no-store' });
        clearTimeout(tid);
        if (res.ok) {
          const parsed = await res.json();
          if (isValidPaperDataset(parsed)) {
            data = parsed;
            break;
          }
        }
      } catch {}
    }
  }

  // 2. オフライン・クラウド取得失敗時は同梱 papers.json へフォールバック
  if (!data) {
    let currentPath = window.location.pathname;
    if (!currentPath.endsWith('/') && !currentPath.includes('.html')) {
      currentPath += '/';
    }
    const basePath = currentPath.substring(0, currentPath.lastIndexOf('/') + 1);

    const cacheBust = `t=${Date.now()}`;
    const localUrls = [
      `${window.location.origin}${basePath}papers.json?${cacheBust}`,
      `./papers.json?${cacheBust}`,
      'papers.json',
      '/papers.json'
    ];

    for (const url of localUrls) {
      try {
        const sep = url.includes('?') ? '&' : '?';
        const res = await fetch(`${url}${sep}_=${Date.now()}`);
        if (res.ok) {
          const parsed = await res.json();
          if (isValidPaperDataset(parsed)) {
            data = parsed;
            break;
          }
          console.warn('[Local Load] Invalid JSON shape from', url, '— trying next local fallback URL');
        }
      } catch {}
    }
  }

  if (isValidPaperDataset(data)) {
    applyPaperData(data);
  } else {
    paperListEl.innerHTML = `
      <div class="loading-state" style="text-align: center; padding: 28px 16px;">
        <p style="color: #EF4444; font-weight: 700; font-size: 16px;">⚠️ 論文データを読み込めませんでした</p>
        <p style="font-size: 12px; margin-top: 8px; color: var(--text-secondary);">
          通信環境を確認の上、同期ボタンを押してください。
        </p>
        <button onclick="syncWithCloud(true)" style="margin-top: 16px; padding: 10px 24px; background: var(--accent-blue); color: white; border: none; border-radius: 8px; font-weight: 600; cursor: pointer;">
          🔄 最新データを同期する
        </button>
      </div>
    `;
  }
}

const DEVICE_DOMAIN_RE = /(ペースメーカ|ペースメーカー|\bICD\b|\bS-ICD\b|\bEV-ICD\b|\bCRT-D\b|\bCRT-P\b|\bCRTD\b|\bCRTP\b|左脚領域ペーシング|左脚ペーシング|ヒス束ペーシング|刺激伝導系ペーシング|\bLBBAP\b|\bLBBP\b|\bHBP\b|\bCSP\b|心臓再同期療法|両心室ペーシング|リードレス|Micra|Aveir|房室ブロック|洞不全症候群|徐脈|植込み型除細動器|植込み型心臓モニタ|\bICM\b|\bILR\b|ループレコーダ|リード抜去|デバイス感染|pacemaker|pacing|leadless|cardiac resynchronization|conduction system pacing|left bundle branch|his bundle|defibrillator|bradycardia|atrioventricular block|sick sinus|lead extraction|loop recorder)/gi;
const EP_DOMAIN_RE = /(アブレーション|パルスフィールド|\bPFA\b|高周波|クライオ|冷凍凝固|電気生理学的検査|電気生理|\bEPS\b|マッピング|頻脈|頻拍|肺静脈隔離|\bPVI\b|心房細動|心房粗動|心房頻拍|上室|PSVT|AVNRT|AVRT|WPW|心室頻拍|心室細動|心室性期外収縮|心室期外収縮|左心耳|\bLAAO\b|\bPVC\b|\bVT\b|\bVF\b|\bAF\b|\bAFL\b|ablation|pulsed field|electrophysiolog|mapping|pulmonary vein|tachycardia|fibrillation|flutter|arrhythmia|supraventricular|premature ventricular)/gi;
const EP_SUPRAVENTRICULAR_RE = /(心房細動|心房粗動|心房頻拍|発作性上室|上室性|上室頻拍|肺静脈隔離|左心耳|\bLAAO\b|\bPVI\b|\bAF\b|\bAFL\b|\bAT\b|\bSVT\b|\bPSVT\b|\bAVNRT\b|\bAVRT\b|\bWPW\b|副伝導路|房室結節|atrial fibrillation|atrial flutter|atrial tachycardia|supraventricular|pulmonary vein|left atrial)/gi;
const EP_VENTRICULAR_RE = /(心室頻拍|心室細動|心室性期外収縮|心室期外収縮|心室性|心室不整脈|流出路|プルキンエ|乳頭筋|\bVT\b|\bVF\b|\bPVC\b|\bPVCs\b|\bRVOT\b|\bLVOT\b|ventricular tachycardia|ventricular fibrillation|premature ventricular|ventricular arrhythmia|outflow tract|brugada|ブルガダ|\bARVC\b)/gi;

const BASIC_DOMAIN_RE = /\b(?:mice|mouse|murine|rats|rat|porcine|swine|pig|pigs|canine|canines|dog|dogs|rabbit|rabbits|sheep|ovine|in vitro|ex vivo|cell line|cardiomyocyte|patch clamp|xenograft|knockout|transgenic|preclinical|animal model|large-animal model)\b/gi;

function classifyPaperDomain(paper) {
  if (paper._domain) return;
  if (paper.domainCategory) {
    paper._domain = paper.domainCategory;
    paper._epRegion = paper.epRegion || null;
    paper._domainBasis = paper.domainBasis || [];
    return;
  }
  const titleTxt = `${paper.title || ''} ${paper.titleJa || ''}`;
  const bodyTxt = `${paper.summaryJa || ''} ${paper.abstractJa || ''}`;
  if (paper.isBasicStudy || BASIC_DOMAIN_RE.test(titleTxt)) {
    paper._domain = 'basic';
    paper._epRegion = null;
    paper._domainBasis = Array.from(new Set((titleTxt.match(BASIC_DOMAIN_RE) || []).map(s => s.toLowerCase())));
    return;
  }
  const devMatches = [...(titleTxt.match(DEVICE_DOMAIN_RE) || []), ...(bodyTxt.match(DEVICE_DOMAIN_RE) || [])];
  const epMatches = [...(titleTxt.match(EP_DOMAIN_RE) || []), ...(bodyTxt.match(EP_DOMAIN_RE) || [])];
  const devScore = (titleTxt.match(DEVICE_DOMAIN_RE) || []).length * 3 + (bodyTxt.match(DEVICE_DOMAIN_RE) || []).length;
  const epScore = (titleTxt.match(EP_DOMAIN_RE) || []).length * 3 + (bodyTxt.match(EP_DOMAIN_RE) || []).length;

  if (devScore === 0 && epScore === 0) {
    paper._domain = 'basic';
    paper._epRegion = null;
    paper._domainBasis = ['unclassified'];
  } else if (devScore > epScore) {
    paper._domain = 'device';
    paper._epRegion = null;
    paper._domainBasis = Array.from(new Set(devMatches.map(s => s.toLowerCase()))).slice(0, 5);
  } else {
    paper._domain = 'ep';
    const svScore = (titleTxt.match(EP_SUPRAVENTRICULAR_RE) || []).length * 3 + (bodyTxt.match(EP_SUPRAVENTRICULAR_RE) || []).length;
    const vScore = (titleTxt.match(EP_VENTRICULAR_RE) || []).length * 3 + (bodyTxt.match(EP_VENTRICULAR_RE) || []).length;
    paper._epRegion = (vScore > svScore) ? 'ventricular' : 'supraventricular';
    paper._domainBasis = Array.from(new Set(epMatches.map(s => s.toLowerCase()))).slice(0, 5);
  }
}

function updateDomainChipCounts() {
  const bar = document.getElementById('domainFilterBar');
  if (!bar) return;
  const base = allPapers.filter(p => {
    if (clinicalOnlyFilter && p.isBasicStudy) return false;
    if (hideCrossrefNoAbstract && isCrossrefNoAbstract(p)) return false;
    return true;
  });
  const counts = {
    all: base.length,
    ep: base.filter(p => p._domain === 'ep').length,
    ep_sv: base.filter(p => p._domain === 'ep' && p._epRegion === 'supraventricular').length,
    ep_v: base.filter(p => p._domain === 'ep' && p._epRegion === 'ventricular').length,
    device: base.filter(p => p._domain === 'device').length,
    basic: base.filter(p => p._domain === 'basic').length
  };
  const labels = {
    all: 'すべて',
    ep: '🔥 EP/アブレーション',
    ep_sv: '🫀 上室性',
    ep_v: '⚡ 心室性',
    device: '🔋 デバイス',
    basic: '🧪 基礎・その他'
  };
  bar.querySelectorAll('.domain-pill-btn[data-domain]').forEach(btn => {
    const k = btn.dataset.domain;
    if (labels[k] !== undefined) {
      btn.textContent = `${labels[k]} (${counts[k] ?? 0})`;
    }
  });
  const videoBtn = document.getElementById('videoOnlyToggleBtn');
  if (videoBtn) {
    const videoCount = base.filter(p => Boolean(getPaperYoutubeVideo(p))).length;
    videoBtn.textContent = `🎬 動画解説あり (${videoCount})`;
  }
  if (typeof window._syncDomainBarScrollFade === 'function') {
    window._syncDomainBarScrollFade();
  }
}

function renderQualityDashboard() {
  const box = document.getElementById('qualityDashboardBox');
  if (!box) return;
  const stats = computeDatasetQualityStats(allPapers, latestDatasetMeta);
  const mismatchLabel = stats.abstractJaNumMismatch !== null ? `${stats.abstractJaNumMismatch}件` : '計測中';
  const diffNote = stats.hasSyncInfoDiff
    ? '<div style="margin-top:4px; color:#F59E0B;">※メタ情報と配列実数に差があるため、配列実数を表示しています</div>'
    : '';
  box.innerHTML = `
    <div style="display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:6px 12px;">
      <div><strong>総数</strong>：${stats.total.toLocaleString()}件</div>
      <div><strong>要約済み (ok)</strong>：${stats.ok.toLocaleString()}件</div>
      <div>・primary：${stats.primary.toLocaleString()}件</div>
      <div>・fallback：${stats.fallback.toLocaleString()}件</div>
      <div><strong>未生成 (抄録あり)</strong>：${stats.pendingWithAbstract.toLocaleString()}件</div>
      <div><strong>抄録なし</strong>：${stats.pendingNoAbstract.toLocaleString()}件</div>
      <div><strong>failed</strong>：${stats.failed.toLocaleString()}件</div>
      <div><strong>全訳数値欠落</strong>：${escapeHtml(mismatchLabel)}</div>
    </div>
    ${diffNote}
  `;
}

/**
 * 取得したデータをUIへ反映
 */
function applyPaperData(data, skipPopup = false) {
  allPapers = (data.papers || []).filter(p => !isNonArticleRecord(p));
  latestDatasetMeta = data.latestSyncInfo || null;
  allPapers.forEach(classifyPaperDomain);
  updateDomainChipCounts();
  updateJournalOptions();
  populatePeriodSelect();
  renderQualityDashboard();
  if (!skipPopup) {
    renderSyncNotificationBar(data);
  }
  renderJournalScheduleModal();

  const nowMs = Date.now();
  const newCount = allPapers.filter(p => isNewPaperWithinDays(p, nowMs, 7)).length;
  const unreadCount = allPapers.filter(p => !readPapers.includes(String(p.pmid))).length;
  const readCount = readPapers.length;

  const updatedBadgeEl = document.getElementById('updatedDateBadge');
  if (updatedBadgeEl) {
    const badgeInfo = formatDataUpdateBadgeText(data);
    updatedBadgeEl.textContent = badgeInfo.text;
    updatedBadgeEl.style.borderColor = badgeInfo.isStale ? 'rgba(245, 158, 11, 0.6)' : '';
  }
  const visibleBase = allPapers.filter(p => {
    if (clinicalOnlyFilter && p.isBasicStudy) return false;
    if (hideCrossrefNoAbstract && isCrossrefNoAbstract(p)) return false;
    return true;
  });
  const unreadVisibleCount = visibleBase.filter(p => !readPapers.includes(String(p.pmid))).length;
  const groupedAllCount = groupPapersByTopic(visibleBase).length;
  const countBadgeEl = document.getElementById('paperCountBadge');
  if (countBadgeEl) {
    countBadgeEl.textContent = visibleBase.length > groupedAllCount
      ? `📄 全${visibleBase.length.toLocaleString()}件（集約後 ${groupedAllCount.toLocaleString()}件表示・未読 ${unreadVisibleCount.toLocaleString()}件）`
      : `📄 未読 ${unreadVisibleCount.toLocaleString()}件 (既読 ${readCount.toLocaleString()}件)`;
  }

  const readTabBtn = document.getElementById('readTabBtn');
  if (readTabBtn) readTabBtn.textContent = `☑ 既読のみ (${readCount})`;
  const showAllTabBtn = document.getElementById('showAllTabBtn');
  if (showAllTabBtn) showAllTabBtn.textContent = `📋 全件表示 (${visibleBase.length})`;

  const newBadgeEl = document.getElementById('newCountBadge');
  if (newCount > 0) {
    newBadgeEl.textContent = `✨ 発行7日以内: ${newCount}件`;
    newBadgeEl.style.display = 'inline-block';
  } else {
    newBadgeEl.style.display = 'none';
  }
  const new7dBtn = document.getElementById('new7dToggleBtn');
  if (new7dBtn) {
    new7dBtn.textContent = `✨ 発行7日以内 (${newCount})`;
  }

  renderPapers();
  // 開いている詳細モーダルがある場合は最新データで再描画（旧データの残像防止）
  const detailModalEl = document.getElementById('detailModal');
  if (detailModalEl && detailModalEl.style.display === 'flex' && currentDetailPaper) {
    const refreshed = allPapers.find(p => String(p.pmid) === String(currentDetailPaper.pmid));
    if (refreshed) {
      window.openDetail(refreshed.pmid, { skipHistory: true });
    }
  } else {
    restorePaperFromUrl();
  }
  maybeShowOnboarding(newCount);
}

function maybeShowOnboarding(newCount) {
  try {
    if (localStorage.getItem('ep_onboarding_done') === 'true') return;
    if (new URLSearchParams(window.location.search).has('paper')) return;
    const modal = document.getElementById('onboardingModal');
    if (!modal) return;
    modal.style.display = 'flex';
    const finish = (tab) => {
      try { localStorage.setItem('ep_onboarding_done', 'true'); } catch (_) {}
      modal.style.display = 'none';
      if (tab === 'new' && newCount > 0) {
        currentFilterTab = 'new';
        const fs = document.getElementById('filterSelect');
        if (fs) fs.value = 'new';
        renderPapers();
      }
    };
    document.getElementById('startNewPapersBtn')?.addEventListener('click', () => finish('new'), { once: true });
    document.getElementById('startAllPapersBtn')?.addEventListener('click', () => finish('all'), { once: true });
    document.getElementById('closeOnboardingBtn')?.addEventListener('click', () => finish('all'), { once: true });
  } catch (_) {}
}

function getPaperAppUrl(pmid) {
  return `https://hiromiyoshimu-a11y.github.io/-/?paper=${encodeURIComponent(String(pmid))}`;
}

function restorePaperFromUrl() {
  try {
    const urlParams = new URLSearchParams(window.location.search);
    const hashMatch = window.location.hash.match(/paper=([^&]+)/);
    const param = urlParams.get('paper') || (hashMatch ? decodeURIComponent(hashMatch[1]) : '');
    if (!param) return;
    const match = findPaperByUrlParam(allPapers, param);
    if (!match) return;
    // 保存済み月フィルタ等で対象外であってもディープリンク時はフィルタを解除して確実にモーダルを開く
    const periodEl = document.getElementById('periodSelect');
    if (periodEl && periodEl.value !== '1y') {
      periodEl.value = '1y';
      renderPapers();
    }
    const modal = document.getElementById('detailModal');
    if (modal && modal.style.display === 'flex' && currentDetailPaper && String(currentDetailPaper.pmid) === String(match.pmid)) {
      return;
    }
    window.openDetail(match.pmid, { skipHistory: true });
  } catch (_) {}
}
window.restorePaperFromUrl = restorePaperFromUrl;

/**
 * クラウド（GitHub / サーバー）から最新論文データを自動同期
 */
window.syncWithCloud = async function(isManual = false) {
  const syncIcon = document.getElementById('syncIcon');
  const syncText = document.getElementById('syncText');

  if (syncIcon) syncIcon.style.transform = 'rotate(360deg)';
  if (syncText) syncText.textContent = '同期中...';

  // 解説動画マップもクラウドから最新取得
  fetchLatestYoutubeVideos(true);

  let latestData = null;
  for (const url of REMOTE_DATA_URLS) {
    try {
      console.log('[Cloud Sync] Checking remote url:', url);
      const res = await fetchWithTimeout(`${url}?_=${Date.now()}`, {}, SYNC_FETCH_TIMEOUT_MS);
      if (res.ok) {
        const parsed = await res.json();
        if (isValidPaperDataset(parsed)) {
          latestData = parsed;
          console.log('[Cloud Sync] Successfully fetched latest data from:', url);
          break;
        }
        console.warn('[Cloud Sync] Invalid JSON shape from', url, '— trying next fallback URL');
      } else {
        console.warn('[Cloud Sync] Non-OK HTTP status from', url, res.status);
      }
    } catch (e) {
      console.warn('[Cloud Sync] Failed from', url, e.message);
    }
  }

  if (syncIcon) {
    setTimeout(() => { syncIcon.style.transform = 'rotate(0deg)'; }, 600);
  }

  if (latestData && Array.isArray(latestData.papers) && latestData.papers.length > 0) {
    if (syncText) syncText.textContent = '最新同期';
    const prevCount = allPapers.length;
    applyPaperData(latestData, isManual);

    if (isManual) {
      showToast(`✅ 論文データ最新同期完了 (${latestData.papers.length}件)`);
    } else if (latestData.papers.length !== prevCount) {
      showToast(`✨ 最新論文データが更新されました (${latestData.papers.length}件)`);
    }
    return true;
  } else {
    if (syncText) syncText.textContent = '再同期';
    if (isManual) {
      showToast('⚠️ 論文データの取得に失敗しました。現在のデータを表示します。');
    } else if (allPapers.length > 0) {
      showToast('ℹ️ 論文データの自動更新に失敗しました（現在のデータを表示中）');
    }
    return false;
  }
};

const PREDEFINED_JOURNALS = [
  {
    key: 'jce',
    label: 'JCE（Journal of Cardiovascular Electrophysiology）',
    match: (t, a) => t.includes('cardiovasc') || a.includes('cardiovasc') || t.includes('jce') || a.includes('jce')
  },
  {
    key: 'jice',
    label: 'JICE（Journal of Interventional Cardiac Electrophysiology）',
    match: (t, a) => t.includes('interv card') || a.includes('interv card') || t.includes('jice') || a.includes('jice')
  },
  {
    key: 'heart_rhythm_o2',
    label: 'Heart Rhythm O2（Heart Rhythm O2）',
    match: (t, a) => t.includes('heart rhythm o2') || a.includes('heart rhythm o2')
  },
  {
    key: 'heart_rhythm',
    label: 'Heart Rhythm（Heart Rhythm）',
    match: (t, a) => (t.includes('heart rhythm') || a.includes('heart rhythm')) && !t.includes('case') && !a.includes('case') && !t.includes('o2') && !a.includes('o2')
  },
  {
    key: 'europace',
    label: 'EP Europace（Europace）',
    match: (t, a) => t.includes('europace') || a.includes('europace')
  },
  {
    key: 'jacc_ep',
    label: 'JACC EP（JACC: Clinical Electrophysiology）',
    match: (t, a) => t.includes('jacc') || a.includes('jacc')
  },
  {
    key: 'circ_ep',
    label: 'Circ EP（Circulation: Arrhythmia and Electrophysiology）',
    match: (t, a) => t.includes('circ arrhythm') || a.includes('circ arrhythm') || (t.includes('circulation') && t.includes('arrhythm'))
  },
  {
    key: 'circulation',
    label: 'Circulation（Circulation）',
    match: (t, a) => (t.includes('circulation') || a.includes('circulation')) && !t.includes('arrhythm') && !a.includes('arrhythm')
  },
  {
    key: 'ehj',
    label: 'EHJ（European Heart Journal）',
    match: (t, a) => t.includes('eur heart j') || a.includes('eur heart j') || t.includes('european heart') || a.includes('european heart')
  },
  {
    key: 'joa',
    label: 'JoA（Journal of Arrhythmia）',
    match: (t, a) => a.includes('j arrhythm') || t.startsWith('journal of arrhythmia')
  },
  {
    key: 'hr_case_rep',
    label: 'Heart Rhythm Case Rep（Heart Rhythm Case Reports）',
    match: (t, a) => t.includes('case rep') || a.includes('case rep')
  },
  {
    key: 'nejm',
    label: 'NEJM（The New England Journal of Medicine）',
    match: (t, a) => t.includes('engl j med') || a.includes('engl j med') || t.includes('new england') || a.includes('new england') || t.includes('nejm')
  },
  {
    key: 'nat_med',
    label: 'Nat Med（Nature Medicine）',
    match: (t, a) => t.includes('nat med') || a.includes('nat med') || t.includes('nature medicine')
  },
  {
    key: 'jama_cardiol',
    label: 'JAMA Cardiol（JAMA Cardiology）',
    match: (t, a) => t.includes('jama cardiol') || a.includes('jama cardiol')
  },
  {
    key: 'jama',
    label: 'JAMA（Journal of the American Medical Association）',
    match: (t, a) => (t.includes('jama') || a.includes('jama')) && !t.includes('cardiol') && !a.includes('cardiol')
  },
  {
    key: 'shindenzu',
    label: '心電図（日本不整脈心電学会学術誌『心電図』）',
    match: (t, a) => t.includes('心電図') || t.includes('shin-denzu') || a.includes('shin-denzu') || t.includes('shinzo') || a.includes('shinzo') || t.includes('electrocardiology')
  }
];

export function formatPubDateJa(dateStr) {
  if (!dateStr || dateStr === 'N/A') return '日付不明';
  const months = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
  const s = String(dateStr).trim();
  const full = s.match(/^(\d{4})-([A-Za-z]{3})-(\d{1,2})$/);
  if (full && months[full[2]]) return `${full[1]}年${months[full[2]]}月${Number(full[3])}日`;
  const ym = s.match(/^(\d{4})-([A-Za-z]{3})$/);
  if (ym && months[ym[2]]) return `${ym[1]}年${months[ym[2]]}月`;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (iso) return `${iso[1]}年${Number(iso[2])}月${Number(iso[3])}日`;
  const yOnly = s.match(/^(\d{4})$/);
  if (yOnly) return `${yOnly[1]}年`;
  return s;
}

export function getJournalDisplayName(paper) {
  if (!paper) return '';
  const t = (paper.journal || '').toLowerCase();
  const a = (paper.journalAbbr || '').toLowerCase();

  const found = PREDEFINED_JOURNALS.find(j => j.match(t, a));
  let label = '';
  if (found) {
    label = found.label;
  } else if (paper.journalAbbr && paper.journal && paper.journalAbbr.toLowerCase() !== paper.journal.toLowerCase()) {
    label = `${paper.journalAbbr}（${paper.journal}）`;
  } else {
    label = paper.journalAbbr || paper.journal || '';
  }

  // "Heart Rhythm（Heart Rhythm）" や "Circulation（Circulation）" の重複表記を除去
  const dupMatch = label.match(/^(.+?)（(.+?)）$/);
  if (dupMatch && dupMatch[1].trim().toLowerCase() === dupMatch[2].trim().toLowerCase()) {
    return dupMatch[1].trim();
  }
  return label;
}

function paperMatchesJournalFilter(paper) {
  if (!selectedJournals) return true;
  if (selectedJournals.size === 0) return false;

  const t = (paper.journal || '').toLowerCase();
  const a = (paper.journalAbbr || '').toLowerCase();

  for (const jKey of selectedJournals) {
    const predefined = PREDEFINED_JOURNALS.find(p => p.key === jKey);
    if (predefined) {
      if (predefined.match(t, a)) return true;
    } else {
      if (t.includes(jKey) || a.includes(jKey)) return true;
    }
  }
  return false;
}

function saveSelectedJournals() {
  if (selectedJournals) {
    localStorage.setItem('ep_selected_journals', JSON.stringify(Array.from(selectedJournals)));
  }
}

function updateJournalFilterLabel(totalCount) {
  const labelEl = document.getElementById('journalFilterLabel');
  if (!labelEl) return;
  const currentCount = selectedJournals ? selectedJournals.size : totalCount;
  if (currentCount >= totalCount) {
    labelEl.textContent = `対象誌: すべて選択中 (${totalCount}誌)`;
  } else if (currentCount === 0) {
    labelEl.textContent = `対象誌: 未選択 (0誌)`;
  } else if (currentCount === 1) {
    const singleKey = Array.from(selectedJournals)[0];
    const item = PREDEFINED_JOURNALS.find(p => p.key === singleKey);
    const label = item ? item.label : singleKey;
    labelEl.textContent = `対象誌: ${label}`;
  } else {
    labelEl.textContent = `対象誌: ${currentCount}誌選択中`;
  }
}

/**
 * 論文データに含まれるすべての雑誌を抽出し、複数選択チェックボックスリストを動的に更新
 */
function updateJournalOptions() {
  const checkboxListEl = document.getElementById('journalCheckboxList');
  if (!checkboxListEl) return;

  const addedKeys = new Set();
  const availableJournals = [];

  // 定義済み主要誌の集計
  PREDEFINED_JOURNALS.forEach(p => {
    const matchCount = allPapers.filter(paper => {
      const t = (paper.journal || '').toLowerCase();
      const a = (paper.journalAbbr || '').toLowerCase();
      return p.match(t, a);
    }).length;

    if (matchCount > 0) {
      availableJournals.push({ key: p.key, label: p.label, count: matchCount });
      addedKeys.add(p.key);
    }
  });

  // 未定義の雑誌があればその他として追加
  const extraCounts = {};
  allPapers.forEach(paper => {
    const t = (paper.journal || '').toLowerCase();
    const a = (paper.journalAbbr || '').toLowerCase();
    const isCovered = PREDEFINED_JOURNALS.some(p => p.match(t, a));
    if (!isCovered) {
      const j = (paper.journalAbbr || paper.journal || '').trim();
      if (j) extraCounts[j] = (extraCounts[j] || 0) + 1;
    }
  });

  Object.entries(extraCounts).forEach(([j, count]) => {
    const lowerKey = j.toLowerCase();
    availableJournals.push({ key: lowerKey, label: j, count: count });
  });

  // 初回ロードで未設定または保存されたキーが古い場合はすべて選択状態に初期化
  if (selectedJournals === null) {
    try {
      const savedJournals = localStorage.getItem('ep_selected_journals');
      if (savedJournals) {
        const parsed = JSON.parse(savedJournals);
        if (Array.isArray(parsed)) {
          const validKeys = new Set(availableJournals.map(j => j.key));
          const filtered = parsed.filter(k => validKeys.has(k));
          if (filtered.length > 0) {
            selectedJournals = new Set(filtered);
          }
        }
      }
    } catch (e) {
      selectedJournals = null;
    }
  }

  if (selectedJournals === null) {
    selectedJournals = new Set(availableJournals.map(j => j.key));
  }

  // チェックボックスHTMLを生成
  checkboxListEl.innerHTML = availableJournals.map(j => {
    const isChecked = selectedJournals.has(j.key);
    return `
      <label class="journal-check-item">
        <input type="checkbox" value="${escapeHtml(j.key)}" data-journal-key="${escapeHtml(j.key)}" ${isChecked ? 'checked' : ''}>
        <span class="item-label">${escapeHtml(j.label)}</span>
        <span class="item-count">${j.count}件</span>
      </label>
    `;
  }).join('');

  // 各チェックボックスの変更イベント
  checkboxListEl.querySelectorAll('input[type="checkbox"]').forEach(cb => {
    cb.addEventListener('change', (e) => {
      const key = e.target.dataset.journalKey;
      if (e.target.checked) {
        selectedJournals.add(key);
      } else {
        selectedJournals.delete(key);
      }
      saveSelectedJournals();
      updateJournalFilterLabel(availableJournals.length);
      renderPapers();
    });
  });

  updateJournalFilterLabel(availableJournals.length);
}

/**
 * 表示期間セレクター（過去◯ヶ月 & 1ヶ月ごとの月別）を動的生成
 */
function populatePeriodSelect() {
  const periodSelect = document.getElementById('periodSelect');
  if (!periodSelect) return;

  const savedVal = localStorage.getItem('ep_period') || '1y';

  let html = `
    <optgroup label="── 過去◯ヶ月 ──">
      <option value="1m">📅 過去1ヶ月</option>
      <option value="2m">📅 過去2ヶ月</option>
      <option value="3m">📅 過去3ヶ月</option>
      <option value="4m">📅 過去4ヶ月</option>
      <option value="5m">📅 過去5ヶ月</option>
      <option value="6m">📅 過去6ヶ月</option>
      <option value="1y">📅 過去1年間（全件）</option>
    </optgroup>
  `;

  // データから実際に存在する年月を降順で収集
  const monthMap = new Map();
  allPapers.forEach(paper => {
    const d = parsePubDateToDate(paper.pubDate);
    if (d) {
      const y = d.getFullYear();
      const m = d.getMonth() + 1;
      const key = `${y}-${String(m).padStart(2, '0')}`;
      monthMap.set(key, (monthMap.get(key) || 0) + 1);
    }
  });

  const sortedMonths = Array.from(monthMap.keys()).sort().reverse();
  if (sortedMonths.length > 0) {
    html += `<optgroup label="── 1ヶ月ごとの月別 ──">`;
    sortedMonths.forEach(ym => {
      const [year, month] = ym.split('-');
      const count = monthMap.get(ym);
      html += `<option value="month:${ym}">🗓️ ${year}年${parseInt(month, 10)}月 (${count}件)</option>`;
    });
    html += `</optgroup>`;
  }

  periodSelect.innerHTML = html;

  const validValues = Array.from(periodSelect.querySelectorAll('option')).map(o => o.value);
  if (validValues.includes(savedVal)) {
    periodSelect.value = savedVal;
  } else {
    periodSelect.value = '1y';
  }
}

function getCookieVal(name) {
  try {
    const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return match ? decodeURIComponent(match[1]) : '';
  } catch (_) {
    return '';
  }
}

function setCookieVal(name, value) {
  try {
    document.cookie = `${name}=${encodeURIComponent(value)}; max-age=31536000; path=/; SameSite=Lax`;
  } catch (_) {}
}

function isSyncNotifDismissed(syncDateKey, notifKey) {
  try {
    if (localStorage.getItem('ep_disable_sync_popup') === '1' || getCookieVal('ep_disable_sync_popup') === '1') {
      return true;
    }
    const dismissedDateLS = localStorage.getItem('ep_dismissed_sync_date') || '';
    const dismissedDateCK = getCookieVal('ep_dismissed_sync_date') || '';
    const maxDismissedDate = dismissedDateLS > dismissedDateCK ? dismissedDateLS : dismissedDateCK;
    // すでに同日またはより新しい日付の通知を閉じていれば、古いローカルデータでも再表示しない
    if (syncDateKey && maxDismissedDate && syncDateKey <= maxDismissedDate) {
      return true;
    }
    if (localStorage.getItem('ep_dismissed_sync_notif') === notifKey || getCookieVal('ep_dismissed_sync_notif') === notifKey) {
      return true;
    }
  } catch (_) {}
  return false;
}

function markSyncNotifDismissed(syncDateKey, notifKey) {
  try {
    if (syncDateKey) {
      const prevLS = localStorage.getItem('ep_dismissed_sync_date') || '';
      const prevCK = getCookieVal('ep_dismissed_sync_date') || '';
      const prevMax = prevLS > prevCK ? prevLS : prevCK;
      if (syncDateKey >= prevMax) {
        localStorage.setItem('ep_dismissed_sync_date', syncDateKey);
        setCookieVal('ep_dismissed_sync_date', syncDateKey);
      }
    }
    if (notifKey) {
      localStorage.setItem('ep_dismissed_sync_notif', notifKey);
      setCookieVal('ep_dismissed_sync_notif', notifKey);
    }
  } catch (_) {}
}

/**
 * 新着収集アナウンスのポップアップウィンドウ表示
 */
function renderSyncNotificationBar(data) {
  const modal = document.getElementById('syncAnnouncementModal');
  if (!modal) return;

  const newCount = data?.newCount || allPapers.filter(p => p.isNew).length;
  if (newCount <= 0) {
    modal.style.display = 'none';
    return;
  }

  // 同じ更新日（updatedAt）の通知は、件数変動やタスクキル再起動があっても1回しか自動表示しない
  const syncDateKey = String(data?.updatedAt || data?.latestSyncInfo?.syncDate || '').trim();
  const notifKey = `${syncDateKey || 'init'}_${newCount}`;
  if (isSyncNotifDismissed(syncDateKey, notifKey)) {
    modal.style.display = 'none';
    return;
  }
  modal.dataset.notifKey = notifKey;
  modal.dataset.syncDateKey = syncDateKey;
  markSyncNotifDismissed(syncDateKey, notifKey);

  // 最新収集メッセージ
  let msg = data?.latestSyncInfo?.message;
  if (!msg) {
    const newPapersList = allPapers.filter(p => p.isNew);
    const newSummarizedCount = newPapersList.filter(p => (p.summaryJa || '').trim().length > 0).length;
    const journalCounts = {};
    newPapersList.forEach(p => {
      const j = p.journalAbbr || p.journal || '主要誌';
      journalCounts[j] = (journalCounts[j] || 0) + 1;
    });
    const topJournals = Object.keys(journalCounts).slice(0, 3).join('・');
    msg = `${topJournals || '各主要誌'}から新着論文 ${newCount}件 を収集しました（うち要約完了 ${newSummarizedCount}件）。`;
  }

  const msgEl = document.getElementById('syncNotifMessage');
  if (msgEl) msgEl.textContent = msg;
  modal.style.display = 'flex';
}

/**
 * 掲載主要14誌の発売日・刊行スケジュール モーダルの描画
 */
function renderJournalScheduleModal() {
  const container = document.getElementById('journalScheduleContainer');
  if (!container) return;

  // 各雑誌ごとの現在のアブレーション論文収録件数と最新掲載日を算出
  const journalStats = new Map();
  allPapers.forEach(p => {
    const key = (p.journalAbbr || p.journal || '').toLowerCase();
    const curr = journalStats.get(key) || { count: 0, latestDate: '' };
    curr.count++;
    if (p.pubDate && (!curr.latestDate || p.pubDate > curr.latestDate)) {
      curr.latestDate = p.pubDate;
    }
    journalStats.set(key, curr);
  });

  container.innerHTML = JOURNAL_SCHEDULES.map(js => {
    let freqClass = 'monthly';
    if (js.frequency.includes('週刊')) freqClass = 'weekly';
    else if (js.frequency.includes('隔月')) freqClass = 'bimonthly';

    // 該当する収録データを探す
    let stats = { count: 0, latestDate: '' };
    for (const [k, v] of journalStats.entries()) {
      if (js.name.toLowerCase().includes(k) || k.includes(js.id) || (js.id === 'hr' && k.includes('heart rhythm'))) {
        stats.count += v.count;
        if (v.latestDate && (!stats.latestDate || v.latestDate > stats.latestDate)) {
          stats.latestDate = v.latestDate;
        }
      }
    }

    const titleHtml = js.homepageUrl
      ? `<a href="${escapeHtml(js.homepageUrl)}" target="_blank" rel="noopener noreferrer" style="color: inherit; text-decoration: none;"><span>📖</span> ${escapeHtml(js.name)} <span style="font-size: 11px; color: var(--accent-blue); font-weight: 600;">↗</span></a>`
      : `<span>📖</span> ${escapeHtml(js.name)}`;

    return `
      <div class="schedule-card">
        <div class="schedule-card-header">
          <div class="schedule-card-title">
            ${titleHtml}
          </div>
          <span class="schedule-card-freq ${freqClass}">${escapeHtml(js.frequency)}</span>
        </div>
        
        <div class="schedule-timing-row">
          <span class="schedule-timing-label">📅 発売・更新:</span>
          <span class="schedule-timing-value">${escapeHtml(js.releaseTiming)}</span>
        </div>

        <div class="schedule-card-details">
          <div><strong>🔬 主な注目領域:</strong> ${escapeHtml(js.epRelevance)}</div>
        </div>

        <div class="schedule-card-meta">
          <span>🏛️ ${escapeHtml(js.publisher)}</span>
          ${js.impactFactor !== 'N/A' ? `<span>📈 IF: ${escapeHtml(js.impactFactor)}</span>` : ''}
          ${stats.count > 0 ? `<span style="color: var(--accent-blue); font-weight: 700;">📄 収録: ${stats.count}件 ${stats.latestDate ? `(最新: ${stats.latestDate})` : ''}</span>` : ''}
          ${js.homepageUrl ? `<a href="${escapeHtml(js.homepageUrl)}" target="_blank" rel="noopener noreferrer" style="margin-left: auto; color: var(--accent-blue); font-weight: 700; text-decoration: none;">🌐 公式サイト ↗</a>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

/**
 * イベントリスナー設定
 */
function setupEventListeners() {
  const searchInput = document.getElementById('searchInput');
  const clearBtn = document.getElementById('clearSearch');

  searchInput.addEventListener('input', (e) => {
    clearBtn.style.display = e.target.value ? 'block' : 'none';
    renderPapers();
  });

  clearBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearBtn.style.display = 'none';
    renderPapers();
  });

  const filterSelect = document.getElementById('filterSelect');
  if (filterSelect) {
    filterSelect.addEventListener('change', (e) => {
      currentFilterTab = e.target.value;
      renderPapers();
    });
  }

  const domainFilterBar = document.getElementById('domainFilterBar');
  if (domainFilterBar) {
    const pills = Array.from(domainFilterBar.querySelectorAll('.domain-pill-btn[data-domain]'));
    const syncActivePill = (val) => {
      pills.forEach(btn => btn.classList.toggle('active', btn.dataset.domain === val));
    };
    syncActivePill(currentDomainFilter);
    pills.forEach(btn => {
      btn.addEventListener('click', () => {
        currentDomainFilter = btn.dataset.domain || 'all';
        try { localStorage.setItem('ep_paper_domain_filter', currentDomainFilter); } catch (_) {}
        syncActivePill(currentDomainFilter);
        renderPapers();
      });
    });

    const clinicalBtn = document.getElementById('clinicalOnlyToggleBtn');
    if (clinicalBtn) {
      const syncClinicalBtn = () => {
        clinicalBtn.classList.toggle('active', clinicalOnlyFilter);
        clinicalBtn.setAttribute('aria-pressed', clinicalOnlyFilter ? 'true' : 'false');
      };
      syncClinicalBtn();
      clinicalBtn.addEventListener('click', () => {
        clinicalOnlyFilter = !clinicalOnlyFilter;
        try { localStorage.setItem('ep_paper_clinical_only', clinicalOnlyFilter ? 'true' : 'false'); } catch (_) {}
        syncClinicalBtn();
        updateDomainChipCounts();
        renderPapers();
      });
    }

    const crossrefBtn = document.getElementById('hideCrossrefNoAbsToggleBtn');
    if (crossrefBtn) {
      const syncCrossrefBtn = () => {
        crossrefBtn.classList.toggle('active', hideCrossrefNoAbstract);
        crossrefBtn.setAttribute('aria-pressed', hideCrossrefNoAbstract ? 'true' : 'false');
      };
      syncCrossrefBtn();
      crossrefBtn.addEventListener('click', () => {
        hideCrossrefNoAbstract = !hideCrossrefNoAbstract;
        try { localStorage.setItem('ep_paper_hide_crossref_no_abs', hideCrossrefNoAbstract ? 'true' : 'false'); } catch (_) {}
        syncCrossrefBtn();
        updateDomainChipCounts();
        renderPapers();
      });
    }

    const videoBtn = document.getElementById('videoOnlyToggleBtn');
    if (videoBtn) {
      const syncVideoBtn = () => {
        videoBtn.classList.toggle('active', videoOnlyFilter);
        videoBtn.setAttribute('aria-pressed', videoOnlyFilter ? 'true' : 'false');
      };
      syncVideoBtn();
      videoBtn.addEventListener('click', () => {
        videoOnlyFilter = !videoOnlyFilter;
        try { localStorage.setItem('ep_paper_video_only', videoOnlyFilter ? 'true' : 'false'); } catch (_) {}
        syncVideoBtn();
        renderPapers();
      });
    }

    const new7dBtn = document.getElementById('new7dToggleBtn');
    if (new7dBtn) {
      const syncNew7dBtn = () => {
        new7dBtn.classList.toggle('active', newOnlyFilter);
        new7dBtn.setAttribute('aria-pressed', newOnlyFilter ? 'true' : 'false');
      };
      syncNew7dBtn();
      new7dBtn.addEventListener('click', () => {
        newOnlyFilter = !newOnlyFilter;
        try { localStorage.setItem('ep_paper_new_7d_only', newOnlyFilter ? 'true' : 'false'); } catch (_) {}
        syncNew7dBtn();
        renderPapers();
      });
    }

    // モバイル横スクロール時の動的フェード切替 & キーボードフォーカス時の自動スクロール
    const syncDomainBarScrollFade = () => {
      const st = computeFilterBarScrollState({
        scrollLeft: domainFilterBar.scrollLeft,
        clientWidth: domainFilterBar.clientWidth,
        scrollWidth: domainFilterBar.scrollWidth,
        viewportWidth: window.innerWidth
      });
      domainFilterBar.classList.toggle('has-scroll-left', st.hasScrollLeft);
      domainFilterBar.classList.toggle('has-scroll-right', st.hasScrollRight);
    };
    window._syncDomainBarScrollFade = syncDomainBarScrollFade;
    domainFilterBar.addEventListener('scroll', syncDomainBarScrollFade, { passive: true });
    window.addEventListener('resize', syncDomainBarScrollFade, { passive: true });
    domainFilterBar.addEventListener('focusin', (e) => {
      const btn = e.target?.closest?.('.domain-pill-btn');
      if (btn && typeof btn.scrollIntoView === 'function') {
        btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
      syncDomainBarScrollFade();
    });
    requestAnimationFrame(syncDomainBarScrollFade);
  }

  const newCountBadge = document.getElementById('newCountBadge');
  if (newCountBadge) {
    newCountBadge.addEventListener('click', () => {
      currentFilterTab = 'new';
      if (filterSelect) filterSelect.value = 'new';
      renderPapers();
    });
  }

  // 期間選択
  const periodSelect = document.getElementById('periodSelect');
  if (periodSelect) {
    const savedPeriod = localStorage.getItem('ep_period');
    if (savedPeriod) {
      periodSelect.value = savedPeriod;
    }
    periodSelect.addEventListener('change', (e) => {
      localStorage.setItem('ep_period', e.target.value);
      renderPapers();
    });
  }

  // 雑誌フィルタードロップダウン開閉・クイック操作
  const journalToggleBtn = document.getElementById('journalFilterToggleBtn');
  const journalDropdown = document.getElementById('journalFilterDropdown');
  if (journalToggleBtn && journalDropdown) {
    journalToggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const isHidden = journalDropdown.style.display === 'none';
      if (isHidden) {
        journalDropdown.style.display = 'flex';
        journalToggleBtn.classList.add('open');
        journalToggleBtn.setAttribute('aria-expanded', 'true');
      } else {
        journalDropdown.style.display = 'none';
        journalToggleBtn.classList.remove('open');
        journalToggleBtn.setAttribute('aria-expanded', 'false');
      }
    });

    const closeBtn = document.getElementById('closeJournalFilterBtn');
    if (closeBtn) {
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        journalDropdown.style.display = 'none';
        journalToggleBtn.classList.remove('open');
        journalToggleBtn.setAttribute('aria-expanded', 'false');
      });
    }

    const selectAllBtn = document.getElementById('selectAllJournalsBtn');
    if (selectAllBtn) {
      selectAllBtn.addEventListener('click', () => {
        const cbs = document.querySelectorAll('#journalCheckboxList input[type="checkbox"]');
        if (!selectedJournals) selectedJournals = new Set();
        cbs.forEach(cb => {
          cb.checked = true;
          selectedJournals.add(cb.dataset.journalKey);
        });
        saveSelectedJournals();
        updateJournalFilterLabel(cbs.length);
        renderPapers();
      });
    }

    const clearAllBtn = document.getElementById('clearAllJournalsBtn');
    if (clearAllBtn) {
      clearAllBtn.addEventListener('click', () => {
        const cbs = document.querySelectorAll('#journalCheckboxList input[type="checkbox"]');
        cbs.forEach(cb => {
          cb.checked = false;
        });
        if (selectedJournals) selectedJournals.clear();
        saveSelectedJournals();
        updateJournalFilterLabel(cbs.length);
        renderPapers();
      });
    }

    // ドロップダウンの外側タップ/クリックで閉じる
    document.addEventListener('click', (e) => {
      if (!journalDropdown.contains(e.target) && !journalToggleBtn.contains(e.target)) {
        if (journalDropdown.style.display !== 'none') {
          journalDropdown.style.display = 'none';
          journalToggleBtn.classList.remove('open');
          journalToggleBtn.setAttribute('aria-expanded', 'false');
        }
      }
    });
  }

  const sortSelect = document.getElementById('sortSelect');
  if (sortSelect) {
    const savedSort = localStorage.getItem('ep_paper_sort_order');
    if (savedSort && Array.from(sortSelect.options).some(opt => opt.value === savedSort)) {
      sortSelect.value = savedSort;
    } else {
      sortSelect.value = 'date_desc';
    }
    sortSelect.addEventListener('change', () => {
      localStorage.setItem('ep_paper_sort_order', sortSelect.value);
      renderPapers();
    });
  }

  // 臨床要約の表示・非表示セグメント切替コントロール
  setupSummaryVisibilityToggle();

  const fontSelect = document.getElementById('fontSizeSelect');
  if (fontSelect) {
    fontSelect.addEventListener('change', (e) => {
      const selected = e.target.value;
      applyFontSize(selected);
      localStorage.setItem('ep_font_size', selected);
    });
  }

  // ⑨ ダークモード / ライトモード切替ボタン
  const themeDarkBtn = document.getElementById('themeDarkBtn');
  const themeLightBtn = document.getElementById('themeLightBtn');
  if (themeDarkBtn && themeLightBtn) {
    themeDarkBtn.addEventListener('click', () => setTheme('dark'));
    themeLightBtn.addEventListener('click', () => setTheme('light'));
  }

  // ⚙️ 統合設定モーダルの開閉
  const settingsModal = document.getElementById('settingsModal');
  const openSettingsBtn = document.getElementById('openSettingsBtn');
  const closeSettingsModal = document.getElementById('closeSettingsModal');
  const settingsDoneBtn = document.getElementById('settingsDoneBtn');

  const closeSettings = () => {
    if (settingsModal) settingsModal.style.display = 'none';
  };

  if (openSettingsBtn && settingsModal) {
    openSettingsBtn.addEventListener('click', () => {
      renderQualityDashboard();
      settingsModal.style.display = 'flex';
      const body = settingsModal.querySelector('.modal-body');
      if (body) body.scrollTop = 0;
    });
  }
  if (closeSettingsModal) closeSettingsModal.addEventListener('click', closeSettings);
  if (settingsDoneBtn) settingsDoneBtn.addEventListener('click', closeSettings);
  if (settingsModal) {
    settingsModal.addEventListener('click', (e) => {
      if (e.target.id === 'settingsModal') closeSettings();
    });
  }

  document.getElementById('closeModal').addEventListener('click', closeModal);
  document.getElementById('detailModal').addEventListener('click', (e) => {
    if (e.target.id === 'detailModal') closeModal();
  });

  // ③ 設定画面から「かんたん使い方ガイド」を開く
  const settingsGuideBtn = document.getElementById('settingsGuideBtn');
  if (settingsGuideBtn) {
    settingsGuideBtn.addEventListener('click', () => {
      closeSettings();
      const modal = document.getElementById('guideModal');
      if (modal) {
        modal.style.display = 'flex';
        const body = modal.querySelector('.modal-body');
        if (body) body.scrollTop = 0;
      }
    });
  }

  const closeGuideModal = document.getElementById('closeGuideModal');
  if (closeGuideModal) {
    closeGuideModal.addEventListener('click', () => {
      const modal = document.getElementById('guideModal');
      if (modal) modal.style.display = 'none';
    });
  }

  const guideModal = document.getElementById('guideModal');
  if (guideModal) {
    guideModal.addEventListener('click', (e) => {
      if (e.target.id === 'guideModal') {
        guideModal.style.display = 'none';
      }
    });
  }

  // ④ 設定画面から「医療免責事項・アプリ情報」を開く
  const settingsDisclaimerBtn = document.getElementById('settingsDisclaimerBtn');
  if (settingsDisclaimerBtn) {
    settingsDisclaimerBtn.addEventListener('click', () => {
      closeSettings();
      const modal = document.getElementById('disclaimerModal');
      if (modal) {
        modal.style.display = 'flex';
        const body = modal.querySelector('.modal-body');
        if (body) body.scrollTop = 0;
      }
    });
  }

  const closeDisclaimerModal = document.getElementById('closeDisclaimerModal');
  if (closeDisclaimerModal) {
    closeDisclaimerModal.addEventListener('click', () => {
      const modal = document.getElementById('disclaimerModal');
      if (modal) modal.style.display = 'none';
    });
  }

  const disclaimerModal = document.getElementById('disclaimerModal');
  if (disclaimerModal) {
    disclaimerModal.addEventListener('click', (e) => {
      if (e.target.id === 'disclaimerModal') {
        disclaimerModal.style.display = 'none';
      }
    });
  }

  setupTranslationReportSystem();

  const syncBtn = document.getElementById('syncOnlineBtn');
  if (syncBtn) {
    syncBtn.addEventListener('click', () => {
      syncWithCloud(true);
      pullUserStateFromCloud(getSyncCode(), false, false);
    });
  }

  // ② 雑誌発売日ガイド モーダル制御
  const openScheduleModal = () => {
    closeSettings();
    renderJournalScheduleModal();
    const modal = document.getElementById('scheduleModal');
    if (modal) modal.style.display = 'flex';
    const journalDropdown = document.getElementById('journalFilterDropdown');
    if (journalDropdown) {
      journalDropdown.style.display = 'none';
      const journalToggleBtn = document.getElementById('journalFilterToggleBtn');
      if (journalToggleBtn) {
        journalToggleBtn.classList.remove('open');
        journalToggleBtn.setAttribute('aria-expanded', 'false');
      }
    }
  };

  const settingsScheduleBtn = document.getElementById('settingsScheduleBtn');
  if (settingsScheduleBtn) settingsScheduleBtn.addEventListener('click', openScheduleModal);

  const openScheduleFromDropdownBtn = document.getElementById('openScheduleFromDropdownBtn');
  if (openScheduleFromDropdownBtn) openScheduleFromDropdownBtn.addEventListener('click', openScheduleModal);

  const closeScheduleModal = document.getElementById('closeScheduleModal');
  if (closeScheduleModal) {
    closeScheduleModal.addEventListener('click', () => {
      const modal = document.getElementById('scheduleModal');
      if (modal) modal.style.display = 'none';
    });
  }

  const scheduleModal = document.getElementById('scheduleModal');
  if (scheduleModal) {
    scheduleModal.addEventListener('click', (e) => {
      if (e.target.id === 'scheduleModal') {
        scheduleModal.style.display = 'none';
      }
    });
  }

  // 🔔 発売・自動収集アナウンスポップアップのイベント
  const syncAnnouncementModal = document.getElementById('syncAnnouncementModal');
  const dismissAnnouncement = () => {
    if (syncAnnouncementModal) {
      markSyncNotifDismissed(syncAnnouncementModal.dataset.syncDateKey, syncAnnouncementModal.dataset.notifKey);
      syncAnnouncementModal.style.display = 'none';
    }
  };

  const disableNotifForeverBtn = document.getElementById('disableNotifForeverBtn');
  if (disableNotifForeverBtn) {
    disableNotifForeverBtn.addEventListener('click', () => {
      try { localStorage.setItem('ep_disable_sync_popup', '1'); } catch (_) {}
      setCookieVal('ep_disable_sync_popup', '1');
      dismissAnnouncement();
      showToast('🔕 お知らせの自動表示をオフにしました');
    });
  }

  const viewNewPapersBtn = document.getElementById('viewNewPapersBtn');
  if (viewNewPapersBtn) {
    viewNewPapersBtn.addEventListener('click', () => {
      dismissAnnouncement();
      currentFilterTab = 'new';
      const filterSelectEl = document.getElementById('filterSelect');
      if (filterSelectEl) filterSelectEl.value = 'new';
      renderPapers();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  const closeNotifBtn = document.getElementById('closeNotifBtn');
  if (closeNotifBtn) {
    closeNotifBtn.addEventListener('click', dismissAnnouncement);
  }
  if (syncAnnouncementModal) {
    syncAnnouncementModal.addEventListener('click', (e) => {
      if (e.target.id === 'syncAnnouncementModal') dismissAnnouncement();
    });
  }

  // ① 🔗 端末間データ同期モーダル制御
  const openSyncModal = () => {
    closeSettings();
    initDeviceSyncCode(false);
    document.getElementById('deviceSyncModal').style.display = 'flex';
  };
  const settingsDeviceSyncBtn = document.getElementById('settingsDeviceSyncBtn');
  if (settingsDeviceSyncBtn) settingsDeviceSyncBtn.addEventListener('click', openSyncModal);

  const closeDeviceSyncModal = document.getElementById('closeDeviceSyncModal');
  if (closeDeviceSyncModal) {
    closeDeviceSyncModal.addEventListener('click', () => {
      document.getElementById('deviceSyncModal').style.display = 'none';
    });
  }
  const deviceSyncModal = document.getElementById('deviceSyncModal');
  if (deviceSyncModal) {
    deviceSyncModal.addEventListener('click', (e) => {
      if (e.target.id === 'deviceSyncModal') {
        deviceSyncModal.style.display = 'none';
      }
    });
  }

  const copySyncCodeBtn = document.getElementById('copySyncCodeBtn');
  if (copySyncCodeBtn) {
    copySyncCodeBtn.addEventListener('click', () => {
      const code = getSyncCode();
      if (navigator.clipboard) {
        navigator.clipboard.writeText(code).then(() => {
          showToast(`📋 同期コード「${code}」をコピーしました！`);
        });
      }
    });
  }

  const forceCloudSyncBtn = document.getElementById('forceCloudSyncBtn');
  if (forceCloudSyncBtn) {
    forceCloudSyncBtn.addEventListener('click', () => {
      pullUserStateFromCloud(getSyncCode(), false, true);
    });
  }

  const regenSyncBtn = document.getElementById('regenerateSyncCodeBtn');
  if (regenSyncBtn) {
    regenSyncBtn.addEventListener('click', async () => {
      const oldCode = getSyncCode();
      const prefs = getLocalSyncPreferences();
      updateSyncStatusUI('🔄 新コードを発行し、既読・ブックマーク・設定を引き継ぎ中...');
      const res = await attemptRegenerateSyncCode({
        oldCode,
        localState: {
          readMap: readItemMap,
          bookmarkMap: bookmarkItemMap,
          settings: prefs.settings,
          favoriteJournals: prefs.favoriteJournals,
          ts: Number(localStorage.getItem('ep_user_state_ts') || 0)
        },
        pushFn: (nextCode, payload) => pushUserStateToCloud(nextCode, payload)
      });
      // 成功時は新状態、失敗時は送信前スナップショット（コード・項目マップ・ts）へ完全復元
      readItemMap = res.readMap;
      bookmarkItemMap = res.bookmarkMap;
      persistItemMaps();
      localStorage.setItem('ep_sync_code', res.code);
      localStorage.setItem('ep_user_state_ts', String(res.ts));
      const disp = document.getElementById('mySyncCodeDisplay');
      if (disp) disp.textContent = res.code;
      if (!res.ok) {
        updateSyncStatusUI('⚠️ 新コードへの引き継ぎ送信に失敗したため、旧コードと変更前の状態を完全復元しました', true);
        return;
      }
      updateSyncStatusUI('✅ 新コードへ既読・ブックマーク・設定を引き継ぎ完了');
      showToast(`🔄 新しい同期コード (${res.code}) を発行し、既読・ブックマーク・設定を引き継ぎました（旧コードは失効）`);
    });
  }

  const applySyncCodeBtn = document.getElementById('applySyncCodeBtn');
  if (applySyncCodeBtn) {
    applySyncCodeBtn.addEventListener('click', async () => {
      const inputEl = document.getElementById('inputSyncCode');
      const rawInput = (inputEl ? inputEl.value : '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!isValidSyncCode(rawInput)) {
        showToast('⚠️ EPから始まる14文字（または旧10文字）の同期コードを入力してください');
        return;
      }
      localStorage.setItem('ep_sync_code', rawInput);
      if (inputEl) inputEl.value = '';
      initDeviceSyncCode(true);
      await pullUserStateFromCloud(rawInput, true, true);
    });
  }
}

/**
 * 臨床要約の表示・非表示（セグメントコントロール）設定
 */
function setupSummaryVisibilityToggle() {
  const showBtn = document.getElementById('summaryModeShowBtn');
  const hideBtn = document.getElementById('summaryModeHideBtn');
  const homeToggleBtn = document.getElementById('homeSummaryToggleBtn');
  const paperListEl = document.getElementById('paperList');
  if (!paperListEl) return;

  function updateUi(mode, isUserAction = false) {
    if (mode === 'hide') {
      if (showBtn) showBtn.classList.remove('active');
      if (hideBtn) hideBtn.classList.add('active');
      if (homeToggleBtn) {
        homeToggleBtn.classList.remove('active');
        homeToggleBtn.setAttribute('aria-pressed', 'false');
        homeToggleBtn.textContent = '📋 タイトルのみ';
      }
      paperListEl.classList.add('hide-card-summary');
      localStorage.setItem('ep_paper_summary_visibility', 'hide');
      if (isUserAction) {
        showToast('📋 タイトルのみの一覧表示に切り替えました');
      }
    } else {
      if (hideBtn) hideBtn.classList.remove('active');
      if (showBtn) showBtn.classList.add('active');
      if (homeToggleBtn) {
        homeToggleBtn.classList.add('active');
        homeToggleBtn.setAttribute('aria-pressed', 'true');
        homeToggleBtn.textContent = '📝 ポイントあり';
      }
      paperListEl.classList.remove('hide-card-summary');
      localStorage.setItem('ep_paper_summary_visibility', 'show');
      if (isUserAction) {
        showToast('📝 論文のポイントを表示しました');
      }
    }
  }

  // 保存済みの設定を初期反映
  const savedMode = localStorage.getItem('ep_paper_summary_visibility') || 'show';
  updateUi(savedMode, false);

  if (showBtn) {
    showBtn.addEventListener('click', () => {
      updateUi('show', true);
    });
  }

  if (hideBtn) {
    hideBtn.addEventListener('click', () => {
      updateUi('hide', true);
    });
  }

  if (homeToggleBtn) {
    homeToggleBtn.addEventListener('click', () => {
      const current = localStorage.getItem('ep_paper_summary_visibility') || 'show';
      updateUi(current === 'hide' ? 'show' : 'hide', true);
    });
  }
}

function setTheme(theme) {
  const darkBtn = document.getElementById('themeDarkBtn');
  const lightBtn = document.getElementById('themeLightBtn');
  if (theme === 'light') {
    document.body.classList.add('light-theme');
    if (lightBtn) lightBtn.classList.add('active');
    if (darkBtn) darkBtn.classList.remove('active');
    localStorage.setItem('ep_theme', 'light');
  } else {
    document.body.classList.remove('light-theme');
    if (darkBtn) darkBtn.classList.add('active');
    if (lightBtn) lightBtn.classList.remove('active');
    localStorage.setItem('ep_theme', 'dark');
  }
}

function loadThemePreference() {
  const pref = localStorage.getItem('ep_theme') || 'dark';
  setTheme(pref);
}

const MONTH_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};

function parsePubDateValue(dateStr) {
  if (!dateStr) return 0;
  const parts = String(dateStr).trim().split(/[-/\s]+/);
  const year = parseInt(parts[0], 10) || 0;
  let month = 1;
  if (parts[1]) {
    const mLower = parts[1].toLowerCase().slice(0, 3);
    if (MONTH_MAP[mLower]) {
      month = MONTH_MAP[mLower];
    } else if (!isNaN(parseInt(parts[1], 10))) {
      month = parseInt(parts[1], 10);
    }
  }
  const day = parts[2] ? (parseInt(parts[2], 10) || 1) : 1;
  return year * 10000 + month * 100 + day;
}

function parsePubDateToDate(dateStr) {
  if (!dateStr) return null;
  const parts = String(dateStr).trim().split(/[-/\s]+/);
  const year = parseInt(parts[0], 10);
  if (!year || isNaN(year)) return null;
  let month = 1;
  if (parts[1]) {
    const mLower = parts[1].toLowerCase().slice(0, 3);
    if (MONTH_MAP[mLower]) {
      month = MONTH_MAP[mLower];
    } else if (!isNaN(parseInt(parts[1], 10))) {
      month = parseInt(parts[1], 10);
    }
  }
  const day = parts[2] ? (parseInt(parts[2], 10) || 1) : 1;
  return new Date(year, month - 1, day);
}

/**
 * 論文リストのフィルタリング・ソート＆描画
 */
// 常体（である調・体言止め）徹底正規化ヘルパー
function normalizeJotaiStyle(text) {
  if (!text) return '';
  let s = String(text);

  // 1. 崩れた「〜しる」「ありる」「ありた／なりた」「たであるが」「たである」「ないであった」の徹底修復
  s = s.replace(/ではないであった/g, 'ではなかった');
  s = s.replace(/([あ-ん一-龠])ないであった/g, '$1なかった');
  s = s.replace(/([ったかったなかった])(?:ですが|であるが)/g, '$1が');
  s = s.replace(/(高|低|難し|多|少な|長|短|強|弱|良|悪|新し|古|広|狭|早|遅|深|浅|重|軽|大き|小さ|な|た)い(?:ですが|であるが)/g, '$1いが');
  s = s.replace(/([ったかったなかった])(?:です|である)(?=[。、\n\r\t 　\(\)（）]|$)/g, '$1');
  s = s.replace(/(高|低|難し|多|少な|長|短|強|弱|良|悪|新し|古|広|狭|早|遅|深|浅|重|軽|大き|小さ|な|た)い(?:です|である)(?=[。、\n\r\t 　\(\)（）]|$)/g, '$1い');
  s = s.replace(/ありた(?=[。、\n\r\t 　\)]|$)/g, 'あった');
  s = s.replace(/なりた(?=[。、\n\r\t 　\)]|$)/g, 'なった');
  s = s.replace(/(上回|下回|異な|つなが|見つか|わか|受け取|取|と|決ま|残|変わ|終わ|かか|始ま|至|限|起こ|入|戻|減|回|守|送|測|図|作)りた(?=[。、\n\r\t 　\)]|$)/g, '$1った');
  s = s.replace(/可能性がありる/g, '可能性がある');
  s = s.replace(/([でとも])ありる/g, '$1ある');
  s = s.replace(/ありる(?=[。、\n\r\t 　\)]|$)/g, 'ある');
  s = s.replace(/ありる/g, 'ある');
  s = s.replace(/なりる(?=[。、\n\r\t 　\)]|$)/g, 'なる');
  s = s.replace(/としてるる/g, 'として');
  s = s.replace(/([高低大少重軽長短深浅明確有意])くなりる/g, '$1くなる');
  
  // 動詞の「〜しる」誤変換修復
  s = s.replace(/示しる/g, '示す');
  s = s.replace(/生じしる/g, '生じる');
  s = s.replace(/達しる/g, '達する');
  s = s.replace(/要しる/g, '要する');
  s = s.replace(/満たしる/g, '満たす');
  s = s.replace(/見出しる/g, '見出す');
  s = s.replace(/及ぼしる/g, '及ぼす');
  s = s.replace(/果たしる/g, '果たす');
  s = s.replace(/減らしる/g, '減らす');
  s = s.replace(/増やしる/g, '増やす');
  s = s.replace(/もたらしる/g, 'もたらす');
  s = s.replace(/引き起こしる/g, '引き起こす');
  s = s.replace(/関与しる/g, '関与する');
  s = s.replace(/存在しる/g, '存在する');
  s = s.replace(/行いる/g, '行う');
  s = s.replace(/伴いる/g, '伴う');
  s = s.replace(/従いる/g, '従う');
  s = s.replace(/導きる/g, '導く');
  s = s.replace(/([一-龠]{2,})しる/g, '$1する');

  // 2. 進行・完了・否定過去の丁寧語（順序重要：「〜ませんでした」を「〜でした」「〜ません」より先に処理）
  s = s.replace(/ではありませんでした/g, 'ではなかった');
  s = s.replace(/ていませんでした/g, 'ていなかった');
  s = s.replace(/でいませんでした/g, 'でいなかった');
  s = s.replace(/おりませんでした/g, 'いなかった');
  s = s.replace(/ありませんでした/g, 'なかった');
  s = s.replace(/([一-龠]{2,}|[ァ-ヴー]+)しませんでした/g, '$1しなかった');
  s = s.replace(/しませんでした/g, 'しなかった');
  s = s.replace(/なりませんでした/g, 'ならなかった');
  s = s.replace(/わかりませんでした/g, 'わからなかった');
  s = s.replace(/([あ-ん])ませんでした/g, '$1なかった');
  s = s.replace(/([てで])います/g, '$1いる');
  s = s.replace(/([てで])いました/g, '$1いた');
  s = s.replace(/([てで])いません/g, '$1いない');
  s = s.replace(/([てで])おります/g, '$1いる');
  s = s.replace(/([てで])おりました/g, '$1いた');
  s = s.replace(/てきました/g, 'てきた');
  s = s.replace(/てきます/g, 'てくる');

  // 3. 過去丁寧語（〜ました）の完全常体化（〜た）
  s = s.replace(/されました/g, 'された');
  s = s.replace(/せられました/g, 'せられた');
  s = s.replace(/られました/g, 'られた');
  s = s.replace(/見られました/g, '認めた');
  s = s.replace(/認められました/g, '認めた');
  s = s.replace(/考えられました/g, '考えられた');
  s = s.replace(/思われました/g, '思われた');
  s = s.replace(/望まれました/g, '望まれた');
  s = s.replace(/求められました/g, '求められた');
  s = s.replace(/含まれました/g, '含まれた');
  s = s.replace(/得られました/g, '得られた');
  s = s.replace(/生まれました/g, '生まれた');
  s = s.replace(/行われました/g, '行われた');

  s = s.replace(/([一-龠]{2,})しました/g, '$1した');
  s = s.replace(/([ァ-ヴー]+)しました/g, '$1した');
  s = s.replace(/([一-龠ぁ-んァ-ヴー]+)としました/g, '$1とした');
  s = s.replace(/([ったかったなかった])ですが/g, '$1が');
  s = s.replace(/(高|低|難し|多|少な|長|短|強|弱|良|悪|新し|古|広|狭|早|遅|深|浅|重|軽|大き|小さ|な|た)いですが/g, '$1いが');
  s = s.replace(/([一-龠ぁ-んァ-ヴー]+)ですが/g, '$1であるが');
  s = s.replace(/([一-龠ぁ-んァ-ヴー]+)でしたが/g, '$1であったが');

  s = s.replace(/満たしました/g, '満たした');
  s = s.replace(/示しました/g, '示した');
  s = s.replace(/見出しました/g, '見出した');
  s = s.replace(/生み出しました/g, '生み出した');
  s = s.replace(/行いました/g, '行った');
  s = s.replace(/伴いました/g, '伴った');
  s = s.replace(/用いました/g, '用いた');
  s = s.replace(/従いました/g, '従った');
  s = s.replace(/基づきました/g, '基づいた');
  s = s.replace(/導きました/g, '導いた');
  s = s.replace(/続きました/g, '続いた');
  s = s.replace(/防ぎました/g, '防いだ');
  s = s.replace(/要しました/g, '要した');
  s = s.replace(/達しました/g, '達した');
  s = s.replace(/生じました/g, '生じた');
  s = s.replace(/認めました/g, '認めた');
  s = s.replace(/ありました/g, 'あった');
  s = s.replace(/なりました/g, 'なった');
  s = s.replace(/できました/g, 'できた');
  s = s.replace(/減らしました/g, '減らした');
  s = s.replace(/増やしました/g, '増やした');
  s = s.replace(/及ぼしました/g, '及ぼした');
  s = s.replace(/もたらしました/g, 'もたらした');
  s = s.replace(/果たしました/g, '果たした');
  s = s.replace(/目指しました/g, '目指した');
  s = s.replace(/引き起こしました/g, '引き起こした');
  s = s.replace(/一致しました/g, '一致した');
  s = s.replace(/試みました/g, '試みた');
  s = s.replace(/除外しました/g, '除外した');
  s = s.replace(/割り当てました/g, '割り当てた');
  s = s.replace(/(上回|下回|異な|つなが|見つか|わか|受け取|取|決ま|残|変わ|終わ|かか|始ま|至|限|起こ|入|戻|減|回|守|送|測|図|作)りました/g, '$1った');
  s = s.replace(/([えけげせぜてでねへべめれ])ました(?=[。、\n\r\t 　\(\)（）]|$)/g, '$1た');
  s = s.replace(/([しじ])ました(?=[。、\n\r\t 　\(\)（）]|$)/g, '$1た');

  // 4. 現在丁寧語（〜ます）の完全常体化（〜る・〜す 等）
  s = s.replace(/されます/g, 'される');
  s = s.replace(/せられます/g, 'せられる');
  s = s.replace(/られます/g, 'られる');
  s = s.replace(/見られます/g, '認める');
  s = s.replace(/認められます/g, '認める');
  s = s.replace(/考えられます/g, '考えられる');
  s = s.replace(/思われます/g, '思われる');
  s = s.replace(/望まれます/g, '望まれる');
  s = s.replace(/求められます/g, '求められる');
  s = s.replace(/含まれます/g, '含まれる');
  s = s.replace(/得られます/g, '得られる');

  s = s.replace(/([一-龠]{2,})します/g, '$1する');
  s = s.replace(/([ァ-ヴー]+)します/g, '$1する');

  s = s.replace(/可能性があります/g, '可能性がある');
  s = s.replace(/([高低大少重軽長短深浅明確有意])くなります/g, '$1くなる');
  s = s.replace(/あります/g, 'ある');
  s = s.replace(/満たします/g, '満たす');
  s = s.replace(/示します/g, '示す');
  s = s.replace(/見出します/g, '見出す');
  s = s.replace(/行います/g, '行う');
  s = s.replace(/伴います/g, '伴う');
  s = s.replace(/用います/g, '用いる');
  s = s.replace(/従います/g, '従う');
  s = s.replace(/基づきます/g, '基づく');
  s = s.replace(/導きます/g, '導く');
  s = s.replace(/続きます/g, '続く');
  s = s.replace(/防ぎます/g, '防ぐ');
  s = s.replace(/要します/g, '要する');
  s = s.replace(/達します/g, '達する');
  s = s.replace(/生じます/g, '生じる');
  s = s.replace(/認めます/g, '認める');
  s = s.replace(/なります/g, 'なる');
  s = s.replace(/できます/g, 'できる');
  s = s.replace(/減らします/g, '減らす');
  s = s.replace(/増やします/g, '増やす');
  s = s.replace(/及ぼします/g, '及ぼす');
  s = s.replace(/もたらします/g, 'もたらす');
  s = s.replace(/果たします/g, '果たす');
  s = s.replace(/目指します/g, '目指す');
  s = s.replace(/引き起こします/g, '引き起こす');
  s = s.replace(/一致します/g, '一致する');
  s = s.replace(/試みます/g, '試みる');
  s = s.replace(/除外します/g, '除外する');
  s = s.replace(/割り当てます/g, '割り当てる');

  // 5. 判断・指定・否定・残り丁寧語（共有 normalizeDisplayJotai へ委譲し、特徴とします→特徴としる等の誤変換を防止）
  return normalizeDisplayJotai(s).replace(/認めた認めた/g, '認めた');
}

// 抄録・臨床要約の共通見出し正規化＆バッジ化ヘルパー（normalizeMedicalTerms は paperDisplayUtils から共通インポート）
function formatSectionText(text) {
  if (!text) return '';
  const str = normalizeAbstractHeadings(normalizeJotaiStyle(normalizeMedicalTerms(String(text))));

  // HTMLエスケープ後に全ての【見出し】を独立バッジ化（未対応見出しも埋没させない）
  let escaped = escapeHtml(str);
  escaped = escaped.replace(/\n*【([^】\n]{1,24})】\n*/g, '<span class="abs-header-badge">【$1】</span>');

  return escaped;
}

const PLACEHOLDER_POINT_RE = /^(?:対象集団および治療介入プロトコル|主要評価項目および臨床経過の観察|臨床上の有用性と課題を検討|研究目的と対象|臨床知見の詳細については原著参照|心血管疾患治療における臨床アプローチの検証|要約準備中)[。．.]?$/;

function cleanPointFragment(raw) {
  if (!raw) return '';
  let s = raw
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/^(?:そして|また|さらに|しかし|一方|なお|ただし|そのため|その結果|背景|目的|方法|結果|結論|対象と方法|対象・方法|および目的)[:：、。\s]*/g, '')
    .replace(/でに/g, 'で')
    .replace(/をを/g, 'を')
    .replace(/がが/g, 'が')
    .replace(/(?:\.\.\.|…)+[。．.]?$/g, '')
    .trim();
  // 短すぎる断片や助詞止め（「CSで」「そして」等）を除外
  if (s.length < 14 || /^(?:そして|また|さらに|しかし|なお)$/.test(s) || /(?:で|に|を|が|は|と|の|へ|から|より)$/.test(s)) {
    return '';
  }
  return s;
}

// 論文のポイント（3〜4行の要約段落）HTML生成ヘルパー
function formatPaperPointsHtml(summaryText, includeHeader = true) {
  if (!summaryText) {
    return `${includeHeader ? '<div class="points-box-header">💡 論文のポイント</div>' : ''}<p class="paper-points-paragraph">要約準備中</p>`;
  }
  let str = normalizeJotaiStyle(normalizeMedicalTerms(String(summaryText)));
  // 先頭・末尾のメタ情報タグ（(無作為化比較試験... / N = ...例) 等）を除去
  str = str.replace(/\s*\((?:無作為化比較試験|前向き研究|後ろ向き研究|観察研究|症例報告)[^)]*?(?:N\s*=|症例数)[^)]*\)/g, '');

  // すでに「・」の箇条書き形式ならそのまま使う
  const rawLines = str.split('\n').map(l => l.trim()).filter(Boolean);
  let points = [];
  if (rawLines.length >= 2 && rawLines.every(l => /^[・•\-]/.test(l))) {
    points = rawLines
      .map(l => cleanPointFragment(l.replace(/^[・•\-]\s*/, '')))
      .filter(Boolean)
      .slice(0, 4);
  } else {
    // 【背景】【方法】【結果】【結論】から要点を抽出して3〜4行の段落に整理
    const sectionMap = {};
    const regex = /【(背景と目的|背景・目的|背景|目的|方法と結論|方法|結果|結論)】([\s\S]*?)(?=【(?:背景と目的|背景・目的|背景|目的|方法と結論|方法|結果|結論)】|$)/g;
    let m;
    while ((m = regex.exec(str)) !== null) {
      const key = m[1];
      const body = cleanPointFragment(m[2]);
      if (body && !PLACEHOLDER_POINT_RE.test(body)) {
        sectionMap[key] = body;
      }
    }

    const candidates = [
      sectionMap['方法'] || sectionMap['背景と目的'] || sectionMap['背景・目的'] || sectionMap['背景'] || sectionMap['目的'],
      sectionMap['結果'] || sectionMap['方法と結論'],
      sectionMap['結論'],
    ].filter(Boolean);

    // もし上記が1件以下しか取れなければ他のセクションも補完
    if (candidates.length <= 1) {
      for (const val of Object.values(sectionMap)) {
        if (!candidates.includes(val)) candidates.push(val);
      }
    }

    const seen = new Set();
    for (const c of candidates) {
      const cleaned = cleanPointFragment(c);
      if (!cleaned || PLACEHOLDER_POINT_RE.test(cleaned)) continue;
      const key = cleaned.slice(0, 24);
      if (seen.has(key)) continue;
      seen.add(key);
      points.push(cleaned);
      if (points.length >= 4) break;
    }

    if (points.length === 0) {
      const fallback = cleanPointFragment(str.replace(/【[^】]+】/g, ''));
      if (fallback) points.push(fallback);
    }
  }

  const headerHtml = includeHeader ? '<div class="points-box-header">💡 論文のポイント</div>' : '';
  const paragraph = points
    .map(p => (/[。．.!?！？]$/.test(p) ? p : `${p}。`))
    .join('');
  return `${headerHtml}<p class="paper-points-paragraph">${escapeHtml(paragraph || '要約準備中')}</p>`;
}

function highlightEscapedHtml(escapedStr, query) {
  if (!query || !escapedStr) return escapedStr;
  const qNorm = String(query).normalize('NFKC').trim();
  if (!qNorm) return escapedStr;
  const tokens = qNorm.split(/\s+/).filter(Boolean);
  const terms = [];
  for (const tok of tokens) {
    terms.push(tok);
    if (/^[\u4e00-\u9faf]{4,8}$/.test(tok) && !escapedStr.toLowerCase().includes(tok.toLowerCase())) {
      for (let i = 0; i < tok.length; i += 2) {
        const part = tok.slice(i, i + 2);
        if (part.length === 2) terms.push(part);
      }
    }
  }
  const uniq = [...new Set(terms)].sort((a, b) => b.length - a.length);
  const escapedPattern = uniq.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  try {
    return escapedStr.replace(new RegExp(`(${escapedPattern})`, 'gi'), '<mark class="search-highlight">$1</mark>');
  } catch {
    return escapedStr;
  }
}

function renderActiveFilterBar(searchText, periodVal, filteredCount, groupCount) {
  const bar = document.getElementById('activeFilterBar');
  if (!bar) return;
  const chips = [];
  if (searchText) {
    chips.push({ key: 'search', label: `🔍 「${searchText}」: ${filteredCount}件` });
  }
  if (currentFilterTab !== 'all') {
    const tabLabels = { new: '✨ 発行7日以内', rct: '🟢 RCT', meta: '📊 メタ解析', prospective: '🔵 前向き', case: '🔴 症例', video: '🎬 解説動画あり', bookmarks: '❤️ ブックマーク', read: '☑ 既読', show_all: '📋 全件' };
    chips.push({ key: 'tab', label: tabLabels[currentFilterTab] || currentFilterTab });
  }
  if (videoOnlyFilter) {
    chips.push({ key: 'video', label: '🎬 動画解説あり' });
  }
  if (newOnlyFilter) {
    chips.push({ key: 'new7d', label: '✨ 発行7日以内' });
  }
  if (periodVal && periodVal !== '1y') {
    const pLabels = { '1m': '過去1ヶ月', '2m': '過去2ヶ月', '3m': '過去3ヶ月', '4m': '過去4ヶ月', '5m': '過去5ヶ月', '6m': '過去6ヶ月' };
    chips.push({ key: 'period', label: `📅 ${pLabels[periodVal] || periodVal}` });
  }
  if (selectedJournals) {
    chips.push({ key: 'journals', label: `📚 対象誌: ${selectedJournals.size}誌` });
  }
  if (currentDomainFilter && currentDomainFilter !== 'all') {
    const dLabels = { ep: 'EP/アブレーション', ep_sv: '上室性', ep_v: '心室性', device: 'デバイス', basic: '基礎・その他' };
    chips.push({ key: 'domain', label: `🏷️ ${dLabels[currentDomainFilter] || currentDomainFilter}` });
  }
  if (clinicalOnlyFilter) {
    chips.push({ key: 'clinical', label: '🏥 臨床研究のみ' });
  }
  if (hideCrossrefNoAbstract) {
    chips.push({ key: 'crossref', label: '📄 Crossref先行公開非表示' });
  }

  if (chips.length === 0) {
    bar.style.display = 'none';
    bar.innerHTML = '';
    return;
  }

  bar.style.display = 'flex';
  bar.innerHTML = `
    <span class="search-hit-count">表示: ${groupCount}件</span>
    ${chips.map(c => `<button type="button" class="active-filter-chip" onclick="window.clearSingleFilter('${c.key}')">${escapeHtml(c.label)} ✕</button>`).join('')}
    ${chips.length >= 2 ? `<button type="button" class="active-filter-clear-all" onclick="window.clearAllFilters()">すべて解除</button>` : ''}
  `;
}

window.clearSingleFilter = function(key) {
  if (key === 'search') {
    const si = document.getElementById('searchInput');
    const cb = document.getElementById('clearSearch');
    if (si) si.value = '';
    if (cb) cb.style.display = 'none';
  } else if (key === 'tab') {
    currentFilterTab = 'all';
    const fs = document.getElementById('filterSelect');
    if (fs) fs.value = 'all';
  } else if (key === 'period') {
    const ps = document.getElementById('periodSelect');
    if (ps) ps.value = '1y';
  } else if (key === 'journals') {
    selectedJournals = null;
    try { localStorage.removeItem('ep_selected_journals'); } catch (_) {}
    updateJournalOptions();
  } else if (key === 'domain') {
    currentDomainFilter = 'all';
    try { localStorage.setItem('ep_paper_domain_filter', 'all'); } catch (_) {}
    document.querySelectorAll('#domainFilterBar .domain-pill-btn[data-domain]').forEach(b => b.classList.toggle('active', b.dataset.domain === 'all'));
  } else if (key === 'clinical') {
    clinicalOnlyFilter = false;
    try { localStorage.setItem('ep_paper_clinical_only', 'false'); } catch (_) {}
    const cb = document.getElementById('clinicalOnlyToggleBtn');
    if (cb) { cb.classList.remove('active'); cb.setAttribute('aria-pressed', 'false'); }
    updateDomainChipCounts();
  } else if (key === 'crossref') {
    hideCrossrefNoAbstract = false;
    try { localStorage.setItem('ep_paper_hide_crossref_no_abs', 'false'); } catch (_) {}
    const xb = document.getElementById('hideCrossrefNoAbsToggleBtn');
    if (xb) { xb.classList.remove('active'); xb.setAttribute('aria-pressed', 'false'); }
    updateDomainChipCounts();
  } else if (key === 'video') {
    videoOnlyFilter = false;
    try { localStorage.setItem('ep_paper_video_only', 'false'); } catch (_) {}
    const vb = document.getElementById('videoOnlyToggleBtn');
    if (vb) { vb.classList.remove('active'); vb.setAttribute('aria-pressed', 'false'); }
  } else if (key === 'new7d') {
    newOnlyFilter = false;
    try { localStorage.setItem('ep_paper_new_7d_only', 'false'); } catch (_) {}
    const nb = document.getElementById('new7dToggleBtn');
    if (nb) { nb.classList.remove('active'); nb.setAttribute('aria-pressed', 'false'); }
  }
  renderPapers();
};

window.clearAllFilters = function() {
  ['search', 'tab', 'video', 'new7d', 'period', 'journals', 'domain', 'clinical', 'crossref'].forEach(k => window.clearSingleFilter(k));
};

function renderPapers() {
  const paperListEl = document.getElementById('paperList');
  if (!paperListEl) return;

  // 臨床要約の表示・非表示クラスの同期
  const currentSummaryMode = localStorage.getItem('ep_paper_summary_visibility') || 'show';
  if (currentSummaryMode === 'hide') {
    paperListEl.classList.add('hide-card-summary');
  } else {
    paperListEl.classList.remove('hide-card-summary');
  }

  const searchText = document.getElementById('searchInput').value.toLowerCase().trim();
  const sortVal = document.getElementById('sortSelect')?.value || localStorage.getItem('ep_paper_sort_order') || 'date_desc';
  const periodVal = document.getElementById('periodSelect')?.value || '1y';

  const visibleBase = allPapers.filter(p => {
    if (clinicalOnlyFilter && p.isBasicStudy) return false;
    if (hideCrossrefNoAbstract && isCrossrefNoAbstract(p)) return false;
    return true;
  });
  const unreadCount = visibleBase.filter(p => !readPapers.includes(String(p.pmid))).length;
  const readCount = readPapers.length;

  const groupedAllCount = groupPapersByTopic(visibleBase).length;
  const countBadgeEl = document.getElementById('paperCountBadge');
  if (countBadgeEl) {
    countBadgeEl.textContent = visibleBase.length > groupedAllCount
      ? `📄 全${visibleBase.length.toLocaleString()}件（集約後 ${groupedAllCount.toLocaleString()}件表示・未読 ${unreadCount.toLocaleString()}件）`
      : `📄 未読 ${unreadCount.toLocaleString()}件 (既読 ${readCount.toLocaleString()}件)`;
  }
  const readTabBtn = document.getElementById('readTabBtn');
  if (readTabBtn) readTabBtn.textContent = `☑ 既読のみ (${readCount})`;
  const showAllTabBtn = document.getElementById('showAllTabBtn');
  if (showAllTabBtn) showAllTabBtn.textContent = `📋 全件表示 (${visibleBase.length})`;

  // 全論文の集約グループから各PMIDの兄弟論文マップを先に構築（新着フィルタのグループ対応・要約フォールバック共通利用）
  const allGroupsMap = new Map();
  for (const g of groupPapersByTopic(allPapers)) {
    const members = [g.rep, ...g.related];
    if (members.length > 1) {
      for (const m of members) {
        allGroupsMap.set(String(m.pmid), members.filter(x => String(x.pmid) !== String(m.pmid)));
      }
    }
  }
  currentAllGroupsMap = allGroupsMap;

  const nowMs = Date.now();
  let filtered = allPapers.filter(paper => {
    const pmidStr = String(paper.pmid);
    const isRead = readPapers.includes(pmidStr);
    const isBookmarked = bookmarks.includes(pmidStr);

    // 期間フィルター（過去◯ヶ月、1ヶ月ごとの特定月、過去1年間）
    if (periodVal !== '1y') {
      const pDate = parsePubDateToDate(paper.pubDate);
      if (pDate) {
        if (periodVal.startsWith('month:')) {
          const ym = periodVal.replace('month:', '');
          const pYm = `${pDate.getFullYear()}-${String(pDate.getMonth() + 1).padStart(2, '0')}`;
          if (pYm !== ym) {
            return false;
          }
        } else if (periodVal.endsWith('m')) {
          const months = parseInt(periodVal, 10) || 1;
          const daysLimit = Math.round(months * 30.5);
          const cutoffTime = Date.now() - (daysLimit * 24 * 60 * 60 * 1000);
          if (pDate.getTime() < cutoffTime) {
            return false;
          }
        }
      }
    }

    // 既読の表示/非表示フィルター
    if (currentFilterTab === 'read') {
      // 「既読のみ」タブ：既読がついているものだけ表示
      if (!isRead) return false;
    } else if (currentFilterTab === 'show_all' || currentFilterTab === 'video' || videoOnlyFilter) {
      // 「全件表示」「解説動画あり」：既読・未読問わず対象を表示
    } else {
      // デフォルト（未読のみ、新着、RCT、前向き、症例、ブックマーク等の通常タブ）：
      // 既読がついているものは表示から隠す！
      if (isRead) return false;
    }

    if (searchText && !matchesPaperSearch(paper, searchText)) {
      return false;
    }

    const isNewGroup = matchesNewFilterForPaper(paper, allGroupsMap.get(pmidStr) || [], nowMs, 7);
    if ((currentFilterTab === 'new' || newOnlyFilter) && !isNewGroup) return false;
    if (['rct', 'meta', 'prospective', 'case'].includes(currentFilterTab) && !matchesDesignFilter(paper, currentFilterTab)) return false;
    if ((currentFilterTab === 'video' || videoOnlyFilter) && !getPaperYoutubeVideo(paper, allGroupsMap.get(pmidStr) || [])) return false;
    if (currentFilterTab === 'bookmarks' && !isBookmarked) return false;

    // 分野・領域フィルター（EP/アブレーション 上室性・心室性 / デバイス / 基礎・その他）
    if (clinicalOnlyFilter && paper.isBasicStudy) return false;
    if (hideCrossrefNoAbstract && isCrossrefNoAbstract(paper)) return false;

    if (currentDomainFilter && currentDomainFilter !== 'all') {
      if (currentDomainFilter === 'device' && paper._domain !== 'device') return false;
      if (currentDomainFilter === 'basic' && paper._domain !== 'basic') return false;
      if (currentDomainFilter === 'ep' && paper._domain !== 'ep') return false;
      if (currentDomainFilter === 'ep_sv' && (paper._domain !== 'ep' || paper._epRegion !== 'supraventricular')) return false;
      if (currentDomainFilter === 'ep_v' && (paper._domain !== 'ep' || paper._epRegion !== 'ventricular')) return false;
    }

    // 複数雑誌チェックボックスフィルター
    if (selectedJournals) {
      if (selectedJournals.size === 0) {
        return false; // 1誌もチェックされていない場合は表示しない
      }
      if (!paperMatchesJournalFilter(paper)) {
        return false;
      }
    }

    return true;
  });

  filtered.sort((a, b) => {
    if (sortVal === 'priority') {
      if (a.designRank !== b.designRank) return a.designRank - b.designRank;
      if (a.isTargetJournal !== b.isTargetJournal) return b.isTargetJournal ? 1 : -1;
      return (b.sampleSize || 0) - (a.sampleSize || 0);
    }
    if (sortVal === 'date_desc' || sortVal === 'date') {
      const diff = parsePubDateValue(b.pubDate) - parsePubDateValue(a.pubDate);
      if (diff !== 0) return diff;
      return String(b.pmid || '').localeCompare(String(a.pmid || ''));
    }
    if (sortVal === 'date_asc') {
      const diff = parsePubDateValue(a.pubDate) - parsePubDateValue(b.pubDate);
      if (diff !== 0) return diff;
      return String(a.pmid || '').localeCompare(String(b.pmid || ''));
    }
    if (sortVal === 'sampleSize') {
      return (b.sampleSize || 0) - (a.sampleSize || 0);
    }
    return 0;
  });

  if (filtered.length === 0) {
    renderActiveFilterBar(searchText, periodVal, 0, 0);
    let emptyMsg = '🔍 該当する論文は見つかりませんでした。';
    if (selectedJournals && selectedJournals.size === 0) {
      emptyMsg = '📚 表示する雑誌が選択されていません。<br>上部の「対象誌」ドロップダウンから雑誌にチェックを入れてください。';
    } else if (currentFilterTab === 'read') {
      emptyMsg = '☑ 既読の論文はまだありません。読んだ論文の「☐ 既読」をチェックするとここに表示されます。';
    } else if (currentFilterTab === 'bookmarks') {
      emptyMsg = '❤️ ブックマークされた論文はありません。';
    } else if (readCount > 0) {
      emptyMsg = `✨ すべての未読論文を読み終えました！（既読論文が ${readCount} 件あります。「☑ 既読のみ」または「📋 全件表示」タブで確認できます）`;
    }
    paperListEl.innerHTML = `
      <div class="loading-state" style="text-align: center; padding: 32px 16px;">
        <p style="font-size: 14px; color: var(--text-secondary); line-height: 1.6;">${emptyMsg}</p>
      </div>
    `;
    return;
  }

  // 検索語がある場合は集約内論文も直接ヒット・表示させる。通常一覧では同一試験・同一テーマを集約表示
  const groupedItems = searchText
    ? filtered.map(p => ({ rep: p, related: [] }))
    : groupPapersByTopic(filtered);

  renderActiveFilterBar(searchText, periodVal, filtered.length, groupedItems.length);

  currentGroupedItems = groupedItems;
  currentSearchText = searchText;
  visibleCount = PAGE_SIZE;
  renderVisiblePage(paperListEl);
}

const PAGE_SIZE = 30;
let visibleCount = PAGE_SIZE;
let currentGroupedItems = [];
let currentAllGroupsMap = new Map();
let currentSearchText = '';
let loadMoreObserver = null;

function renderPaperCardHtml({ rep: paper, related }, searchText) {
    const pmidStr = String(paper.pmid);
    const isBookmarked = bookmarks.map(String).includes(pmidStr);
    const isRead = readPapers.map(String).includes(pmidStr);

    const evMeta = getEvidenceLevelMeta(paper);
    const groupNew = getGroupNewStatus(paper, related, Date.now(), 7);

    const sampleUnit = paper.sampleUnit || '例';
    const isPatientVsProc = /patients?/i.test(String(paper.sampleSizeBasis || '')) && /手技|procedures?/i.test(`${paper.summaryJa || ''} ${paper.abstract || ''}`);
    const isSubgroupBadge = isSubgroupSampleBadge(paper);
    const splitArmMatch = String(paper.sampleSizeBasis || '').match(/[（(]((?:介入|保有者)\d+例・対照\d+例|追跡可能\d+例|入院件数)[）)]/);
    const badgeSuffix = splitArmMatch ? `（${splitArmMatch[1]}）` : (isPatientVsProc ? '（患者数）' : (isSubgroupBadge ? '（部分集団）' : ''));
    const sampleStr = paper.sampleSize > 0
      ? `N=${paper.sampleSize.toLocaleString()}${sampleUnit}${badgeSuffix}`
      : 'N不明';
    const isNoAbstract = !hasPaperAbstract(paper);
    let domainBadgeHtml = '';
    if (paper._domain === 'basic') {
      domainBadgeHtml = '<span class="domain-badge basic">🧪 基礎・その他</span>';
    } else if (paper._domain === 'device') {
      domainBadgeHtml = '<span class="domain-badge device">🔋 デバイス</span>';
    } else if (paper._epRegion === 'ventricular') {
      domainBadgeHtml = '<span class="domain-badge ep-v">⚡ 心室性</span>';
    } else {
      domainBadgeHtml = '<span class="domain-badge ep-sv">🫀 上室性</span>';
    }

    const titleJaHtml = highlightEscapedHtml(escapeHtml(normalizeMedicalTerms(paper.titleJa || paper.title)), searchText);
    const titleEnHtml = highlightEscapedHtml(escapeHtml(paper.title), searchText);
    const cardSiblings = related.length > 0 ? related : (currentAllGroupsMap.get(pmidStr) || []);
    const ytVideo = getPaperYoutubeVideo(paper, cardSiblings);
    const ytBadgeHtml = ytVideo
      ? `<a class="youtube-video-badge" href="${escapeHtml(ytVideo.url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation();" onpointerdown="event.stopPropagation();" ontouchstart="event.stopPropagation();" title="${escapeHtml(ytVideo.title || 'YouTubeで解説動画を見る')}">🎬 解説動画あり！</a>`
      : '';
    const effSum = getEffectiveSummary(paper, cardSiblings);
    const fallbackNoteHtml = effSum.status === 'group-fallback' && effSum.sourcePaper
      ? `<div style="font-size:11.5px; color: var(--text-muted); margin-bottom:4px;">※同一グループの要約済み論文（PMID ${escapeHtml(String(effSum.sourcePaper.pmid))}${effSum.sourcePaper.sampleSize > 0 ? `・N=${effSum.sourcePaper.sampleSize.toLocaleString()}${effSum.sourcePaper.sampleUnit || '例'}` : ''}）の要点を参照表示（本論文と症例数が異なる場合があります）</div>`
      : '';
    const summaryRawHtml = effSum.status === 'no-abstract'
      ? ''
      : (effSum.text
          ? `${fallbackNoteHtml}${formatPaperPointsHtml(effSum.text, true)}`
          : '<div style="color: var(--text-muted); font-size: 12.5px;">要約未生成</div>');
    const summaryInnerHtml = searchText && summaryRawHtml
      ? summaryRawHtml.replace(/>([^<]+)</g, (_, t) => `>${highlightEscapedHtml(t, searchText)}<`)
      : summaryRawHtml;

    const relatedHtml = related.length > 0 ? `
      <div class="related-group-box" onclick="event.stopPropagation();" onpointerdown="event.stopPropagation();" ontouchstart="event.stopPropagation();">
        <button type="button" class="related-group-toggle" onclick="event.stopPropagation(); window.toggleRelatedGroup(this);">
          <span>${paper.studyTypeLabel === 'メタ分析' ? `📊 同テーマのメタ分析 ほか${related.length}件（計${related.length + 1}件）` : `🔗 同一試験・関連論文 ${related.length}件`}</span>
          <span class="related-chevron">▾</span>
        </button>
        <div class="related-group-list" style="display: none;">
          ${related.map(r => `
            <div class="related-paper-item" onclick="event.stopPropagation(); openDetail('${r.pmid}')">
              <div class="related-paper-meta">${formatPubDateJa(r.pubDate)} | ${escapeHtml(getJournalDisplayName(r))} | ${escapeHtml(r.studyTypeLabel || '')}</div>
              <div class="related-paper-title">${escapeHtml(normalizeMedicalTerms(r.titleJa || r.title))}</div>
            </div>
          `).join('')}
        </div>
      </div>
    ` : '';

    return `
      <div class="paper-card ${groupNew.isNew ? 'is-new' : ''} ${isRead ? 'is-read' : ''}" onclick="openDetail('${paper.pmid}')">
        <div class="paper-card-header">
          <div class="card-badges">
            ${groupNew.isNew ? '<span class="new-badge">✨ 新着</span>' : (groupNew.hasRelatedNew ? `<span class="new-badge related-new-badge">✨ 関連に新着あり (${groupNew.relatedNewCount}件)</span>` : '')}
            ${domainBadgeHtml}
            <span class="design-badge ${evMeta.badgeClass}" title="研究デザイン: ${escapeHtml(evMeta.detailLabel)}">${escapeHtml(evMeta.label)}</span>
            ${isNoAbstract ? '<span class="domain-badge pending-abs">⏳ 抄録待ち</span>' : ''}
            ${ytBadgeHtml}
            <span class="sample-badge">👥 ${sampleStr}</span>
          </div>
          <div class="card-actions" onclick="event.stopPropagation();" onpointerdown="event.stopPropagation();" ontouchstart="event.stopPropagation();">
            <button type="button" class="read-btn ${isRead ? 'active' : ''}" onclick="event.stopPropagation(); toggleRead('${paper.pmid}');" onpointerdown="event.stopPropagation();" ontouchstart="event.stopPropagation();" title="${isRead ? 'タップで未読に戻す' : '手動で既読にする（一覧から非表示）'}">
              ${isRead ? '☑ 既読' : '☐ 既読（非表示）'}
            </button>
            <button type="button" class="bookmark-btn ${isBookmarked ? 'active' : ''}" onclick="event.stopPropagation(); toggleBookmark('${paper.pmid}');" onpointerdown="event.stopPropagation();" ontouchstart="event.stopPropagation();" title="${isBookmarked ? 'ブックマークを外す' : 'ブックマークに保存'}">
              ${isBookmarked ? '❤️' : '🤍'}
            </button>
          </div>
        </div>
        <div class="card-date-journal">
          📅 ${formatPubDateJa(paper.pubDate)} | 📖 ${escapeHtml(getJournalDisplayName(paper))}
        </div>
        <div class="card-title-ja">${titleJaHtml}</div>
        <div class="card-title-en">(${titleEnHtml})</div>
        ${summaryInnerHtml ? `<div class="card-summary-box">${summaryInnerHtml}</div>` : ''}
        ${relatedHtml}
        <div class="card-footer">
          <span>抄録全訳・原文を見る</span>
          <span>➔</span>
        </div>
      </div>
    `;
}

function renderVisiblePage(paperListEl) {
  const slice = currentGroupedItems.slice(0, visibleCount);
  const remaining = Math.max(0, currentGroupedItems.length - slice.length);
  const cardsHtml = slice.map(item => renderPaperCardHtml(item, currentSearchText)).join('');
  const moreHtml = remaining > 0
    ? `<div class="load-more-container"><button type="button" id="loadMoreBtn" class="load-more-btn">さらに表示（残り ${remaining}件）</button></div>`
    : '';
  paperListEl.innerHTML = cardsHtml + moreHtml;

  const loadMoreBtn = document.getElementById('loadMoreBtn');
  if (loadMoreObserver) {
    loadMoreObserver.disconnect();
    loadMoreObserver = null;
  }
  if (loadMoreBtn) {
    loadMoreBtn.addEventListener('click', () => {
      visibleCount += PAGE_SIZE;
      renderVisiblePage(paperListEl);
    });
    if ('IntersectionObserver' in window) {
      loadMoreObserver = new IntersectionObserver((entries) => {
        if (entries.some(e => e.isIntersecting)) {
          visibleCount += PAGE_SIZE;
          renderVisiblePage(paperListEl);
        }
      }, { rootMargin: '250px' });
      loadMoreObserver.observe(loadMoreBtn);
    }
  }
}

window.toggleRelatedGroup = function(btn) {
  const box = btn?.closest('.related-group-box');
  if (!box) return;
  const list = box.querySelector('.related-group-list');
  const chev = box.querySelector('.related-chevron');
  if (!list) return;
  const isOpen = list.style.display !== 'none';
  list.style.display = isOpen ? 'none' : 'flex';
  if (chev) chev.textContent = isOpen ? '▾' : '▴';
};

window.toggleRead = function(pmid) {
  const pmidStr = String(pmid);
  const isCurrentlyRead = readPapers.map(String).includes(pmidStr);
  readItemMap = recordItemChange(readItemMap, pmidStr, !isCurrentlyRead, Date.now());
  persistItemMaps();
  showToast(isCurrentlyRead ? '未読に戻しました' : '☑ 既読マークをつけました（一覧から非表示）');
  renderPapers();
  debouncedPushRunner.schedule(getSyncCode());
};

window.toggleBookmark = function(pmid) {
  const pmidStr = String(pmid);
  const isCurrentlyBm = bookmarks.map(String).includes(pmidStr);
  bookmarkItemMap = recordItemChange(bookmarkItemMap, pmidStr, !isCurrentlyBm, Date.now());
  persistItemMaps();
  showToast(isCurrentlyBm ? 'ブックマークから削除しました' : '❤️ ブックマークに保存しました');
  renderPapers();
  debouncedPushRunner.schedule(getSyncCode());
};

function syncModalFromCurrentUrl() {
  const urlParams = new URLSearchParams(window.location.search);
  const hashMatch = window.location.hash.match(/paper=([^&]+)/);
  const param = urlParams.get('paper') || (hashMatch ? decodeURIComponent(hashMatch[1]) : '');
  if (param) {
    restorePaperFromUrl();
  } else {
    const modal = document.getElementById('detailModal');
    if (modal && modal.style.display === 'flex') {
      closeModal({ skipHistory: true });
    }
  }
}
window.addEventListener('popstate', syncModalFromCurrentUrl);
window.addEventListener('hashchange', syncModalFromCurrentUrl);
document.addEventListener('click', (ev) => {
  const anchor = ev.target?.closest?.('a[href]');
  if (!anchor) return;
  try {
    const u = new URL(anchor.href, window.location.href);
    const param = u.searchParams.get('paper');
    if (param && u.origin === window.location.origin) {
      const match = findPaperByUrlParam(allPapers, param);
      if (match) {
        ev.preventDefault();
        window.openDetail(match.pmid);
      }
    }
  } catch (_) {}
});

window.openDetail = function(pmid, options = {}) {
  const paper = allPapers.find(p => String(p.pmid) === String(pmid));
  if (!paper) return;
  currentDetailPaper = paper;

  if (!options.skipHistory && window.history?.pushState) {
    try {
      const nextUrl = new URL(window.location.href);
      if (nextUrl.searchParams.get('paper') !== String(paper.pmid)) {
        nextUrl.searchParams.set('paper', String(paper.pmid));
        window.history.pushState({ paper: String(paper.pmid) }, '', nextUrl.toString());
      }
    } catch (_) {}
  }

  // iOS Safari 対策: モーダル開閉時のフォントサイズクラス再確定
  loadFontSizePreference();

  const modalBody = document.getElementById('modalBody');
  const pmidStr = String(paper.pmid);
  const isRead = readPapers.includes(pmidStr);
  const isBookmarked = bookmarks.includes(pmidStr);

  // 論文のポイント (summaryJa) — カード・検索・RCTフィルタ・詳細モーダルで同一の getEffectiveSummary を使用
  const allGroupsForModal = groupPapersByTopic(allPapers);
  const myGroupForModal = allGroupsForModal.find(g => String(g.rep.pmid) === pmidStr || g.related.some(r => String(r.pmid) === pmidStr));
  const modalSiblings = myGroupForModal ? [myGroupForModal.rep, ...myGroupForModal.related].filter(r => String(r.pmid) !== pmidStr) : [];
  const effModalSum = getEffectiveSummary(paper, modalSiblings);
  let formattedPointsHtml = effModalSum.status === 'no-abstract'
    ? '<span style="color: var(--text-muted);">抄録待ち（PubMed登録後に自動生成されます）</span>'
    : (effModalSum.status === 'ok'
        ? formatPaperPointsHtml(effModalSum.text, false)
        : (effModalSum.status === 'group-fallback' && effModalSum.sourcePaper
            ? `<div style="font-size:12px; color:var(--text-muted); margin-bottom:6px;">※同一グループの要約済み論文（<a href="?paper=${encodeURIComponent(String(effModalSum.sourcePaper.pmid))}" onclick="event.preventDefault(); openDetail('${effModalSum.sourcePaper.pmid}');">PMID ${escapeHtml(String(effModalSum.sourcePaper.pmid))}</a>${effModalSum.sourcePaper.sampleSize > 0 ? `・N=${effModalSum.sourcePaper.sampleSize.toLocaleString()}${effModalSum.sourcePaper.sampleUnit || '例'}` : ''}）の要点を参照表示（本論文と症例数が異なる場合があります）</div>${formatPaperPointsHtml(effModalSum.text, false)}`
            : '<span style="color: var(--text-muted);">要約未生成</span>'));

  // 抄録全訳 (abstractJa) の見出しバッジ化＆無駄な空白行完全排除
  let formattedAbsJa = formatSectionText(paper.abstractJa || paper.abstract || '抄録の全訳がありません。');

  // 英語抄録 (abstractEn) の見出しバッジ化
  let formattedAbsEn = escapeHtml(paper.abstract || '');
  formattedAbsEn = formattedAbsEn
    .replace(/\b(BACKGROUND AND AIMS|BACKGROUND AND OBJECTIVES|BACKGROUND & AIMS|BACKGROUND|OBJECTIVES?|AIMS?|METHODS AND RESULTS|METHODS & RESULTS|METHODS|RESULTS|CONCLUSIONS?):\n?/gi, '<span class="abs-header-badge" style="text-transform:uppercase;">$1</span>');

  const modalYtVideo = getPaperYoutubeVideo(paper, modalSiblings);
  const modalYtThumbUrl = modalYtVideo ? getYoutubeThumbnailUrl(modalYtVideo.url) : '';
  const modalYtCardHtml = modalYtVideo
    ? `<a class="youtube-modal-card" href="${escapeHtml(modalYtVideo.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(modalYtVideo.title || 'YouTubeで解説動画を見る')}">
        ${modalYtThumbUrl ? `<div class="youtube-modal-thumb"><img src="${escapeHtml(modalYtThumbUrl)}" alt="" loading="lazy" onerror="this.closest('.youtube-modal-thumb')?.remove()"><span class="youtube-modal-play" aria-hidden="true">▶</span></div>` : ''}
        <div class="youtube-modal-info">
          <div class="youtube-modal-cta">🎬 解説動画を見る (YouTube) ↗</div>
          ${modalYtVideo.title ? `<div class="youtube-modal-title">${escapeHtml(modalYtVideo.title)}</div>` : ''}
        </div>
      </a>`
    : '';

  modalBody.innerHTML = `
    <div class="detail-title-ja">${escapeHtml(normalizeMedicalTerms(paper.titleJa || paper.title))}</div>
    <div class="detail-title-en">(${escapeHtml(paper.title)})</div>

    ${modalYtCardHtml}

    <div class="action-row" style="flex-wrap: wrap; gap: 8px;">
      <button class="action-btn ${isRead ? 'primary' : ''}" onclick="toggleRead('${paper.pmid}'); openDetail('${paper.pmid}');">
        ${isRead ? '☑ 既読マーク中 (タップで未読化)' : '☐ 既読マークを付ける'}
      </button>
      <button class="action-btn ${isBookmarked ? 'primary' : ''}" onclick="toggleBookmark('${paper.pmid}'); openDetail('${paper.pmid}');">
        ${isBookmarked ? '❤️ ブックマーク中' : '🤍 ブックマーク追加'}
      </button>
      <button class="action-btn" onclick="sharePaper('${paper.pmid}')">
        📤 論文を共有
      </button>
      <button class="action-btn" onclick="copyCitation('${paper.pmid}')">
        📋 出典(Vancouver)をコピー
      </button>
      <a class="action-btn" href="${paper.url}" target="_blank" rel="noopener">
        🔗 PubMed 原文ページ ↗
      </a>
    </div>

    <div class="detail-meta-list">
      <div class="meta-item"><span class="meta-label">掲載日</span><span class="meta-value">${formatPubDateJa(paper.pubDate)}</span></div>
      <div class="meta-item"><span class="meta-label">雑誌名・巻号</span><span class="meta-value">${escapeHtml(getJournalDisplayName(paper))} ${escapeHtml(paper.volumeIssuePage || '')}</span></div>
      <div class="meta-item"><span class="meta-label">研究デザイン</span><span class="meta-value"><span class="design-badge ${getEvidenceLevelMeta(paper).badgeClass}">${escapeHtml(getEvidenceLevelMeta(paper).detailLabel)}</span> (N = ${paper.sampleSize > 0 ? paper.sampleSize.toLocaleString() + (paper.sampleUnit || '例') : '不明'}${(() => {
        const b = String(paper.sampleSizeBasis || '');
        let label = '';
        if (b.startsWith('analyzed:')) {
          const isSubgroup = /subset/i.test(b) || (() => {
            if (!paper.sampleSize || !paper.abstract) return false;
            const larger = [...String(paper.abstract).matchAll(/\b(\d{1,3}(?:,\d{3})+|\d{3,})\s+(?:consecutive\s+)?(?:patients|participants|subjects|individuals)\b/gi)]
              .map(m => parseInt(m[1].replace(/,/g, ''), 10))
              .some(n => n > paper.sampleSize * 1.5);
            return larger;
          })();
          label = /patients?|participants?|subjects?/i.test(b)
            ? (isSubgroup ? '解析対象患者数（部分集団）' : '解析対象患者数')
            : (isSubgroup ? '解析対象数（部分集団）' : '解析対象数');
          if (/patients?|participants?|subjects?/i.test(b) && paper.sampleSize > 0) {
            const procText = `${paper.summaryJa || ''} ${paper.abstract || ''}`.replace(/\bfirst\s+\d+\s+procedures?\b/gi, '');
            const procM = procText.match(/(\d{1,3}(?:,\d{3})+|\d{2,})\s*(?:手技|procedures?)/i);
            if (procM) {
              const procN = parseInt(procM[1].replace(/,/g, ''), 10);
              if (procN > paper.sampleSize) {
                label += `・全${procN.toLocaleString()}手技`;
              }
            }
          }
        }
        else if (b.startsWith('cohort:')) {
          const hasSmallerAnalyzed = (() => {
            if (!paper.sampleSize || !paper.abstract) return false;
            const m = String(paper.abstract).match(/\b(?:of|from)\s+(?:the\s+)?\d[\d,]*\s+(?:[a-z0-9-]+\s+){0,2}?(?:patients|participants|subjects|individuals)[^.;]{0,120},\s*(\d[\d,]*)[^.;]{0,160}\bwere\s+(?:retrospectively\s+|prospectively\s+)?(?:included|analyzed|analysed)\b/i);
            if (!m) return false;
            const sub = parseInt(m[1].replace(/,/g, ''), 10);
            return sub > 0 && sub < paper.sampleSize * 0.75;
          })();
          label = hasSmallerAnalyzed ? '患者数・コホート表記（解析対象は部分集団）' : '患者数・コホート表記';
        }
        else if (b.startsWith('general:')) label = '患者数表記';
        else if (b.startsWith('n-eq-sum:') || b.startsWith('general+arms:')) label = '群別合計';
        else if (b.startsWith('n-eq-')) label = '群記載より推定';
        else if (b.startsWith('case-report:')) label = '症例報告';
        else if (b.startsWith('basic:animal')) label = '動物頭数';
        else if (b.startsWith('basic:specimen')) label = '検体数';
        else if (b.startsWith('report-only:')) label = '報告件数のみ・患者数不明';
        const breakdownM = b.match(/[（(]((?:介入|保有者)\d+例・対照\d+例|追跡可能\d+例|入院件数)[）)]/);
        if (breakdownM && label && !label.includes(breakdownM[1])) {
          label += `（${breakdownM[1]}）`;
        }
        return label ? ` <span style="font-size:11.5px; color:var(--text-muted);">（根拠: ${label}）</span>` : '';
      })()})</span></div>
      <div class="meta-item"><span class="meta-label">著者</span><span class="meta-value">${escapeHtml(paper.authors || '著者情報なし（編集部記事等）')}</span></div>
      <div class="meta-item"><span class="meta-label">DOI</span><span class="meta-value">${(() => { const d = normalizeDoi(paper.doi); return d ? `<a href="${buildDoiUrl(d)}" target="_blank" rel="noopener noreferrer">${escapeHtml(d)}</a>` : 'N/A'; })()}</span></div>
      <div class="meta-item"><span class="meta-label">出典フォーマット</span><span class="meta-value">${escapeHtml(paper.citation)}</span></div>
    </div>

    <div class="section-block">
      <div class="section-title">💡 論文のポイント</div>
      <div class="section-content">${formattedPointsHtml}</div>
    </div>

    <div class="section-block">
      <div class="section-title">🇯🇵 抄録 (Abstract) 日本語全訳 (全文直訳)</div>
      <div class="section-content">${formattedAbsJa}</div>
    </div>

    <div class="section-block">
      <div class="section-title">🔤 抄録 (Abstract) 英語原文</div>
      <div class="section-content en">${formattedAbsEn}</div>
    </div>

    ${(() => {
      const allGroups = groupPapersByTopic(allPapers);
      const myGroup = allGroups.find(g => String(g.rep.pmid) === pmidStr || g.related.some(r => String(r.pmid) === pmidStr));
      if (!myGroup || myGroup.related.length === 0) return '';
      const siblings = [myGroup.rep, ...myGroup.related].filter(r => String(r.pmid) !== pmidStr);
      if (siblings.length === 0) return '';
      return `
        <div class="section-block">
          <div class="section-title">🔗 同一試験・関連論文 (${siblings.length}件)</div>
          <div class="section-content">
            ${siblings.map(r => `
              <div class="related-paper-item" style="cursor:pointer; margin-bottom:8px;" onclick="openDetail('${r.pmid}')">
                <div class="related-paper-meta">${formatPubDateJa(r.pubDate)} | ${escapeHtml(getJournalDisplayName(r))} | PMID: ${escapeHtml(String(r.pmid))}</div>
                <div class="related-paper-title">${escapeHtml(normalizeMedicalTerms(r.titleJa || r.title))}</div>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    })()}
  `;

  modalBody.scrollTop = 0;
  const suggestBar = document.getElementById('selectionSuggestBar');
  if (suggestBar) suggestBar.style.display = 'none';
  document.getElementById('detailModal').style.display = 'flex';
};

function closeModal(options = {}) {
  currentDetailPaper = null;
  const suggestBar = document.getElementById('selectionSuggestBar');
  if (suggestBar) suggestBar.style.display = 'none';
  document.getElementById('detailModal').style.display = 'none';

  if (!options.skipHistory && window.history?.replaceState) {
    try {
      const nextUrl = new URL(window.location.href);
      if (nextUrl.searchParams.has('paper')) {
        nextUrl.searchParams.delete('paper');
        window.history.replaceState({}, '', nextUrl.toString());
      }
    } catch (_) {}
  }
}

const REPORT_NTFY_TOPIC = 'ep_pfa_translation_reports_y3liigs4';

function openTranslationReportModal(prefillEn = '', paperCtx = null) {
  const modal = document.getElementById('translationReportModal');
  const enEl = document.getElementById('reportOriginalEn');
  const jaEl = document.getElementById('reportSuggestedJa');
  const noteEl = document.getElementById('reportNote');
  const ctxEl = document.getElementById('reportPaperContext');
  if (!modal || !enEl || !jaEl) return;

  enEl.value = prefillEn || '';
  jaEl.value = '';
  if (noteEl) noteEl.value = '';

  if (ctxEl && paperCtx) {
    ctxEl.textContent = `📄 対象論文: ${(paperCtx.titleJa || paperCtx.title || '').slice(0, 60)} (PMID: ${paperCtx.pmid})`;
    ctxEl.style.display = 'block';
    modal.dataset.pmid = String(paperCtx.pmid || '');
    modal.dataset.titleJa = String(paperCtx.titleJa || paperCtx.title || '');
  } else if (ctxEl) {
    ctxEl.style.display = 'none';
    modal.dataset.pmid = '';
    modal.dataset.titleJa = '';
  }

  modal.style.display = 'flex';
  const body = modal.querySelector('.modal-body');
  if (body) body.scrollTop = 0;

  setTimeout(() => {
    try {
      if (prefillEn) jaEl.focus();
      else enEl.focus();
    } catch (_) {}
  }, 80);
}

function setupTranslationReportSystem() {
  const settingsBtn = document.getElementById('settingsReportTranslationBtn');
  if (settingsBtn) {
    settingsBtn.addEventListener('click', () => {
      const sm = document.getElementById('settingsModal');
      if (sm) sm.style.display = 'none';
      openTranslationReportModal('', null);
    });
  }

  const reportModal = document.getElementById('translationReportModal');
  const closeReportBtn = document.getElementById('closeTranslationReportModal');
  if (closeReportBtn && reportModal) {
    closeReportBtn.addEventListener('click', () => {
      reportModal.style.display = 'none';
    });
  }
  if (reportModal) {
    reportModal.addEventListener('click', (e) => {
      if (e.target.id === 'translationReportModal') {
        reportModal.style.display = 'none';
      }
    });
  }

  // 英語原文のテキスト選択を検知して提案バーを表示
  const suggestBar = document.getElementById('selectionSuggestBar');
  const suggestBtn = document.getElementById('selectionSuggestBtn');
  const suggestPreview = document.getElementById('selectionSuggestPreview');
  let lastSelectedEnText = '';

  const checkEnglishSelection = () => {
    const detailModal = document.getElementById('detailModal');
    if (!suggestBar || !detailModal || detailModal.style.display !== 'flex') {
      if (suggestBar) suggestBar.style.display = 'none';
      return;
    }
    const sel = window.getSelection();
    const text = sel ? sel.toString().trim() : '';
    if (!text || text.length > 300) {
      suggestBar.style.display = 'none';
      return;
    }
    const anchorEl = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
    const focusEl = sel.focusNode && (sel.focusNode.nodeType === 1 ? sel.focusNode : sel.focusNode.parentElement);
    const inEnglishBox = (anchorEl && anchorEl.closest('.section-content.en')) || (focusEl && focusEl.closest('.section-content.en'));
    if (!inEnglishBox) {
      suggestBar.style.display = 'none';
      return;
    }
    lastSelectedEnText = text;
    if (suggestPreview) {
      suggestPreview.textContent = text.length > 26 ? `${text.slice(0, 26)}…` : text;
    }
    suggestBar.style.display = 'flex';
  };

  let selTimer = null;
  document.addEventListener('selectionchange', () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(checkEnglishSelection, 140);
  });

  if (suggestBtn) {
    suggestBtn.addEventListener('click', () => {
      if (!lastSelectedEnText) return;
      openTranslationReportModal(lastSelectedEnText, currentDetailPaper);
    });
  }

  const submitBtn = document.getElementById('submitTranslationReportBtn');
  if (submitBtn) {
    submitBtn.addEventListener('click', async () => {
      const originalEn = (document.getElementById('reportOriginalEn')?.value || '').trim();
      const suggestedJa = (document.getElementById('reportSuggestedJa')?.value || '').trim();
      const note = (document.getElementById('reportNote')?.value || '').trim();

      if (!originalEn) {
        showToast('⚠️ もとの英単語・フレーズを入力してください');
        return;
      }
      if (!suggestedJa) {
        showToast('⚠️ 正しい日本語を入力してください');
        return;
      }

      submitBtn.disabled = true;
      submitBtn.textContent = '送信中...';

      const payload = {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        createdAt: new Date().toISOString(),
        originalEn,
        suggestedJa,
        note,
        pmid: reportModal?.dataset.pmid || '',
        titleJa: reportModal?.dataset.titleJa || '',
      };

      try {
        const res = await fetch(`https://ntfy.sh/${REPORT_NTFY_TOPIC}`, {
          method: 'POST',
          headers: {
            'Title': `Translation Report: ${originalEn.slice(0, 40)}`,
          },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);

        try {
          const hist = JSON.parse(localStorage.getItem('ep_translation_reports_history') || '[]');
          hist.unshift(payload);
          localStorage.setItem('ep_translation_reports_history', JSON.stringify(hist.slice(0, 50)));
        } catch (_) {}

        if (reportModal) reportModal.style.display = 'none';
        showToast('✅ ご報告ありがとうございます！製作者へ送信しました');
      } catch (err) {
        console.error('Translation report send failed:', err);
        showToast('⚠️ 送信に失敗しました。通信環境をご確認ください');
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = '📤 製作者へ報告を送信する';
      }
    });
  }
}

window.sharePaper = async function(pmid) {
  const paper = allPapers.find(p => String(p.pmid) === String(pmid));
  if (!paper) return;

  const title = normalizeMedicalTerms(paper.titleJa || paper.title);
  const appPaperUrl = getPaperAppUrl(paper.pmid);
  const noteUrl = 'https://note.com/dreamy_weasel596/n/n862b06f366b9';
  const shareText = `【最新医学論文】${title} (${getJournalDisplayName(paper)})\n\n💡 日本語ポイント・抄録全訳はこちら\n${appPaperUrl}\n\n📝 アプリ紹介 (note)\n${noteUrl}`;
  const shareData = {
    title: title,
    text: shareText,
    url: appPaperUrl
  };

  if (navigator.share) {
    try {
      await navigator.share(shareData);
      return;
    } catch (e) {
      if (e.name !== 'AbortError') {
        console.error('Share failed:', e);
      }
    }
  }

  // フォールバック: クリップボードにアプリ個別URLコピー
  if (navigator.clipboard) {
    navigator.clipboard.writeText(shareText).then(() => {
      showToast('🔗 論文の個別URLをクリップボードにコピーしました！');
    });
  }
};

window.copyCitation = function(pmid) {
  const paper = allPapers.find(p => String(p.pmid) === String(pmid));
  if (paper && paper.citation) {
    navigator.clipboard.writeText(paper.citation).then(() => {
      showToast('📋 出典フォーマットをコピーしました！');
    });
  }
};

let toastHideTimer = null;
function showToast(msg) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  if (toastHideTimer) clearTimeout(toastHideTimer);
  toast.textContent = msg;
  toast.style.display = 'block';
  toastHideTimer = setTimeout(() => {
    toast.style.display = 'none';
    toastHideTimer = null;
  }, 2500);
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
