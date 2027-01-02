import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { normalizeDoi } from './doiUtils.js';

export const YOUTUBE_CHANNEL_ID = 'UCw3F1xjSDqcsarWVRef-5wQ';
export const YOUTUBE_UPLOADS_PLAYLIST_ID = YOUTUBE_CHANNEL_ID.replace(/^UC/, 'UU');
export const YOUTUBE_RSS_URL = `https://www.youtube.com/feeds/videos.xml?channel_id=${YOUTUBE_CHANNEL_ID}`;
export const YOUTUBE_PLAYLIST_RSS_URL = `https://www.youtube.com/feeds/videos.xml?playlist_id=${YOUTUBE_UPLOADS_PLAYLIST_ID}`;

export const YOUTUBE_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const DEFAULT_RETRY_DELAYS_MS = [30_000, 60_000, 120_000];

const DEFAULT_FETCH_HEADERS = {
  'User-Agent': YOUTUBE_USER_AGENT,
  Accept: 'application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
  'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8'
};

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isRetryableHttpStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

/**
 * 単一フィードURLをリトライ付きで取得する（HTTP 429 / 5xx またはネットワークエラー時に 30s → 60s → 120s で最大4回試行）。
 */
export async function fetchFeedWithRetry(url, options = {}) {
  const {
    label = 'RSS',
    fetchFn = fetch,
    sleepFn = defaultSleep,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    headers = DEFAULT_FETCH_HEADERS,
    logFn = console.log
  } = options;

  const maxAttempts = retryDelaysMs.length + 1;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchFn(url, { headers });
      logFn(`[YouTube Sync] [${label}] attempt ${attempt}/${maxAttempts}: HTTP ${res.status} (${url})`);

      if (res.ok) {
        return await res.text();
      }

      lastError = new Error(`YouTube RSS fetch failed (${label}): HTTP ${res.status}`);
      if (!isRetryableHttpStatus(res.status) || attempt === maxAttempts) {
        throw lastError;
      }
    } catch (err) {
      if (err === lastError) {
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err));
      logFn(`[YouTube Sync] [${label}] attempt ${attempt}/${maxAttempts}: network error (${lastError.message})`);
      if (attempt === maxAttempts) {
        throw lastError;
      }
    }

    const delayMs = retryDelaysMs[attempt - 1];
    logFn(`[YouTube Sync] [${label}] ${Math.round(delayMs / 1000)}秒後に再試行します...`);
    await sleepFn(delayMs);
  }

  throw lastError || new Error(`YouTube RSS fetch failed (${label})`);
}

/**
 * channel_id フィードをリトライ付きで試し、全試行失敗時は playlist_id（UC→UU）代替フィードへフォールバックする。
 */
export async function fetchYoutubeRssWithFallback(options = {}) {
  const {
    channelUrl = YOUTUBE_RSS_URL,
    playlistUrl = YOUTUBE_PLAYLIST_RSS_URL,
    fetchFn = fetch,
    sleepFn = defaultSleep,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    headers = DEFAULT_FETCH_HEADERS,
    logFn = console.log
  } = options;

  try {
    const xml = await fetchFeedWithRetry(channelUrl, {
      label: 'channel_id',
      fetchFn,
      sleepFn,
      retryDelaysMs,
      headers,
      logFn
    });
    logFn(`[YouTube Sync] フィード取得成功: channel_id フィード (${channelUrl})`);
    return { xml, source: 'channel_id', url: channelUrl };
  } catch (channelErr) {
    logFn(`[YouTube Sync] channel_id フィード全試行失敗 (${channelErr.message})。代替 playlist_id フィードへフォールバックします...`);
    try {
      const xml = await fetchFeedWithRetry(playlistUrl, {
        label: 'playlist_id',
        fetchFn,
        sleepFn,
        retryDelaysMs,
        headers,
        logFn
      });
      logFn(`[YouTube Sync] フィード取得成功: playlist_id 代替フィード (${playlistUrl})`);
      return { xml, source: 'playlist_id', url: playlistUrl };
    } catch (playlistErr) {
      throw new Error(
        `YouTube RSS fetch failed on both feeds (channel_id: ${channelErr.message}; playlist_id: ${playlistErr.message})`
      );
    }
  }
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function cleanYoutubeTitle(title) {
  return String(title || '')
    .replace(/\s*【[^】]*(?:5分で診る|EP\d+|Other\d+|SP\d+)[^】]*】\s*$/g, '')
    .replace(/\s*#shorts\b.*$/i, '')
    .trim();
}

export function extractYoutubeVideoId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^[A-Za-z0-9_-]{11}$/.test(raw)) return raw;
  const patterns = [
    /(?:youtu\.be\/)([A-Za-z0-9_-]{11})/,
    /[?&]v=([A-Za-z0-9_-]{11})/,
    /\/shorts\/([A-Za-z0-9_-]{11})/,
    /\/embed\/([A-Za-z0-9_-]{11})/
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m) return m[1];
  }
  return '';
}

/**
 * YouTube 公開 RSS XML から動画エントリを抽出し、概要欄の DOI / PMID と Shorts 判定を返す。
 */
