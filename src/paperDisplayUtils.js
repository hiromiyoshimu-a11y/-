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
    paper.allAuthors,
    isSubgroupSampleBadge(paper) ? '部分集団' : ''
  ].map(v => String(v || '').normalize('NFKC').toLowerCase());

  const SEARCH_SYNONYMS = {
    '体外膜型酸素化': ['ecmo', '体外膜型人工肺', '体外式膜型人工肺'],
    '体外式膜型人工肺': ['ecmo', '体外膜型人工肺', '体外膜型酸素化'],
    '体外膜型人工肺': ['ecmo', '体外式膜型人工肺', '体外膜型酸素化'],
    'ecmo': ['体外膜型人工肺', '体外式膜型人工肺', '体外膜型酸素化']
  };

  const matchesToken = (tok) => {
    if (!tok) return true;
    if (fields.some(f => f.includes(tok))) return true;
    const syns = SEARCH_SYNONYMS[tok];
    if (syns && syns.some(syn => fields.some(f => f.includes(syn)))) return true;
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

const MONTH_NAME_MAP = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
};

/**
 * 掲載日文字列（YYYY-Mon-DD / YYYY-MM-DD / YYYY-Mon）を UTC 00:00:00 のタイムスタンプへ変換する
 */
export function parsePubDateUtcMs(pubDate) {
  const s = String(pubDate || '').trim();
  if (!s) return NaN;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) {
    return Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  }
  const monDay = s.match(/^(\d{4})-([A-Za-z]{3})-(\d{1,2})/);
  if (monDay) {
    const m = MONTH_NAME_MAP[monDay[2].toLowerCase()];
    if (m !== undefined) return Date.UTC(Number(monDay[1]), m, Number(monDay[3]));
  }
  const monOnly = s.match(/^(\d{4})-([A-Za-z]{3})$/);
  if (monOnly) {
    const m = MONTH_NAME_MAP[monOnly[2].toLowerCase()];
    if (m !== undefined) return Date.UTC(Number(monOnly[1]), m, 1);
  }
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) return NaN;
  const d = new Date(parsed);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * 掲載日（pubDate）基準で直近 days 日以内（0 <= 経過日数 <= days）の新着論文かを判定する
 */
export function isNewPaperWithinDays(paper, referenceNowMs = Date.now(), days = 7) {
  const pubMs = parsePubDateUtcMs(paper?.pubDate);
  if (Number.isNaN(pubMs)) return false;
  const refDate = new Date(referenceNowMs);
  const refDayUtc = Date.UTC(refDate.getUTCFullYear(), refDate.getUTCMonth(), refDate.getUTCDate());
  const diffDays = (refDayUtc - pubMs) / (24 * 60 * 60 * 1000);
  return diffDays >= 0 && diffDays <= days;
}

/**
 * グループ化論文の新着判定：代表論文の掲載日で判定し、関連論文側に新着があるかも返す
 */
export function getGroupNewStatus(repPaper, relatedPapers = [], referenceNowMs = Date.now(), days = 7) {
  const isNew = isNewPaperWithinDays(repPaper, referenceNowMs, days);
  const relatedNewCount = Array.isArray(relatedPapers)
    ? relatedPapers.filter(r => isNewPaperWithinDays(r, referenceNowMs, days)).length
    : 0;
  return {
    isNew,
    hasRelatedNew: relatedNewCount > 0,
    relatedNewCount
  };
}

/**
 * 新着フィルタのグループ対応判定：
 * 自身の掲載日が直近 days 日以内、または同一グループの関連論文に新着がある場合に true を返す
 */
export function matchesNewFilterForPaper(paper, groupSiblings = [], referenceNowMs = Date.now(), days = 7) {
  if (isNewPaperWithinDays(paper, referenceNowMs, days)) return true;
  if (Array.isArray(groupSiblings) && groupSiblings.some(s => isNewPaperWithinDays(s, referenceNowMs, days))) {
    return true;
  }
  return false;
}

/**
 * 研究デザイン（エビデンスレベル）のカード・モーダル・フィルタ統一メタ情報を返す
 * 分類が不明な論文は推測せず「分類不明」を返す。
 */
