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
  '43192690': {
    url: 'https://youtu.be/a-NvhKbt-bI',
    title: 'de novo左房リエントリー性心房粗動のLimited対Extended戦略 (Tang Qら, Heart Rhythm)'
  },
  '10.1016/j.hrthm.2026.12.003': {
    url: 'https://youtu.be/a-NvhKbt-bI',
    title: 'de novo左房リエントリー性心房粗動のLimited対Extended戦略 (Tang Qら, Heart Rhythm)'
  }
};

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
 * 論文（または同一グループの関連論文）に紐づく解説動画情報を返す。
 * 見つからない場合は null。
 */
export function getPaperYoutubeVideo(paper, relatedPapers = [], videoMap = PAPER_YOUTUBE_VIDEOS) {
  const direct = findDirectVideo(paper, videoMap);
  if (direct && direct.url) return direct;
  if (Array.isArray(relatedPapers)) {
    for (const rel of relatedPapers) {
      const hit = findDirectVideo(rel, videoMap);
      if (hit && hit.url) return hit;
    }
  }
  return null;
}