export function parseYoutubeRssEntries(xml) {
  const entries = [];
  for (const [, block] of String(xml || '').matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const videoId = (block.match(/<yt:videoId>(.*?)<\/yt:videoId>/) || [])[1] || '';
    if (!videoId) continue;
    const title = decodeXmlEntities((block.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '').trim();
    const link = (block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/) || [])[1] || '';
    const desc = decodeXmlEntities((block.match(/<media:description>([\s\S]*?)<\/media:description>/) || [])[1] || '');
    const published = (block.match(/<published>(.*?)<\/published>/) || [])[1] || '';
    const isShort = /\/shorts\//i.test(link) || /#shorts\b/i.test(title);

    const doiMatch = desc.match(/10\.\d{4,9}\/[^\s"<>()\[\]]+/i);
    const doi = doiMatch ? normalizeDoi(doiMatch[0].replace(/[.,;)\]]+$/, '')).toLowerCase() : '';
    const pmidMatch = desc.match(/PMID[:：\s]*(\d{7,9})/i);
    const pmid = pmidMatch ? pmidMatch[1] : '';

    entries.push({
      videoId,
      url: `https://youtu.be/${videoId}`,
      title,
      doi,
      pmid,
      isShort,
      published
    });
  }
  return entries;
}

/**
 * 既存の youtube_videos.json に RSS エントリをマージする。
 * - 既存登録は消さずに累積保持（RSSの直近15件から流れても過去の動画が消えない）
 * - 同一論文に本編動画と Shorts の両方がある場合は本編動画を優先（Shorts で本編を上書きしない）
 * - papers.json に一致する PMID があれば PMID と DOI の両キーで登録する
 */
export function mergeRssIntoYoutubeVideos(existingData, rssEntries, papers = []) {
  const existingVideos = (existingData && typeof existingData.videos === 'object' && existingData.videos)
    ? { ...existingData.videos }
    : {};

  const pmidByDoi = new Map();
  for (const p of papers) {
    const d = normalizeDoi(p?.doi).toLowerCase();
    const pm = String(p?.pmid || '').trim();
    if (d && pm) pmidByDoi.set(d, pm);
  }

  // 本編動画を先に処理し、Shorts は本編がない論文にのみフォールバック登録する
  const ordered = [
    ...rssEntries.filter(e => !e.isShort),
    ...rssEntries.filter(e => e.isShort)
  ];

  const nonShortKeys = new Set();
  let addedCount = 0;

  for (const entry of ordered) {
    if (!entry.doi && !entry.pmid) continue;
    const matchedPmid = entry.pmid || (entry.doi ? pmidByDoi.get(entry.doi) || '' : '');
    const keys = [matchedPmid, entry.doi].filter(Boolean);
    if (keys.length === 0) continue;

    // Shorts が本編動画（今回RSSまたは既存登録）を上書きしないよう保護
    if (entry.isShort && keys.some(k => nonShortKeys.has(k) || existingVideos[k]?.url)) {
      continue;
    }

    const cleanTitle = cleanYoutubeTitle(entry.title);

    for (const k of keys) {
      if (!entry.isShort) nonShortKeys.add(k);
      if (!existingVideos[k] || existingVideos[k].url !== entry.url) {
        if (!existingVideos[k]) addedCount++;
        existingVideos[k] = {
          url: entry.url,
          title: cleanTitle || entry.title
        };
      }
    }
  }

  return {
    data: {
      updatedAt: new Date().toISOString().split('T')[0],
      videos: existingVideos
    },
    addedCount
  };
}

/**
 * RSS障害時の手動登録フォールバック：1件の動画を指定DOI/PMIDで youtube_videos.json 形式にマージする。
 * - 既に同じ video_id（url）が登録済みの場合は重複追加しない。
 * - 既存キーは一切破壊しない。
 */