export function getEvidenceLevelMeta(paper) {
  const rawLabel = String(paper?.studyTypeLabel || paper?.studyType || '').trim();
  const rank = Number(paper?.designRank);

  if (rank === 1 || /無作為化比較試験|\bRCT\b/i.test(rawLabel)) {
    return { label: 'RCT', detailLabel: '無作為化比較試験 (RCT)', badgeClass: 'rct', filterKey: 'rct' };
  }
  if (rank === 1.5 || /メタ分析|メタ解析/.test(rawLabel)) {
    return { label: 'メタ解析', detailLabel: 'メタ解析', badgeClass: 'meta', filterKey: 'meta' };
  }
  if (rank === 2 || /前向き研究/.test(rawLabel)) {
    return { label: '前向き研究', detailLabel: '前向き研究', badgeClass: 'prospective', filterKey: 'prospective' };
  }
  if (rank === 2.5 || /臨床試験/.test(rawLabel)) {
    return { label: '臨床試験', detailLabel: '臨床試験（単群等）', badgeClass: 'trial', filterKey: 'trial' };
  }
  if (rank === 3 || /観察研究/.test(rawLabel)) {
    return { label: '観察研究', detailLabel: '観察研究・その他', badgeClass: 'observational', filterKey: 'observational' };
  }
  if (rank === 3.5 || /基礎研究/.test(rawLabel) || paper?.isBasicStudy === true) {
    return { label: '基礎研究', detailLabel: '基礎研究', badgeClass: 'basic', filterKey: 'basic' };
  }
  if (/ガイドライン|コンセンサス/.test(rawLabel)) {
    return { label: 'ガイドライン', detailLabel: 'ガイドライン・コンセンサス', badgeClass: 'guideline', filterKey: 'review' };
  }
  if (rank === 4 || /レビュー|総説/.test(rawLabel)) {
    return { label: '総説', detailLabel: 'レビュー・総説', badgeClass: 'review', filterKey: 'review' };
  }
  if (rank === 5 || /試験プロトコル|プロトコル/.test(rawLabel)) {
    return { label: '試験プロトコル', detailLabel: '試験プロトコル', badgeClass: 'protocol', filterKey: 'protocol' };
  }
  if (rank === 99 || /症例報告/.test(rawLabel)) {
    return { label: '症例報告', detailLabel: '症例報告', badgeClass: 'case', filterKey: 'case' };
  }
  return { label: '分類不明', detailLabel: '分類不明', badgeClass: 'unknown', filterKey: 'unknown' };
}

/**
 * フィルタ（rct / meta / prospective / case）とエビデンスレベル分類の一致判定
 */
export function matchesDesignFilter(paper, filterTab) {
  const meta = getEvidenceLevelMeta(paper);
  if (filterTab === 'rct') return meta.filterKey === 'rct';
  if (filterTab === 'meta') return meta.filterKey === 'meta';
  if (filterTab === 'prospective') return meta.filterKey === 'prospective';
  if (filterTab === 'case') return meta.filterKey === 'case';
  return true;
}

/**
 * フィルタバー（#domainFilterBar）の折り返し状態と左右スクロールフェードの有無を算出する
 * - 幅 768px 以上: 折り返し表示（フェードなし・全チップ可視）
 * - 幅 767px 以下: 横スクロール維持、末尾到達で右端フェードを解除
 */
export function computeFilterBarScrollState({
  scrollLeft = 0,
  clientWidth = 0,
  scrollWidth = 0,
  viewportWidth = 1280,
  wrapBreakpoint = 768
} = {}) {
  if (Number(viewportWidth) >= wrapBreakpoint) {
    return { isWrapped: true, hasScrollLeft: false, hasScrollRight: false };
  }
  const maxScroll = Math.max(0, Number(scrollWidth) - Number(clientWidth));
  const sl = Math.max(0, Number(scrollLeft));
  return {
    isWrapped: false,
    hasScrollLeft: sl > 2,
    hasScrollRight: maxScroll > 2 && sl < maxScroll - 2
  };
}

/**
 * 表示側の丁寧語→常体正規化（保存データは改変しない）
 * 「特徴とします。」→「特徴としる。」のようなサ変誤変換を防ぎ、正しく「特徴とする。」へ変換する。
 */
