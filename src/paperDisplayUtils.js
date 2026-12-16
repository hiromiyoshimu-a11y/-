import { normalizeDoi } from './doiUtils.js';
import { hasPaperAbstract } from './nonArticleFilter.js';

// 重複統合された旧PMIDから現行代表PMIDへのエイリアス対応表
const DUPLICATE_PMID_ALIASES = {
  '42696969': '41979041' // ULYSSES trial duplicate PMID
};

/**
 * URLパラメータ (?paper=PMID または ?paper=doi_...) から該当論文を検索する
 * Crossref先行公開時に付与された旧 doi_... リンクや重複統合された旧PMIDでも復元する。
 */
export function findPaperByUrlParam(papers = [], param = '') {
  const raw = String(param || '').trim();
  if (!raw || !Array.isArray(papers)) return null;
  const resolvedRaw = DUPLICATE_PMID_ALIASES[raw] || raw;

  const cleanParamDoi = normalizeDoi(resolvedRaw).toLowerCase();
  const doiSuffix = resolvedRaw.toLowerCase().startsWith('doi_') ? resolvedRaw.slice(4).toLowerCase() : '';

  return papers.find((p) => {
    if (String(p?.pmid || '') === raw || String(p?.pmid || '') === resolvedRaw) return true;
    if (Array.isArray(p?.aliasPmids) && p.aliasPmids.map(String).includes(raw)) return true;
    const pDoi = normalizeDoi(p?.doi).toLowerCase();
    if (!pDoi) return false;
    if (cleanParamDoi && pDoi === cleanParamDoi) return true;
    if (doiSuffix) {
      const sanitizedDoi = pDoi.replace(/[^a-z0-9._-]/g, '_');
      if (sanitizedDoi === doiSuffix || pDoi === doiSuffix.replace(/_/g, '/')) {
        return true;
      }
    }
    return false;
  }) || null;
}

/**
 * サイト内検索のヒット判定（タイトル・要約・抄録・著者に加え PMID・DOI を対象に含める）
 * - 全角/半角正規化（NFKC）と空白区切り AND 検索に対応
 * - 「伝導解剖」のような4〜8字の漢字複合語は2字単位の近接一致（例: 「伝導系の解剖」）にも対応
 */
export function matchesPaperSearch(paper, query) {
  const q = String(query || '').normalize('NFKC').toLowerCase().trim();
  if (!q) return true;
  if (!paper) return false;
  const fields = [
    paper.pmid,
    paper.doi,
    paper.titleJa,
    paper.title,
    paper.summaryJa,
    paper.abstractJa,
    paper.abstract,
    paper.authors,
    isSubgroupSampleBadge(paper) ? '部分集団' : ''
  ].map(v => String(v || '').normalize('NFKC').toLowerCase());

  const matchesToken = (tok) => {
    if (!tok) return true;
    if (fields.some(f => f.includes(tok))) return true;
    // 4〜8文字の純漢字クエリ（例: 「伝導解剖」）は2文字ペアの近接一致（間12文字以内）を許容
    if (/^[\u4e00-\u9faf]{4,8}$/.test(tok)) {
      const chunks = [];
      for (let i = 0; i < tok.length; i += 2) {
        const part = tok.slice(i, i + 2);
        if (part.length === 2) chunks.push(part);
        else if (chunks.length > 0) chunks[chunks.length - 1] += part;
      }
      if (chunks.length >= 2) {
        const proxRe = new RegExp(chunks.join('.{0,12}'));
        if (fields.some(f => proxRe.test(f))) return true;
      }
    }
    return false;
  };

  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every(matchesToken);
}

/**
 * 症例数バッジが総コホートではなく解析対象の部分集団であるかを判定する（カード・モーダル共通）
 */
export function isSubgroupSampleBadge(paper) {
  const b = String(paper?.sampleSizeBasis || '');
  if (!b.startsWith('analyzed:') || !paper?.sampleSize || !paper?.abstract) return false;
  if (/subset/i.test(b)) return true;
  return [...String(paper.abstract).matchAll(/\b(\d{1,3}(?:,\d{3})+|\d{3,})\s+(?:consecutive\s+)?(?:patients|participants|subjects|individuals)\b/gi)]
    .map(m => parseInt(m[1].replace(/,/g, ''), 10))
    .some(n => n > paper.sampleSize * 1.5);
}

/**
 * Crossref先行公開で抄録がまだ取得できていない論文かどうかを判定する
 * 既存の hasPaperAbstract と Crossref先行公開マーカー（doi_ プレフィックスまたは抄録文言）に統一
 */
export function isCrossrefNoAbstract(paper) {
  if (!paper) return false;
  if (hasPaperAbstract(paper)) return false;
  return String(paper.pmid || '').startsWith('doi_') || /Crossref先行公開/.test(String(paper.abstract || ''));
}

/**
 * 抄録表示ステータスラベルを返す（hasPaperAbstract 共有判定を使用）
 */
export function getSummaryDisplayLabel(paper) {
  if (!hasPaperAbstract(paper)) return '抄録待ち';
  return (paper?.summaryJa || '').trim() ? '要約済' : '要約未生成';
}

/**
 * カード・検索・RCTフィルタ・詳細モーダルの全表示経路で共通利用する要約解決ヘルパー
 * 自身のsummaryJaがある場合はそれを返し、自身は未生成でも同一集約グループに要約済み論文がある場合は
 * グループ代表要約として参照情報を返す。
 */
