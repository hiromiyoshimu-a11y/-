import fs from 'fs';
import { hasPaperAbstract } from './nonArticleFilter.js';
import { validateTranslationNumbers, cleanSummaryArtifacts, cleanSummaryIdempotently, sanitizeTranslatedTitle, postProcessAbstractJa, selectBestAbstractJa } from './summarizer.js';
import path from 'path';

/**
 * 論文データ配列を Web アプリ用の JSON データファイルに保存
 * 前回のデータと比較し、新しく追加された論文に isNew: true フラグを自動付与
 * @param {Array} papers 論文データ
 * @param {string} outputPath 保存先パス
 */
export function generateJsonReport(papers, outputPath = 'public/papers.json', options = {}) {
  const dir = path.dirname(outputPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const todayStr = new Date().toISOString().split('T')[0];
  let existingPmids = new Set();
  let existingPaperMap = new Map();

  // 既存データが存在する場合は読み込んでPMIDリストと初回追加日を照合
  if (fs.existsSync(outputPath)) {
    try {
      const prevData = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
      if (prevData && Array.isArray(prevData.papers)) {
        prevData.papers.forEach(p => {
          const normPmid = String(p.pmid || '').trim();
          if (normPmid) {
            existingPmids.add(normPmid);
            existingPaperMap.set(normPmid, p);
          }
        });
      }
    } catch {}
  }

  let newCount = 0;
  const seenOutputPmids = new Set();
  const processedPapers = papers.reduce((acc, paper) => {
    const pmidStr = String(paper.pmid || '').trim();
    if (!pmidStr || seenOutputPmids.has(pmidStr)) return acc;
    seenOutputPmids.add(pmidStr);
    const trimmedDoi = typeof paper.doi === 'string' ? paper.doi.trim() : paper.doi;
    const isBrandNew = !existingPmids.has(pmidStr);

    let firstSeen = todayStr;
    if (!isBrandNew && existingPaperMap.has(pmidStr)) {
      firstSeen = existingPaperMap.get(pmidStr).firstSeen || todayStr;
    }

    // 初回データ生成時、または前回のデータに存在しなかった論文を isNew: true とする
    const isNew = isBrandNew || (existingPmids.size === 0) || (firstSeen === todayStr);
    if (isNew) newCount++;

    const prev = existingPaperMap.get(pmidStr);
    const ensuredAllAuthors = (paper.allAuthors && String(paper.allAuthors).trim())
      || (prev?.allAuthors && String(prev.allAuthors).trim())
      || (paper.authors && String(paper.authors).trim())
      || (prev?.authors && String(prev.authors).trim())
      || '';

    acc.push({
      ...paper,
      pmid: pmidStr,
      doi: trimmedDoi,
      allAuthors: ensuredAllAuthors,
      titleJa: paper.titleJa ? sanitizeTranslatedTitle(paper.titleJa) : paper.titleJa,
      summaryJa: paper.summaryJa ? cleanSummaryIdempotently(paper.summaryJa, paper.abstract) : paper.summaryJa,
      abstractJa: paper.abstractJa
        ? (prev?.abstractJa
            ? (prev.abstractJa === paper.abstractJa
                ? cleanSummaryArtifacts(paper.abstractJa, { preserveInlineSampleParens: true })
                : selectBestAbstractJa(paper.abstract, prev.abstractJa, paper.abstractJa, { pmid: pmidStr }))
            : selectBestAbstractJa(paper.abstract, '', paper.abstractJa, { pmid: pmidStr }))
        : paper.abstractJa,
      isNew,
      firstSeen
    });
    return acc;
  }, []);

  const journalNewCounts = {};
  processedPapers.forEach(p => {
    if (p.isNew) {
      const jName = p.journalAbbr || p.journal || '主要誌';
      journalNewCounts[jName] = (journalNewCounts[jName] || 0) + 1;
    }
  });

  const sortedNewJournals = Object.entries(journalNewCounts)
    .sort((a, b) => b[1] - a[1]);

  const newSummarizedCount = processedPapers.filter(p => p.isNew && (p.summaryJa || '').trim().length > 0).length;
  const summarizedCount = processedPapers.filter(p => (p.summaryJa || '').trim().length > 0).length;
  const pendingWithAbstractCount = processedPapers.filter(p => hasPaperAbstract(p) && !(p.summaryJa || '').trim()).length;
  const pendingNoAbstractCount = processedPapers.filter(p => !hasPaperAbstract(p) && !(p.summaryJa || '').trim()).length;
  const fallbackQualityCount = processedPapers.filter(p => p.summaryStatus === 'ok' && p.summaryQuality === 'fallback').length;
  const abstractJaNumMismatchCount = processedPapers.filter(p => hasPaperAbstract(p) && !validateTranslationNumbers(p.abstract, p.abstractJa).ok).length;

  let syncSummaryMessage = `新着論文 ${newCount}件 を収集しました（うち要約完了 ${newSummarizedCount}件）。`;
  if (newCount > 0 && sortedNewJournals.length > 0) {
    const topJournals = sortedNewJournals.slice(0, 3).map(([name, c]) => `${name} (${c}件)`).join('、');
    const etc = sortedNewJournals.length > 3 ? ` など${sortedNewJournals.length}誌` : '';
    syncSummaryMessage = `${topJournals}${etc}から新着論文 ${newCount}件 を収集しました（うち要約完了 ${newSummarizedCount}件）。`;
  }

  const payload = {
    updatedAt: todayStr,
    totalCount: processedPapers.length,
    newCount: newCount,
    latestSyncInfo: {
      syncDate: todayStr,
      newCount: newCount,
      newSummarizedCount,
      summarizedCount,
      pendingWithAbstractCount,
      pendingNoAbstractCount,
      fallbackQualityCount,
      abstractJaNumMismatchCount,
      excludedEditorialCount: Number(options?.excludedEditorialCount || 0),
      journalCounts: journalNewCounts,
      message: syncSummaryMessage
    },
    papers: processedPapers
  };

  fs.writeFileSync(outputPath, JSON.stringify(payload, null, 2), 'utf-8');
  console.log(`[JSON Generator] Webアプリ用データファイルを生成しました (新着: ${newCount}件): ${outputPath}`);
  return outputPath;
}
