import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { normalizeDoi } from './doiUtils.js';

export const YOUTUBE_CHANNEL_ID = 'UCw3F1xjSDqcsarWVRef-5wQ';
export const YOUTUBE_RSS_URL = `https://www.youtube.com/feeds/videos.xml?channel_id=${YOUTUBE_CHANNEL_ID}`;

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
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

    const cleanTitle = entry.title
      .replace(/\s*【[^】]*(?:5分で診る|EP\d+)[^】]*】\s*$/g, '')
      .replace(/\s*#shorts\b.*$/i, '')
      .trim();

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

async function main() {
  const ytJsonPath = 'public/youtube_videos.json';
  const papersJsonPath = 'public/papers.json';

  const existingData = fs.existsSync(ytJsonPath)
    ? JSON.parse(fs.readFileSync(ytJsonPath, 'utf-8'))
    : { updatedAt: '', videos: {} };

  const papersData = fs.existsSync(papersJsonPath)
    ? JSON.parse(fs.readFileSync(papersJsonPath, 'utf-8'))
    : { papers: [] };

  const res = await fetch(YOUTUBE_RSS_URL, { headers: { 'User-Agent': 'EP-PFA-Papers-Sync/1.0' } });
  if (!res.ok) {
    throw new Error(`YouTube RSS fetch failed: HTTP ${res.status}`);
  }
  const xml = await res.text();
  const entries = parseYoutubeRssEntries(xml);
  const { data: nextData, addedCount } = mergeRssIntoYoutubeVideos(existingData, entries, papersData.papers || []);

  const prevVideosStr = JSON.stringify(existingData.videos || {});
  const nextVideosStr = JSON.stringify(nextData.videos || {});
  if (prevVideosStr === nextVideosStr) {
    console.log(`[YouTube Sync] 変更なし（RSS ${entries.length}件確認・登録キー計 ${Object.keys(nextData.videos).length}件）`);
    return;
  }

  fs.writeFileSync(ytJsonPath, JSON.stringify(nextData, null, 2) + '\n', 'utf-8');
  const uniqueUrls = new Set(Object.values(nextData.videos).map(v => v.url));
  console.log(`[YouTube Sync] ✅ 更新完了: RSS ${entries.length}件 → 登録動画 ${uniqueUrls.size}本（キー計 ${Object.keys(nextData.videos).length}件、新規追加キー ${addedCount}件）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error('[YouTube Sync] Error:', err.message);
    process.exit(1);
  });
}
