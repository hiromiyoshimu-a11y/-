/**
 * DOI 正規化・URL生成・Vancouver 引用生成・関連論文グループ化用の共通ヘルパー
 */

/**
 * 生の DOI 文字列から DOI 本体 (10.xxxx/...) のみを切り出し、
 * 末尾の " doi"・空白・ピリオド・カンマ等を除去する
 */
export function normalizeDoi(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  s = s.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  s = s.replace(/^doi:\s*/i, '');
  // 末尾の " doi" や不要文字を落としてから 10.xxxx/... を抽出
  s = s.replace(/\s+doi\.?$/i, '').trim();
  const match = s.match(/10\.\d{4,9}\/[^\s"'<>]+/i);
  if (!match) return '';
  let doi = match[0].replace(/[.,;:\s]+$/g, '');
  // 末尾の閉じ括弧が対応する開き括弧を持たない場合のみ除去
  while (doi.endsWith(')') && (doi.match(/\(/g) || []).length < (doi.match(/\)/g) || []).length) {
    doi = doi.slice(0, -1);
  }
  return doi;
}

/**
 * 正規化済み DOI から安全な https://doi.org/... リンクを生成する
 */
export function buildDoiUrl(raw) {
  const doi = normalizeDoi(raw);
  return doi ? `https://doi.org/${doi}` : '';
}

/**
 * Vancouver 形式の出典文字列を整形する（二重ピリオドや末尾の余分な "doi." を防止）
 */
export function buildVancouverCitation({
  authors = '',
  title = '',
  journalAbbr = '',
  pubYear = '',
  pubMonth = '',
  pubDay = '',
  pubDate = '',
  volume = '',
  issue = '',
  pagination = '',
  volumeIssuePage = '',
  doi = ''
}) {
  const cleanAuthors = String(authors || '').trim().replace(/\.+$/, '');
  const cleanTitle = String(title || '').trim().replace(/\.+$/, '');
  const cleanJournal = String(journalAbbr || '').trim().replace(/\.+$/, '');

  const datePart = [pubYear, pubMonth, pubDay].filter(Boolean).join(' ') ||
    String(pubDate || '').replace(/-/g, ' ').trim();

  const rawVip = volumeIssuePage && volumeIssuePage !== 'Ahead of Print'
    ? String(volumeIssuePage).trim()
    : `${volume || ''}${issue ? `(${issue})` : ''}${pagination ? `:${pagination}` : ''}`;
  const cleanVip = rawVip.replace(/^[;:]+|[.;:]+$/g, '');

  const parts = [];
  if (cleanAuthors) parts.push(`${cleanAuthors}.`);
  if (cleanTitle) parts.push(`${cleanTitle}.`);
  if (cleanJournal) parts.push(`${cleanJournal}.`);
  if (datePart && cleanVip) {
    parts.push(`${datePart};${cleanVip}.`);
  } else if (datePart) {
    parts.push(`${datePart}.`);
  } else if (cleanVip) {
    parts.push(`${cleanVip}.`);
  }

  const cleanDoi = normalizeDoi(doi);
  if (cleanDoi) {
    parts.push(`doi: ${cleanDoi}.`);
  }

  return parts.join(' ').replace(/\.{2,}/g, '.').trim();
}

const NON_TRIAL_WORDS = new Set([
  'THE', 'THIS', 'MULTICENTER', 'CLINICAL', 'RANDOMIZED', 'RANDOMISED',
  'OPEN-LABEL', 'SINGLE-CENTER', 'PROSPECTIVE', 'NATIONAL', 'GLOBAL',
  'INITIAL', 'FINAL', 'FIRST', 'NOVEL', 'DUAL', 'EUROPEAN', 'AMERICAN',
  'CONTROLLED', 'PARALLEL', 'GROUP', 'PHASE', 'STUDY', 'TRIAL'
]);

/**
 * 論文から試験登録番号・試験名・同テーマメタ分析キーを抽出する
 */
export function extractTrialAndGroupMetadata(paper) {
  const title = String(paper?.title || '');
  const abs = String(paper?.abstract || '');
  const combined = `${title}\n${abs}`;

  // 1. 試験登録番号 (NCT, ISRCTN, UMIN, jRCT, ChiCTR)
  const regMatches = combined.match(/\b(?:NCT\d{8}|ISRCTN\d{6,10}|UMIN\d{9}|jRCT[a-zA-Z0-9]{9,12}|ChiCTR\d{6,10})\b/gi) || [];
  const trialIds = Array.from(new Set(regMatches.map(s => s.toUpperCase())));

  // 2. 試験名 (大文字アクロニム + Trial 等。PubMedのsentence-case更新でも安定一致するようtrial語句は大文字小文字両対応)
  let trialName = '';
  const trialPatterns = [
    /(?:(?:[Aa]\s+)?[Ss]econdary\s+[Aa]nalysis\s+of\s+the|[Pp]ost-?[Hh]oc\s+[Aa]nalysis\s+of\s+the|[Ee]xtended\s+[Ff]ollow-[Uu]p\s+of\s+the|[Ff]ollow-[Uu]p\s+of\s+the|[Oo]utcomes\s+of\s+the|[Ss]ubstudy\s+of\s+the|[Rr]esults\s+(?:[Ff]rom|of)\s+the)\s+([A-Z][A-Z0-9-]{2,}(?:\s+[A-Z0-9-]{2,})?)\s+(?:[Rr]andomi[sz]ed\s+(?:[Cc]ontrolled\s+|[Cc]linical\s+)?)?[Tt]rial\b/,
    /\b(?:[Tt]he\s+)?([A-Z][A-Z0-9-]{2,}(?:\s+[A-Z0-9-]{2,})?)\s+(?:[Rr]andomi[sz]ed\s+(?:[Cc]ontrolled\s+|[Cc]linical\s+)?)?[Tt]rial\b/,
    /\b([A-Z][A-Z0-9-]{3,})\s+[Tt]rial\b/
  ];
  for (const re of trialPatterns) {
    const m = combined.match(re);
    if (m && m[1]) {
      const cand = m[1].trim();
      const firstWord = cand.split(/\s+/)[0];
      if (!NON_TRIAL_WORDS.has(firstWord) && !NON_TRIAL_WORDS.has(cand) && /[A-Z]{2,}/.test(cand)) {
        trialName = cand.toUpperCase();
        break;
      }
    }
  }

  // 3. 同一テーマのメタ分析グループキー
  let metaTopicKey = '';
  const lowerTitle = title.toLowerCase();
  const lowerCombined = `${lowerTitle} ${abs.toLowerCase()}`;
  if (paper?.studyTypeLabel === 'メタ分析' || /\b(?:meta-?analysis|systematic review)\b/i.test(lowerTitle)) {
    if (/left atrial appendage (?:closure|occlusion)|laac|laao/.test(lowerTitle) && /anticoagul|oac|doac|noac|medical therapy/.test(lowerTitle)) {
      metaTopicKey = 'meta:laac-vs-oac';
    } else if (/pulsed[- ]field|pfa/.test(lowerTitle) && /(?:thermal|radiofrequency|cryo|pvi|pulmonary vein)/.test(lowerTitle)) {
      metaTopicKey = 'meta:pfa-vs-thermal';
    } else if (
      (/(?:discontinu(?:ation|ing)|cessation|stopp|reassessing the need for long-term)/.test(lowerTitle) || /discontinu(?:ation|ing)\s+(?:of\s+)?(?:oral\s+)?anticoagul|oac\s+discontinu/.test(lowerCombined)) &&
      /anticoagul|oac/.test(lowerTitle) &&
      /ablation/.test(lowerTitle)
    ) {
      metaTopicKey = 'meta:oac-discontinuation-after-ablation';
    } else if (/posterior wall isolation|pwi/.test(lowerTitle) && /pulmonary vein isolation|pvi/.test(lowerTitle)) {
      metaTopicKey = 'meta:pwi-plus-pvi';
    } else if (/left bundle branch|conduction system pacing/.test(lowerTitle) && /biventricular|crt/.test(lowerTitle)) {
      metaTopicKey = 'meta:csp-vs-bvp';
    }
  }

  const normalizedTitleKey = lowerTitle
    .replace(/\b(?:research\s+summary|visual\s+abstract|summary\s+of)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

  const baseTitleKey = lowerTitle
    .replace(/:\s*(?:research\s+summary|visual\s+abstract|summary\s+of|the\s+[a-z0-9-]+\s+(?:randomized\s+)?(?:clinical\s+)?trial)\b.*$/i, '')
    .replace(/\b(?:research\s+summary|visual\s+abstract)\b/gi, '')
    .replace(/[^a-z0-9]/g, '');

  // 代表グループキーの決定優先順: 試験名 > 試験登録番号 > メタ分析テーマ > 正規化タイトル
  let groupKey = '';
  if (trialName) {
    groupKey = `trial:${trialName}`;
  } else if (trialIds.length > 0) {
    groupKey = `nct:${trialIds[0]}`;
  } else if (metaTopicKey) {
    groupKey = metaTopicKey;
  } else if (normalizedTitleKey) {
    groupKey = `title:${normalizedTitleKey}`;
  } else {
    groupKey = `pmid:${paper?.pmid || ''}`;
  }

  return { trialIds, trialName, metaTopicKey, groupKey, baseTitleKey };
}

/**
 * 論文配列を同一試験・同一テーマ・同一ベースタイトル（Research Summary等）で集約する
 */
export function groupPapersByTopic(papers = []) {
  const groupedItems = [];
  const groupMap = new Map();
  const baseTitleMap = new Map();
  const isSummaryArticle = (p) => /:\s*(?:research\s+summary|visual\s+abstract)\b/i.test(String(p?.title || ''));

  for (const paper of papers) {
    const meta = extractTrialAndGroupMetadata(paper);
    const gk = paper.groupKey || meta.groupKey || `pmid:${paper.pmid}`;
    const btk = meta.baseTitleKey;

    let entry = groupMap.get(gk);
    if (!entry && btk && btk.length >= 24) {
      entry = baseTitleMap.get(btk);
    }

    if (!entry) {
      entry = { rep: paper, related: [] };
      groupMap.set(gk, entry);
      if (btk && btk.length >= 24) {
        baseTitleMap.set(btk, entry);
      }
      groupedItems.push(entry);
    } else {
      // Research Summary が先に代表になっていた場合、または代表に要約がなく追加論文（非Summary）に要約がある場合は代表に繰り上げる
      const repHasSum = Boolean((entry.rep?.summaryJa || '').trim());
      const paperHasSum = Boolean((paper?.summaryJa || '').trim());
      if ((isSummaryArticle(entry.rep) && !isSummaryArticle(paper)) || (!isSummaryArticle(paper) && paperHasSum && !repHasSum)) {
        entry.related.push(entry.rep);
        entry.rep = paper;
      } else {
        entry.related.push(paper);
      }
    }
  }

  return groupedItems;
}
