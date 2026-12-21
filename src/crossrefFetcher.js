import axios from 'axios';
import { normalizeDoi, buildDoiUrl, buildVancouverCitation, extractTrialAndGroupMetadata } from './doiUtils.js';
import { getNonArticleReason, NON_ARTICLE_TITLE_PATTERNS, isEditorialForFutureExclusion } from './nonArticleFilter.js';

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const CROSSREF_EP_JOURNALS = [
  { name: 'Heart Rhythm', issn: '1547-5271', journal: 'Heart rhythm', journalAbbr: 'Heart Rhythm' },
  { name: 'Heart Rhythm O2', issn: '2666-5018', journal: 'Heart rhythm O2', journalAbbr: 'Heart Rhythm O2' },
  { name: 'JACC EP', issn: '2405-500X', journal: 'JACC. Clinical electrophysiology', journalAbbr: 'JACC Clin Electrophysiol' },
  { name: 'EP Europace', issn: '1532-2092', journal: 'Europace', journalAbbr: 'Europace' },
  { name: 'Circ EP', issn: '1941-3084', journal: 'Circulation. Arrhythmia and electrophysiology', journalAbbr: 'Circ Arrhythm Electrophysiol' },
  { name: 'JCE', issn: '1540-8167', journal: 'Journal of cardiovascular electrophysiology', journalAbbr: 'J Cardiovasc Electrophysiol' },
  { name: 'JICE', issn: '1572-8595', journal: 'Journal of interventional cardiac electrophysiology', journalAbbr: 'J Interv Card Electrophysiol' },
  { name: 'JoA', issn: '1883-2148', journal: 'Journal of arrhythmia', journalAbbr: 'J Arrhythm' },
  { name: 'Heart Rhythm Case Rep', issn: '2214-0271', journal: 'HeartRhythm case reports', journalAbbr: 'Heart Rhythm Case Rep' }
];

function stripJatsXml(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/<\/?(?:jats:)?title[^>]*>/gi, ' ')
    .replace(/<\/?(?:jats:)?p[^>]*>/gi, '\n')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/\s+\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function formatCrossrefDate(item) {
  const parts =
    item['published-online']?.['date-parts']?.[0] ||
    item['published-print']?.['date-parts']?.[0] ||
    item.created?.['date-parts']?.[0];
  if (!parts || !parts[0]) return 'N/A';
  const y = String(parts[0]);
  const m = parts[1] && parts[1] >= 1 && parts[1] <= 12 ? MONTH_NAMES[parts[1] - 1] : '';
  const d = parts[2] ? String(parts[2]).padStart(2, '0') : '';
  return [y, m, d].filter(Boolean).join('-');
}

function formatAuthors(authorList) {
  if (!Array.isArray(authorList) || authorList.length === 0) return '';
  const formatted = authorList.slice(0, 6).map(a => {
    const family = a.family || '';
    const given = a.given || '';
    const initials = given
      .split(/[\s-]+/)
      .filter(Boolean)
      .map(s => s[0].toUpperCase())
      .join('');
    return `${family} ${initials}`.trim();
  }).filter(Boolean);
  if (formatted.length === 0) return '';
  return authorList.length > 6 ? `${formatted.join(', ')}, et al.` : formatted.join(', ');
}

function formatAllAuthors(authorList) {
  if (!Array.isArray(authorList) || authorList.length === 0) return '';
  return authorList.map(a => {
    const family = a.family || '';
    const given = a.given || '';
    const initials = given
      .split(/[\s-]+/)
      .filter(Boolean)
      .map(s => s[0].toUpperCase())
      .join('');
    return `${family} ${initials}`.trim();
  }).filter(Boolean).join(', ');
}