export function getEffectiveSummary(paper, groupSiblings = []) {
  if (!hasPaperAbstract(paper)) {
    return { status: 'no-abstract', text: '', sourcePaper: null };
  }
  const own = String(paper?.summaryJa || '').trim();
  if (own) {
    return { status: 'ok', text: own, sourcePaper: paper };
  }
  if (Array.isArray(groupSiblings) && groupSiblings.length > 0) {
    const summarized = groupSiblings.find(
      (s) => s && String(s.pmid) !== String(paper?.pmid) && String(s.summaryJa || '').trim()
    );
    if (summarized) {
      return { status: 'group-fallback', text: String(summarized.summaryJa).trim(), sourcePaper: summarized };
    }
  }
  return { status: 'pending', text: '', sourcePaper: null };
}

/**
 * JAMA系・一般系・英語見出しを含む抄録見出しを【見出し】形式へ正規化する
 */
export function normalizeAbstractHeadings(text) {
  if (!text) return '';
  let str = String(text);

  // 1. 複合見出し
  str = str.replace(/(?:Background and aims|Background and objectives|Background & aims|BACKGROUND AND AIMS|BACKGROUND AND OBJECTIVES|背景と目的|背景および目的|背景・目的|背景\/目的|【概要】および目的|【背景】および目的|【背景】そして目的|背景と\s*目的)[:：]?/gi, '【背景と目的】');
  str = str.replace(/背景と\s*【目的】/g, '【背景と目的】');
  str = str.replace(/【背景と目的】\s*そして目的[:：]?/g, '【背景と目的】');
  str = str.replace(/(?:Methods and results|Methods & results|METHODS AND RESULTS|METHODS & RESULTS|方法と結果|方法および結果|方法と結論|方法・結果)[:：]?/gi, '【方法と結果】');
  str = str.replace(/【方法】\s*そして\s*\n*【結果】/g, '【方法と結果】');
  str = str.replace(/【方法】\s*そして/g, '【方法と結果】');

  // 2. JAMA系見出し（行頭・改行・空白だけでなく「。」の直後にも対応）
  str = str.replace(/(?:^|\n|\s|。)(?:IMPORTANCE|重要)[:：]/gi, '\n【重要】');
  str = str.replace(/(?:^|\n|\s|。)(?:DESIGN,?\s*SETTING,?\s*(?:AND\s+)?PARTICIPANTS|設計[・、]\s*設定[・、]\s*(?:および\s*)?参加者|デザイン[・、]\s*設定[・、]\s*対象)[:：]/gi, '\n【設計・設定・参加者】');
  str = str.replace(/(?:^|\n|\s|。)(?:INTERVENTIONS?|介入)[:：]/gi, '\n【介入】');
  str = str.replace(/(?:^|\n|\s|。)(?:MAIN OUTCOMES?\s*(?:AND\s+MEASURES)?|主な結果と測定値?|主要評価項目)[:：]/gi, '\n【主な結果と測定値】');
  str = str.replace(/(?:^|\n|\s|。)(?:CONCLUSIONS?\s+AND\s+RELEVANCE|結論と関連性)[:：]/gi, '\n【結論と関連性】');
  str = str.replace(/(?:^|\n|\s|。)(?:TRIAL REGISTRATION|CLINICAL TRIAL REGISTRATION|治験登録|試験登録|臨床試験登録)[:：]/gi, '\n【試験登録】');
  str = str.replace(/(?:^|\n|\s|。)(背景|目的|方法|結果|結論)(?=(?:この|本|われわれ|我々|対象|合計|すべて|全て|患者|単一|多施設|20\d\d|19\d\d))/g, '\n【$1】');

  // 3. 一般系・英語見出し（コロン付き + 行頭/句点後単独英語見出し）
  str = str.replace(/(?:Backgraand|Background|BACKGROUND|INTRODUCTION|【概要】|はじめに)[:：]?/gi, '【背景】');
  str = str.replace(/(?<!【)(?:背景)[:：]/g, '【背景】');
  str = str.replace(/【概要】/g, '【背景】');
  str = str.replace(/(?<!【背景と)(?:Aims|Aim|Objectives|Objective|AIMS|OBJECTIVES|目的)[:：]/gi, '【目的】');
  str = str.replace(/(?<!【)(?:Methods|Method|METHODS|対象・方法|対象と方法|方法)[:：]/gi, '【方法】');
  str = str.replace(/(?<!【)(?:Results|Result|RESULTS|成績|結果)[:：]/gi, '【結果】');
  str = str.replace(/(?<!【)(?:Conclusions|Conclusion|CONCLUSIONS|考察|結論)[:：]/gi, '【結論】');

  // 行頭・句点後の単独英語見出し（コロンなし）にも対応
  str = str.replace(/(?:^|\n|。)\s*(BACKGROUND|OBJECTIVES?|AIMS?|METHODS|RESULTS|CONCLUSIONS?)\s*(?=\n|\s+[A-Z])/g, (_, h) => {
    const u = h.toUpperCase();
    if (u === 'BACKGROUND') return '\n【背景】';
    if (u.startsWith('OBJECTIVE') || u.startsWith('AIM')) return '\n【目的】';
    if (u === 'METHODS') return '\n【方法】';
    if (u === 'RESULTS') return '\n【結果】';
    return '\n【結論】';
  });

  // 二重括弧の解消 & 見出し直後の余分なコロン削除
  str = str.replace(/【+([^】]+)】+[:：]?/g, '【$1】');
  str = str.replace(/\n{2,}/g, '\n').trim();
  return str;
}