export function normalizeDisplayJotai(text) {
  if (!text) return '';
  let s = String(text);

  s = s.replace(/([一-龠ァ-ヴー]{2,})しました/g, '$1した');
  s = s.replace(/されました/g, 'された');
  s = s.replace(/できました/g, 'できた');
  s = s.replace(/なりました/g, 'なった');
  s = s.replace(/ありました/g, 'あった');
  s = s.replace(/いました/g, 'いた');
  s = s.replace(/見られました/g, '認めた');
  s = s.replace(/認められました/g, '認めた');
  s = s.replace(/得られました/g, '得られた');
  s = s.replace(/含まれました/g, '含まれた');
  s = s.replace(/示しました/g, '示した');
  s = s.replace(/行いました/g, '行った');
  s = s.replace(/用いました/g, '用いた');
  s = s.replace(/伴いました/g, '伴った');
  s = s.replace(/生じました/g, '生じた');
  s = s.replace(/要しました/g, '要した');
  s = s.replace(/達しました/g, '達した');
  s = s.replace(/減らしました/g, '減らした');
  s = s.replace(/増やしました/g, '増やした');
  s = s.replace(/もたらしました/g, 'もたらした');
  s = s.replace(/引き起こしました/g, '引き起こした');
  s = s.replace(/起こしました/g, '起こした');
  s = s.replace(/一致しました/g, '一致した');
  s = s.replace(/除外しました/g, '除外した');
  s = s.replace(/割り当てました/g, '割り当てた');
  s = s.replace(/としました(?=[。、\n\r\t 　\(\)（）]|$)/g, 'とした');
  s = s.replace(/にしました(?=[。、\n\r\t 　\(\)（）]|$)/g, 'にした');
  s = s.replace(/しました(?=[。、\n\r\t 　\(\)（）]|$)/g, 'した');

  s = s.replace(/しています/g, 'している');
  s = s.replace(/されています/g, 'されている');
  s = s.replace(/ていました/g, 'ていた');
  s = s.replace(/ています/g, 'ている');
  s = s.replace(/ていません/g, 'ていない');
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
  s = s.replace(/適します/g, '適する');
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
  s = s.replace(/起こします/g, '起こす');
  s = s.replace(/残します/g, '残す');
  s = s.replace(/表します/g, '表す');
  s = s.replace(/出します/g, '出す');
  s = s.replace(/指します/g, '指す');
  s = s.replace(/一致します/g, '一致する');
  s = s.replace(/試みます/g, '試みる');
  s = s.replace(/除外します/g, '除外する');
  s = s.replace(/割り当てます/g, '割り当てる');
  // サ変複合（「特徴とします。」→「特徴とする。」等）を一般の「ます→る」より先に処理
  s = s.replace(/とします(?=[。、\n\r\t 　\(\)（）]|$)/g, 'とする');
  s = s.replace(/にします(?=[。、\n\r\t 　\(\)（）]|$)/g, 'にする');
  s = s.replace(/をします(?=[。、\n\r\t 　\(\)（）]|$)/g, 'をする');
  s = s.replace(/します(?=[。、\n\r\t 　\(\)（）]|$)/g, 'する');

  s = s.replace(/([えけげせぜてでねへべめれ])ます(?=[。、\n\r\t 　\(\)（）]|$)/g, '$1る');
  s = s.replace(/じます(?=[。、\n\r\t 　\(\)（）]|$)/g, 'じる');
  s = s.replace(/([えけげせぜてでねへべめれ])ません(?=[。、\n\r\t 　\(\)（）]|$)/g, '$1ない');
  s = s.replace(/ではありません/g, 'ではない');
  s = s.replace(/ありません/g, 'ない');
  s = s.replace(/でした/g, 'であった');
  s = s.replace(/でしょう(?=[。、\n\r\t 　\(\)（）]|$)/g, 'だろう');
  s = s.replace(/ません/g, 'ない');
  s = s.replace(/です(?=[。、\n\r\t 　\(\)（）]|$)/g, 'である');
  s = s.replace(/ます(?=[。、\n\r\t 　\(\)（）]|$)/g, 'る');

  s = s.replace(/と結論づけられました/g, 'と結論された');
  s = s.replace(/と結論付けられました/g, 'と結論された');
  s = s.replace(/と結論づけられた/g, 'と結論された');
  s = s.replace(/と結論付けられた/g, 'と結論された');
  s = s.replace(/と結論づけられる/g, 'と結論される');
  s = s.replace(/と結論付けられる/g, 'と結論される');
  s = s.replace(/結論づけられました/g, '結論された');
  s = s.replace(/結論付けられました/g, '結論された');
  s = s.replace(/結論づけられた/g, '結論された');
  s = s.replace(/結論付けられた/g, '結論された');
  s = s.replace(/結論づけられる/g, '結論される');
  s = s.replace(/結論付けられる/g, '結論される');

  s = s.replace(/であったであった/g, 'であった');
  s = s.replace(/であるである/g, 'である');
  s = s.replace(/されたされた/g, 'された');
  return s;
}