function normalizeTitleKey(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function daysAgoIso(days) {
  const d = new Date(Date.now() - days * 86400 * 1000);
  return d.toISOString().split('T')[0];
}

/**
 * Crossref API から不整脈専門誌の先行公開（Ahead of Print）論文を取得し、
 * PubMed に未登録のものだけを補完用として返す。
 * @param {Array} pubmedPapers すでに PubMed から取得済みの論文リスト
 * @param {Function} classifyFn 研究デザイン・症例数判定ヘルパー
 * @returns {Promise<Array>}
 */
export async function fetchCrossrefPreprints(pubmedPapers, helpersOrClassifyFn) {
  const classifyFn = typeof helpersOrClassifyFn === 'function' ? helpersOrClassifyFn : helpersOrClassifyFn?.classifyFn;
  const relevanceFn = typeof helpersOrClassifyFn === 'object' ? helpersOrClassifyFn?.relevanceFn : null;
  const domainFn = typeof helpersOrClassifyFn === 'object' ? helpersOrClassifyFn?.domainFn : null;
  const seenDois = new Set(pubmedPapers.map(p => normalizeDoi(p.doi)).filter(Boolean));
  const seenTitles = new Set(pubmedPapers.map(p => normalizeTitleKey(p.title)).filter(Boolean));

  const createdFrom = daysAgoIso(21);
  const pubFrom = daysAgoIso(90);
  const supplementPapers = [];

  console.log(`[Crossref Fetcher] 不整脈専門9誌の先行公開論文（${createdFrom}以降）を確認中...`);

  const contactEmail = (process.env.CROSSREF_MAILTO || process.env.NOTIFICATION_EMAIL || '').trim();
  const userAgent = contactEmail ? `EP-PFA-Papers/1.6 (mailto:${contactEmail})` : 'EP-PFA-Papers/1.6';

  for (const j of CROSSREF_EP_JOURNALS) {
    const url = 'https://api.crossref.org/works';
    const params = {
      filter: `issn:${j.issn},type:journal-article,from-created-date:${createdFrom},from-pub-date:${pubFrom}`,
      sort: 'created',
      order: 'desc',
      rows: 20,
      ...(contactEmail ? { mailto: contactEmail } : {}),
      select: 'DOI,title,published-online,published-print,created,type,abstract,author,volume,issue,page'
    };

    let items = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await axios.get(url, {
          params,
          timeout: 15000,
          headers: { 'User-Agent': userAgent }
        });
        items = res.data?.message?.items || [];
        break;
      } catch (err) {
        if (err.response?.status === 429 && attempt < 2) {
          await new Promise(r => setTimeout(r, 2000));
          continue;
        }
        console.warn(`[Crossref Fetcher] ${j.name} 取得スキップ:`, err.message);
        break;
      }
    }

    let addedForJournal = 0;
    for (const item of items) {
      if (item.type !== 'journal-article') continue;
      const doi = normalizeDoi(item.DOI);
      const rawTitle = Array.isArray(item.title) ? item.title[0] : (item.title || '');
      const title = String(rawTitle || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (!doi || !title || title.length < 12) continue;
      if (NON_ARTICLE_TITLE_PATTERNS.some(re => re.test(title))) continue;

      const abstractText = stripJatsXml(item.abstract);
      const authorsStr = formatAuthors(item.author);
      const allAuthorsStr = formatAllAuthors(item.author) || authorsStr;
      const volume = item.volume || '';
      const issue = item.issue || '';
      const page = item.page || '';
      const volumeIssuePage = (volume || issue || page)
        ? `${volume}${issue ? '(' + issue + ')' : ''}${page ? ':' + page : ''}`
        : 'Ahead of Print';

      const nonArticleReason = getNonArticleReason({
        title,
        authors: authorsStr,
        abstract: abstractText,
        volumeIssuePage,
        page
      });
      if (nonArticleReason || isEditorialForFutureExclusion({ title, abstract: abstractText })) continue;

      const titleKey = normalizeTitleKey(title);
      if (seenDois.has(doi) || seenTitles.has(titleKey)) continue;

      seenDois.add(doi);
      seenTitles.add(titleKey);

      if (relevanceFn) {
        const rel = relevanceFn({ title, abstract: abstractText, isEpSpecialty: true });
        if (!rel.isRelevant) continue;
        item._relevance = rel;
      }
      const { designRank, studyTypeLabel, designBasis, sampleSize, sampleUnit, sampleSizeConfidence, sampleSizeBasis, isBasicStudy } = classifyFn(title, abstractText, []);
      const domainInfo = domainFn ? domainFn({ title, abstract: abstractText }, isBasicStudy) : {};

      const pubDate = formatCrossrefDate(item);
      const citation = buildVancouverCitation({
        authors: authorsStr,
        title,
        journalAbbr: j.journalAbbr,
        pubDate,
        volume,
        issue,
        page,
        volumeIssuePage,
        doi
      });
      const groupMeta = extractTrialAndGroupMetadata({ pmid: `doi_${doi}`, title, abstract: abstractText, studyTypeLabel });

      supplementPapers.push({
        pmid: `doi_${doi.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
        title,
        pubDate,
        journal: j.journal,
        journalAbbr: j.journalAbbr,
        volumeIssuePage,
        authors: authorsStr,
        allAuthors: allAuthorsStr,
        citation,
        doi,
        url: buildDoiUrl(doi),
        abstract: abstractText || '抄録準備中 (Crossref先行公開 / 原文リンクから詳細をご確認いただけます)',
        designRank,
        studyTypeLabel,
        designBasis,
        sampleSize,
        sampleUnit: sampleUnit || '例',
        sampleSizeConfidence,
        sampleSizeBasis,
        isBasicStudy: Boolean(isBasicStudy),
        relevanceScore: item._relevance?.relevanceScore ?? 60,
        relevanceReason: item._relevance?.relevanceReason ?? 'ep-journal',
        domainCategory: domainInfo.domainCategory || 'ep',
        epRegion: domainInfo.epRegion ?? null,
        domainBasis: domainInfo.domainBasis || [],
        trialIds: groupMeta.trialIds,
        trialName: groupMeta.trialName,
        metaTopicKey: groupMeta.metaTopicKey,
        groupKey: groupMeta.groupKey,
        isTargetJournal: true
      });
      addedForJournal++;
    }

    if (addedForJournal > 0) {
      console.log(`[Crossref Fetcher] ${j.name}: PubMed未登録の先行公開 ${addedForJournal}件 を補完`);
    }

    await new Promise(r => setTimeout(r, 600));
  }

  console.log(`[Crossref Fetcher] 先行公開論文の補完合計: ${supplementPapers.length}件`);
  return supplementPapers;
}