export function mergeManualVideoIntoYoutubeVideos(existingData, manualInput, papers = []) {
  const existingVideos = (existingData && typeof existingData.videos === 'object' && existingData.videos)
    ? { ...existingData.videos }
    : {};

  const videoId = extractYoutubeVideoId(manualInput?.videoId);
  if (!videoId) {
    throw new Error(`Invalid video_id: "${manualInput?.videoId || ''}"`);
  }

  const rawKey = String(manualInput?.doiOrPmid || '').trim();
  if (!rawKey) {
    throw new Error('Manual registration requires doi_or_pmid');
  }

  const url = `https://youtu.be/${videoId}`;
  const alreadyRegistered = Object.values(existingVideos).some((v) => v && v.url === url);
  if (alreadyRegistered) {
    return {
      data: {
        updatedAt: existingData?.updatedAt || new Date().toISOString().split('T')[0],
        videos: existingVideos
      },
      addedCount: 0,
      skippedDuplicate: true,
      keys: []
    };
  }

  const pmidByDoi = new Map();
  const doiByPmid = new Map();
  const paperByKey = new Map();
  for (const p of papers) {
    const d = normalizeDoi(p?.doi).toLowerCase();
    const pm = String(p?.pmid || '').trim();
    if (d && pm) {
      pmidByDoi.set(d, pm);
      doiByPmid.set(pm, d);
    }
    if (d) paperByKey.set(d, p);
    if (pm) paperByKey.set(pm, p);
  }

  let doi = '';
  let pmid = '';
  if (/^\d{7,9}$/.test(rawKey)) {
    pmid = rawKey;
    doi = doiByPmid.get(pmid) || '';
  } else {
    doi = normalizeDoi(rawKey).toLowerCase();
    pmid = pmidByDoi.get(doi) || '';
  }

  const keys = [pmid, doi].filter(Boolean);
  if (keys.length === 0) {
    throw new Error(`Could not resolve valid DOI or PMID from: "${rawKey}"`);
  }

  const matchedPaper = paperByKey.get(pmid) || paperByKey.get(doi) || null;
  const fallbackTitle = matchedPaper?.titleJa || matchedPaper?.title || videoId;
  const resolvedTitle = cleanYoutubeTitle(manualInput?.title) || fallbackTitle;

  let addedCount = 0;
  for (const k of keys) {
    if (!existingVideos[k]) addedCount++;
    existingVideos[k] = {
      url,
      title: resolvedTitle
    };
  }

  return {
    data: {
      updatedAt: new Date().toISOString().split('T')[0],
      videos: existingVideos
    },
    addedCount,
    skippedDuplicate: false,
    keys
  };
}

export async function fetchYoutubeVideoTitle(videoId, options = {}) {
  const { fetchFn = fetch, headers = DEFAULT_FETCH_HEADERS } = options;
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`;
  try {
    const res = await fetchFn(oembedUrl, { headers });
    if (!res.ok) return '';
    const json = await res.json();
    return String(json?.title || '').trim();
  } catch {
    return '';
  }
}

async function main() {
  const ytJsonPath = 'public/youtube_videos.json';
  const papersJsonPath = 'public/papers.json';

  const existingData = fs.existsSync(ytJsonPath)
    ? JSON.parse(fs.readFileSync(ytJsonPath, 'utf-8'))
    : { updatedAt: '', videos: {} };

  const papersData = fs.existsSync(papersJsonPath)
    ? JSON.parse(fs.readFileSync(papersJsonPath, 'utf-8'))
    : { papers: [] };

  const manualVideoId = String(process.env.MANUAL_VIDEO_ID || '').trim();
  const manualDoiOrPmid = String(process.env.MANUAL_DOI_OR_PMID || '').trim();
  const manualTitleInput = String(process.env.MANUAL_VIDEO_TITLE || '').trim();

  if (manualVideoId) {
    console.log(`[YouTube Sync] 手動登録モード: video_id=${manualVideoId}, doi_or_pmid=${manualDoiOrPmid}`);
    const extractedId = extractYoutubeVideoId(manualVideoId);
    const resolvedTitle = manualTitleInput || (extractedId ? await fetchYoutubeVideoTitle(extractedId) : '');
    const { data: nextData, addedCount, skippedDuplicate, keys } = mergeManualVideoIntoYoutubeVideos(
      existingData,
      { videoId: manualVideoId, doiOrPmid: manualDoiOrPmid, title: resolvedTitle },
      papersData.papers || []
    );

    if (skippedDuplicate) {
      console.log(`[YouTube Sync] 変更なし（video_id=${extractedId} はすでに登録済みのため重複追加をスキップ・登録キー計 ${Object.keys(nextData.videos).length}件）`);
      return;
    }

    fs.writeFileSync(ytJsonPath, JSON.stringify(nextData, null, 2) + '\n', 'utf-8');
    const uniqueUrls = new Set(Object.values(nextData.videos).map(v => v.url));
    console.log(`[YouTube Sync] ✅ 手動登録完了: keys=[${keys.join(', ')}] → 登録動画 ${uniqueUrls.size}本（キー計 ${Object.keys(nextData.videos).length}件、新規追加キー ${addedCount}件）`);
    return;
  }

  const { xml, source } = await fetchYoutubeRssWithFallback();
  const entries = parseYoutubeRssEntries(xml);
  const { data: nextData, addedCount } = mergeRssIntoYoutubeVideos(existingData, entries, papersData.papers || []);

  const prevVideosStr = JSON.stringify(existingData.videos || {});
  const nextVideosStr = JSON.stringify(nextData.videos || {});
  if (prevVideosStr === nextVideosStr) {
    console.log(`[YouTube Sync] 変更なし（取得元: ${source} / RSS ${entries.length}件確認・登録キー計 ${Object.keys(nextData.videos).length}件）`);
    return;
  }

  fs.writeFileSync(ytJsonPath, JSON.stringify(nextData, null, 2) + '\n', 'utf-8');
  const uniqueUrls = new Set(Object.values(nextData.videos).map(v => v.url));
  console.log(`[YouTube Sync] ✅ 更新完了（取得元: ${source}）: RSS ${entries.length}件 → 登録動画 ${uniqueUrls.size}本（キー計 ${Object.keys(nextData.videos).length}件、新規追加キー ${addedCount}件）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[YouTube Sync] Error:', err.message);
    process.exit(1);
  });
}
