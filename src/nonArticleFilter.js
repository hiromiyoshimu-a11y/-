/**
 * 論文以外の項目（表紙画像・発行情報・全号PDF・学会抄録補足号の入れ物・序文・社説型コメント等）を判定する共有モジュール
 * crossrefFetcher.js / pubmedFetcher.js / webApp.js / テストから共通利用する。
 */

export const NON_ARTICLE_TITLE_PATTERNS = [
  /\bcover\s+image\b/i,
  /\bfront\s+cover\b/i,
  /\bback\s+cover\b/i,
  /\bissue\s+information\b/i,
  /\bfull\s+issue(?:\s+pdf)?\b/i,
  /\bfront\s+matter\b/i,
  /\bback\s+matter\b/i,
  /^table\s+of\s+contents$/i,
  /^contents$/i,
  /\bin\s+this\s+issue\b/i,
  /^announcements?$/i,
  /\bforeword\b/i,
  /\babstract\s+supplement\b/i,
  /\bsupplement\s+issue\b/i,
  /\bproceedings\b/i,
  /\bmeeting\s+abstracts?\b/i,
  /^editorial\s+board$/i,
  /^editorial\b/i,
  /^masthead$/i,
  /^index$/i,
  /^reply\b/i,
  /^author'?s?\s+reply/i,
  /^response\s+(?:by|to)\b/i,
  /^letter\s+(?:by|to|regarding)\b/i,
  /^comment(?:ary)?\s+on\b/i,
  /^corrigendum\b/i,
  /^erratum\b/i,
  /^correction\b/i,
  /^retraction\b/i,
  /^retracted\b/i,
  /\bsymposium\b/i,
  /^volume\s+\d+[\s,]+issue\s+\d+\.?$/i,
  /^catheter\s+or\s+calendar\?/i,
  /^beyond\s+the\s+scar$/i,
  /^reading\s+the\s+blank\s+signature$/i,
  /^goodness,\s*gracious,\s*great\s+balls\s+of\s+fire$/i
];

export const EXCLUDED_PUBMED_PUBTYPES = [
  'letter',
  'comment',
  'editorial',
  'erratum',
  'published erratum',
  'reply',
  'news',
  'correspondence',
  'congress',
  'retraction of publication',
  'retracted publication',
  'biography',
  'interview',
  'personal narrative',
  'overall'
];

export function hasPaperAbstract(paper) {
  const abs = String(paper?.abstract || '').trim();
  if (!abs) return false;
  if (
    abs.includes('抄録なし') ||
    abs.includes('抄録準備中') ||
    abs.includes('Abstract not available')
  ) {
    return false;
  }
  // 登録番号のみ等の実質空抄録（例: MAP-PFA の "gov registration: NCT07014423."）は抄録待ち扱い
  if (abs.length < 80 || /^(?:clinicaltrials\.gov|gov\s+registration|trial\s+registration|registration\s*:)/i.test(abs)) {
    return false;
  }
  return true;
}

export function isWholeIssuePageRange(volumeIssuePage = '') {
  const raw = String(volumeIssuePage || '').trim();
  if (!raw) return false;
  const pagePart = raw.includes(':') ? raw.split(':').slice(1).join(':').trim() : raw;
  if (!pagePart) return false;

  // ローマ数字の範囲（例: I-CCXCI, i-xc）
  if (/^[ivxlcdm]+\s*[-–]\s*[ivxlcdm]+$/i.test(pagePart)) {
    return true;
  }

  // 極端に広いページ範囲（例: 1-250 のような号全体）
  const numRange = pagePart.match(/^(\d+)\s*[-–]\s*(\d+)$/);
  if (numRange) {
    const start = parseInt(numRange[1], 10);
    const end = parseInt(numRange[2], 10);
    if (!isNaN(start) && !isNaN(end) && end - start >= 150) {
      return true;
    }
  }
  return false;
}

/**
 * 論文以外のレコード（表紙・発行情報・補足号入れ物・社説型CommentIn等）かを判定し、
 * 除外理由を返す（通常論文なら null）。
 * @param {object} paper
 * @returns {string|null}
 */
export function getNonArticleReason(paper) {
  if (!paper) return 'empty-record';
  const title = String(paper.title || '').trim();
  if (!title) return 'empty-title';

  if (NON_ARTICLE_TITLE_PATTERNS.some((re) => re.test(title))) {
    return 'title-pattern';
  }

  const hasAuthors = Boolean(String(paper.authors || '').trim());
  const hasAbs = hasPaperAbstract(paper);

  if (!hasAuthors && !hasAbs) {
    return 'no-author-and-no-abstract';
  }

  if (isWholeIssuePageRange(paper.volumeIssuePage || paper.page || '')) {
    return 'whole-issue-page-range';
  }

  // CommentOn は常に他論文へのコメント、CommentIn は抄録なしの場合（社説型）を除外
  if (paper.hasCommentOn) {
    return 'comment-on';
  }
  if (paper.hasCommentIn && !hasAbs) {
    return 'comment-in-no-abstract';
  }

  // 補足号の ii ページ（例: 28(Supplement_2):ii1-ii2）で抄録なし・デザイン未判定
  const vip = String(paper.volumeIssuePage || '');
  const pagePart = vip.includes(':') ? vip.split(':').slice(1).join(':').trim() : '';
  if ((/^ii\d+/i.test(pagePart) || /supplement/i.test(vip)) && !hasAbs && (paper.designRank === 3 || !paper.designRank)) {
    return 'supplement-no-abstract';
  }

  // PublicationType が保存されている場合のチェック
  if (Array.isArray(paper.publicationTypes) && paper.publicationTypes.length > 0) {
    const pts = paper.publicationTypes.map((pt) => String(pt || '').toLowerCase());
    if (pts.some((pt) => EXCLUDED_PUBMED_PUBTYPES.some((ex) => pt.includes(ex)))) {
      return 'excluded-pubtype';
    }
  }

  return null;
}

export function isNonArticleRecord(paper) {
  return getNonArticleReason(paper) !== null;
}
