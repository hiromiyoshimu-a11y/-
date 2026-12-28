import { normalizeDoi } from './doiUtils.js';

export const YOUTUBE_CHANNEL_URL = 'https://www.youtube.com/@eppapers5min';

/**
 * 論文ごとの解説YouTube動画マップ。
 * キーは PMID（文字列）または小文字正規化 DOI（例: '10.1016/j.hrthm.2026.01.001'）。
 * 定期Runの papers.json 上書きとは独立して管理されるため、登録した動画リンクは消えません。
 *
 * 追加例:
 * '43205526': {
 *   url: 'https://www.youtube.com/watch?v=XXXXXXXXXXX',
 *   title: 'AI心電図の生物学的年齢ギャップでAFアブレーション後再発を予測'
 * },
 */
export const PAPER_YOUTUBE_VIDEOS = {
  '43183691': {
    url: 'https://youtu.be/aE8g_dcubYA',
    title: 'CARTO「CSIスコア」で12か月AF再発を予測 (Goda Sら, JCE)'
  },
  '10.1111/jce.70594': {
    url: 'https://youtu.be/aE8g_dcubYA',
    title: 'CARTO「CSIスコア」で12か月AF再発を予測 (Goda Sら, JCE)'
  },
  '43186713': {
    url: 'https://youtu.be/bo8Jkq6_fhg',
    title: 'Affera Sphere-9 先端メッシュ残存物の病理解析 (Gad MMら, Heart Rhythm)'
  },
  '10.1016/j.hrthm.2026.12.015': {
    url: 'https://youtu.be/bo8Jkq6_fhg',
    title: 'Affera Sphere-9 先端メッシュ残存物の病理解析 (Gad MMら, Heart Rhythm)'
  },
  '43196887': {
    url: 'https://youtu.be/yy6RFC_a2YU',
    title: 'Durable PVIでのRedo AFどう攻める？ (Crowley R / Kistler PMら, JACC EP)'
  },
  '10.1016/j.jacep.2026.09.029': {
    url: 'https://youtu.be/yy6RFC_a2YU',
    title: 'Durable PVIでのRedo AFどう攻める？ (Crowley R / Kistler PMら, JACC EP)'
  },
  '43192690': {
    url: 'https://youtu.be/a-NvhKbt-bI',
    title: 'de novo左房リエントリー性心房粗動のLimited対Extended戦略 (Tang Qら, Heart Rhythm)'
  },
  '10.1016/j.hrthm.2026.12.003': {
    url: 'https://youtu.be/a-NvhKbt-bI',
    title: 'de novo左房リエントリー性心房粗動のLimited対Extended戦略 (Tang Qら, Heart Rhythm)'
  }
};

export const REMOTE_YOUTUBE_VIDEO_URLS = [
  'https://raw.githubusercontent.com/hiromiyoshimu-a11y/-/main/public/youtube_videos.json',
  'https://hiromiyoshimu-a11y.github.io/-/youtube_videos.json'
];

let runtimeYoutubeVideos = { ...PAPER_YOUTUBE_VIDEOS };

/**
 * クラウド取得した youtube_videos.json（{ videos: {...} } または直下マップ形式）を
 * 同梱ベースマップへ安全にマージして返す（無効エントリは除外）。
 */
export function mergeYoutubeVideoMaps(baseMap = PAPER_YOUTUBE_VIDEOS, remoteData = null) {
  const merged = { ...(baseMap || {}) };
  if (!remoteData || typeof remoteData !== 'object') return merged;
  const rawMap = (remoteData.videos && typeof remoteData.videos === 'object' && !Array.isArray(remoteData.videos))
    ? remoteData.videos
    : remoteData;
  for (const [rawKey, entry] of Object.entries(rawMap)) {
    const key = String(rawKey || '').trim();
    if (!key || key === 'updatedAt' || !entry || typeof entry !== 'object') continue;
    const url = String(entry.url || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    const normKey = key.startsWith('10.') ? normalizeDoi(key).toLowerCase() : key;
    merged[normKey] = {
      url,
      title: String(entry.title || '').trim()
    };
  }
  return merged;
}

/**
 * 実行時の動画マップを更新する（アプリ再ビルド・Apple再申請なしで新規動画を追加反映するため）。
 */
export function setRuntimeYoutubeVideos(remoteData) {
  runtimeYoutubeVideos = mergeYoutubeVideoMaps(PAPER_YOUTUBE_VIDEOS, remoteData);
  return runtimeYoutubeVideos;
}

export function getActiveYoutubeVideos() {
  return runtimeYoutubeVideos;
}

function findDirectVideo(paper, videoMap) {
  if (!paper || !videoMap) return null;
  const pmid = String(paper.pmid || '').trim();
  if (pmid && videoMap[pmid]) return videoMap[pmid];
  if (Array.isArray(paper.aliasPmids)) {
    for (const alias of paper.aliasPmids) {
      const a = String(alias || '').trim();
      if (a && videoMap[a]) return videoMap[a];
    }
  }
  const doi = normalizeDoi(paper.doi).toLowerCase();
  if (doi && videoMap[doi]) return videoMap[doi];
  return null;
}

/**
 * YouTube URL（youtu.be / watch?v= / shorts / embed）から11文字の動画IDを抽出する。
 */
export function extractYoutubeVideoId(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  const m = s.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:[^#&]*&)?v=|shorts\/|embed\/))([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

/**
 * YouTube URLから公式サムネイル画像URL（16:9 mqdefault.jpg）を生成する。
 */
export function getYoutubeThumbnailUrl(url) {
  const id = extractYoutubeVideoId(url);
  return id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : '';
}

/**
 * 論文（または同一グループの関連論文）に紐づく解説動画情報を返す。
 * 見つからない場合は null。
 */
export function getPaperYoutubeVideo(paper, relatedPapers = [], videoMap = null) {
  const activeMap = videoMap || runtimeYoutubeVideos;
  const direct = findDirectVideo(paper, activeMap);
  if (direct && direct.url) return direct;
  if (Array.isArray(relatedPapers)) {
    for (const rel of relatedPapers) {
      const hit = findDirectVideo(rel, activeMap);
      if (hit && hit.url) return hit;
    }
  }
  return null;
}
