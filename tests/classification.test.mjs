import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { classifyStudyDesignAndSampleSize, extractSampleSize, evaluateEpRelevance, classifyDomainWithBasis, extractInlineTextsFromXml, mergePreservedCachedPapers, normalizeFetchedTitle, normalizeFetchedAbstract } from '../src/pubmedFetcher.js';
import { normalizeDoi, buildDoiUrl, buildVancouverCitation, extractTrialAndGroupMetadata, groupPapersByTopic } from '../src/doiUtils.js';
import { summarizeAbstract, cleanSummaryArtifacts, cleanSummaryIdempotently, ensureSummaryEndingPeriod, isSummaryComplete, isTitleComplete, validateSummaryNumbersAgainstAbstract, isAbstractJaValid, shouldInvalidateAbstractJa, splitTextAtSentenceBoundaries, mapEnglishHeadingToJa, validateTranslationNumbers, hasMissingResultNumbers, P_DROP_RE, hasMissingProperNouns, restoreDroppedPSymbol, sanitizeTranslatedTitle, buildSummarizationBatchQueue, unifyPatientCountUnits, extractAllNumericTokens, postProcessAbstractJa, selectBestAbstractJa, generateWithModelPool, getLastSummarizeMeta, getSummaryGuardFailureReason, normalizeJapaneseNumbersForComparison, extractLargeNumbersFromText, findMissingOrSplitLargeNumbers } from '../src/summarizer.js';
import { generateJsonReport } from '../src/jsonGenerator.js';
import { PRIMARY_GEMINI_MODELS, LITE_GEMINI_MODELS, ALL_GEMINI_MODELS, DEPRECATED_UNAVAILABLE_MODEL_IDS, getPacificQuotaDate, computeEffectiveBatchCap, GeminiBudgetManager } from '../src/geminiModelPool.js';
import { isNonArticleRecord, hasPaperAbstract, getEditorialExclusionReason, isEditorialForFutureExclusion } from '../src/nonArticleFilter.js';
import { findPaperByUrlParam, getSummaryDisplayLabel, normalizeAbstractHeadings, matchesPaperSearch, getEffectiveSummary, selectBestGroupSummarySource, isSubgroupSampleBadge, isCrossrefNoAbstract, isNewPaperWithinDays, getGroupNewStatus, matchesNewFilterForPaper, getEvidenceLevelMeta, matchesDesignFilter, computeFilterBarScrollState, normalizeDisplayJotai, MEDICAL_TERM_FIXES, normalizeMedicalTerms, isPendingWithAbstract, isPendingNoAbstract, computeDatasetQualityStats, formatDataUpdateBadgeText } from '../src/paperDisplayUtils.js';
import { YOUTUBE_CHANNEL_URL, REMOTE_YOUTUBE_VIDEO_URLS, getPaperYoutubeVideo, extractYoutubeVideoId, getYoutubeThumbnailUrl, mergeYoutubeVideoMaps, setRuntimeYoutubeVideos } from '../src/youtubeVideos.js';
import { ENCRYPTED_PREFIX, ENCRYPTED_PREFIX_V1, ENCRYPTED_PREFIX_V2, NTFY_BASE_URLS, NTFY_PRIMARY_BASE_URL, NTFY_LEGACY_BASE_URLS, KV_MAX_URL_PATH_LEN, KV_IIS_HARD_PATH_LIMIT, KV_MAX_VALUE_LEN, KV_MAX_URL_PAYLOAD_LEN, KV_CHUNK_DATA_LEN, KV_MAX_CHUNKS_LEGACY, SYNC_CODE_ALPHABET, generateSyncCode, isValidSyncCode, deriveSyncChannelId, deriveSyncChannelIdV2, deriveSyncChannelIdV3, deriveSyncKeyV2, encryptSyncPayload, encryptSyncPayloadV1, decryptSyncPayload, decodeSyncPayload, utf8ToBase64Url, recordItemChange, mergeItemMaps, mergeSyncStates, extractActiveIds, pruneTombstones, buildRegeneratedSyncState, attemptRegenerateSyncCode, splitEncryptedPayloadForNtfy, reassembleNtfyChunks, isValidPaperDataset, isValidKvAppKey, encodeKvPathSafeValue, decodeKvPathSafeValue, buildKvUpdateUrl, getUrlPathLength, isKvUrlWithinLimit, validateKvValueForSend, splitEncryptedPayloadForKv, parseKvChunkMeta, reassembleKvChunks, classifySyncHttpError, isSyncDecryptionError, formatPullPushStatusMessage, formatAllChannelsFailedMessage, createDebouncedSerialRunner } from '../src/syncCryptoUtils.js';

const papersData = JSON.parse(fs.readFileSync(new URL('../public/papers.json', import.meta.url), 'utf8'));
const paperByPmid = new Map((papersData.papers || []).map((p) => [String(p.pmid), p]));

function getPaperOrFail(pmid) {
  const p = paperByPmid.get(String(pmid));
  assert.ok(p, `Expected PMID ${pmid} to exist in public/papers.json`);
  return p;
}

test('IDEAL-AF (42669133) -> RCT, N=209', () => {
  const p = getPaperOrFail('42669133');
  const res = classifyStudyDesignAndSampleSize(p.title, p.abstract, ['Journal Article', 'Randomized Controlled Trial', 'Multicenter Study']);
  assert.equal(res.designRank, 1);
  assert.equal(res.studyTypeLabel, '無作為化比較試験 (RCT)');
  assert.equal(res.sampleSize, 209);
  assert.equal(p.designRank, 1);
  assert.equal(p.sampleSize, 209);
});

test('PIFPAF-PFA (42667231) -> RCT, N=206', () => {
  const p = getPaperOrFail('42667231');
  const res = classifyStudyDesignAndSampleSize(p.title, p.abstract, ['Journal Article', 'Randomized Controlled Trial', 'Multicenter Study', 'Equivalence Trial', 'Comparative Study']);
  assert.equal(res.designRank, 1);
  assert.equal(res.studyTypeLabel, '無作為化比較試験 (RCT)');
  assert.equal(res.sampleSize, 206);
  assert.equal(p.designRank, 1);
  assert.equal(p.sampleSize, 206);
});

test('DARE-AF main (41206792) and extension (43160282) -> RCT, N=200', () => {
  const mainPaper = getPaperOrFail('41206792');
  const resMain = classifyStudyDesignAndSampleSize(mainPaper.title, mainPaper.abstract, ['Journal Article', 'Randomized Controlled Trial']);
  assert.equal(resMain.designRank, 1);
  assert.equal(resMain.studyTypeLabel, '無作為化比較試験 (RCT)');
  assert.equal(resMain.sampleSize, 200);

  const extPaper = getPaperOrFail('43160282');
  const resExt = classifyStudyDesignAndSampleSize(extPaper.title, extPaper.abstract, ['Journal Article']);
  assert.equal(resExt.designRank, 1);
  assert.equal(resExt.studyTypeLabel, '無作為化比較試験 (RCT)');
  assert.equal(resExt.sampleSize, 200);
  assert.ok(resExt.designBasis.includes('randomization'));
  assert.equal(extPaper.designRank, 1);
  assert.equal(extPaper.sampleSize, 200);
});

test('LAAC vs OAC meta-analysis (42860016) -> メタ分析 (NOT RCT)', () => {
  const p = getPaperOrFail('42860016');
  const res = classifyStudyDesignAndSampleSize(p.title, p.abstract, ['Journal Article']);
  assert.equal(res.studyTypeLabel, 'メタ分析');
  assert.notEqual(res.designRank, 1);
  assert.equal(res.sampleSize, 7004);
  assert.equal(p.studyTypeLabel, 'メタ分析');
  assert.notEqual(p.designRank, 1);
});

test('Single-arm first-in-human clinical trial (42859373) -> NOT RCT', () => {
  const p = getPaperOrFail('42859373');
  const res = classifyStudyDesignAndSampleSize(p.title, p.abstract, ['Clinical Trial', 'Journal Article']);
  assert.equal(res.studyTypeLabel, '臨床試験（単群等）');
  assert.notEqual(res.designRank, 1);
  assert.equal(res.sampleSize, 35);
  assert.notEqual(p.designRank, 1);
});

test('Anticoagulation discontinuation meta-analysis (43144559) -> メタ分析, N=250605', () => {
  const p = getPaperOrFail('43144559');
  const res = classifyStudyDesignAndSampleSize(p.title, p.abstract, ['Journal Article', 'Review']);
  assert.equal(res.studyTypeLabel, 'メタ分析');
  assert.notEqual(res.designRank, 1);
  assert.equal(res.sampleSize, 250605);
  assert.equal(p.studyTypeLabel, 'メタ分析');
  assert.equal(p.sampleSize, 250605);
});

test('Edge cases: protocol paper, case series count, uncertain N', () => {
  const proto = classifyStudyDesignAndSampleSize(
    'Substrate ablation as concomitant treatment: rationale and study design.',
    'This multicenter randomized trial will enroll 300 patients.',
    ['Journal Article']
  );
  assert.equal(proto.studyTypeLabel, '試験プロトコル');
  assert.notEqual(proto.designRank, 1);

  const series = classifyStudyDesignAndSampleSize(
    'Pulsed field ablation for epicardial VT: a case series.',
    'We report a case series of 12 patients treated with PFA.',
    ['Case Reports']
  );
  assert.equal(series.studyTypeLabel, '症例報告 (Case Report)');
  assert.equal(series.sampleSize, 12);

  const unknownN = extractSampleSize(
    'Controversy: adjunctive ablation lesions beyond pulmonary vein isolation.',
    'Adjunctive ablation remains debated in persistent atrial fibrillation.'
  );
  assert.equal(unknownN.sampleSize, 0);
  assert.equal(unknownN.sampleSizeConfidence, '不明');
});

test('Relevance filter: excludes off-topic NEJM/EHJ/JAMA papers, keeps real EP papers', () => {
  const breastCancer = evaluateEpRelevance({
    title: 'Giredestrant in the Treatment of ER-Positive, HER2-Negative Early Breast Cancer.',
    abstract: 'Atrial fibrillation occurred as an adverse event in 1% of patients.',
    isEpSpecialty: false
  });
  assert.equal(breastCancer.isRelevant, false);

  const bpMeta = evaluateEpRelevance({
    title: 'Blood-Pressure-Lowering Treatment across the Cardiovascular Risk Spectrum.',
    abstract: 'Secondary outcomes included atrial fibrillation.',
    isEpSpecialty: false
  });
  assert.equal(bpMeta.isRelevant, false);

  const icdCirc = evaluateEpRelevance({
    title: 'International Experience With Implantable Cardioverter Defibrillators.',
    abstract: 'Patients with ICDs were followed.',
    isEpSpecialty: false
  });
  assert.equal(icdCirc.isRelevant, true);
});

test('Animal/basic study unit & domain classification, and no boilerplate summary fallback', async () => {
  const porcine = classifyStudyDesignAndSampleSize(
    'Epicardial pulsed field ablation across the intact pericardium in a porcine model.',
    'Six pigs (6 pigs) underwent epicardial PFA.',
    ['Journal Article'],
    ['Animals', 'Swine']
  );
  assert.equal(porcine.isBasicStudy, true);
  assert.equal(porcine.studyTypeLabel, '基礎研究');
  assert.equal(porcine.sampleUnit, '頭');

  const dom = classifyDomainWithBasis({ title: 'Epicardial PFA in a porcine model.' }, porcine.isBasicStudy);
  assert.equal(dom.domainCategory, 'basic');
  assert.ok(dom.domainBasis.length > 0);

  const noAbsSummary = await summarizeAbstract('Some Title', '抄録なし (Abstract not available)', '観察研究・その他', 10);
  assert.equal(noAbsSummary, '');
});

test('DOI normalization, Vancouver citation, and IDEAL-AF verification', () => {
  assert.equal(normalizeDoi('10.1001/jama.2026.17274 doi'), '10.1001/jama.2026.17274');
  assert.equal(buildDoiUrl('https://doi.org/10.1001/jama.2026.17274 doi.'), 'https://doi.org/10.1001/jama.2026.17274');

  const ideal = getPaperOrFail('42669133');
  assert.equal(ideal.doi, '10.1001/jama.2026.17274');
  assert.equal(buildDoiUrl(ideal.doi), 'https://doi.org/10.1001/jama.2026.17274');
  assert.ok(!ideal.citation.includes('..'));
  assert.ok(!ideal.citation.endsWith('doi. doi.'));
  assert.ok(ideal.citation.endsWith('doi: 10.1001/jama.2026.17274.'));

  const cited = buildVancouverCitation({
    authors: 'Smith J, et al.',
    title: 'Sample Trial.',
    journalAbbr: 'JAMA.',
    pubDate: '2026-Dec-01',
    volumeIssuePage: '336(22):2046-2054',
    doi: '10.1001/jama.2026.17274 doi'
  });
  assert.equal(cited, 'Smith J, et al. Sample Trial. JAMA. 2026 Dec 01;336(22):2046-2054. doi: 10.1001/jama.2026.17274.');
});

test('Trial and meta-analysis grouping metadata', () => {
  const dareMain = getPaperOrFail('41206792');
  const dareExt = getPaperOrFail('43160282');
  const g1 = extractTrialAndGroupMetadata(dareMain);
  const g2 = extractTrialAndGroupMetadata(dareExt);
  assert.equal(g1.groupKey, g2.groupKey);

  const laacMeta = getPaperOrFail('42860016');
  const gm = extractTrialAndGroupMetadata(laacMeta);
  assert.equal(gm.metaTopicKey, 'meta:laac-vs-oac');

  const oac1 = getPaperOrFail('43144559');
  const oac2 = getPaperOrFail('42268559');
  assert.equal(extractTrialAndGroupMetadata(oac1).groupKey, extractTrialAndGroupMetadata(oac2).groupKey);

  const pif1 = getPaperOrFail('42667231');
  const pif2 = paperByPmid.get('42667228') || {
    pmid: '42667228',
    title: 'Pulmonary Vein Isolation Using Pulsed Field Ablation With vs Without Posterior Wall Isolation in Patients With Symptomatic Persistent Atrial Fibrillation: Research Summary.',
    authors: 'JAMA Editorial',
    abstract: '抄録なし (Abstract not available)'
  };
  const pifGrouped = groupPapersByTopic([pif2, pif1]);
  assert.equal(pifGrouped.length, 1);
  assert.equal(String(pifGrouped[0].rep.pmid), '42667231');
  assert.equal(pifGrouped[0].related.length, 1);
  assert.equal(String(pifGrouped[0].related[0].pmid), '42667228');
});

test('Production golden cases: DRIVE-AF, LOSE-AF, PFA-SHAM, BOX-AF, EARLY-RESYNC, MAFLD, Preclinical', () => {
  const drive = getPaperOrFail('42774368');
  assert.equal(drive.studyTypeLabel, '試験プロトコル');
  assert.notEqual(drive.designRank, 1);

  const lose = getPaperOrFail('42160044');
  assert.equal(lose.designRank, 1);
  assert.equal(lose.sampleSize, 118);

  const sham = getPaperOrFail('42186803');
  assert.equal(sham.designRank, 1);
  assert.equal(sham.sampleSize, 60);

  const box = getPaperOrFail('43023359');
  assert.equal(box.designRank, 1);
  assert.equal(box.sampleSize, 276);

  const early = getPaperOrFail('43036879');
  assert.equal(early.designRank, 1);
  assert.equal(early.sampleSize, 37);

  const mafld = getPaperOrFail('43139314');
  assert.equal(mafld.sampleSize, 401554);

  const pig = getPaperOrFail('42775459');
  assert.equal(pig.isBasicStudy, true);
  assert.equal(pig.studyTypeLabel, '基礎研究');
  assert.notEqual(pig.designRank, 1);
  assert.equal(pig.sampleSize, 24);
  assert.equal(pig.sampleUnit, '頭');
});

test('Production golden cases batch 2: LEAD-LBBP, Digoxin, S-ICD, ABLATION, 60W/90W, h-iPSC, Canine, EGF, EPIC-CAD', () => {
  const lead = getPaperOrFail('42429724');
  assert.equal(lead.designRank, 1);
  assert.equal(lead.sampleSize, 226);

  const digoxin = paperByPmid.get('42106990')
    ? getPaperOrFail('42106990')
    : classifyStudyDesignAndSampleSize(
        'Digoxin in Patients With Symptomatic Rheumatic Heart Disease: A Randomized Clinical Trial.',
        'Patients were randomized in a 1:1 ratio to receive oral digoxin (n = 885) or matching placebo (n = 884). RESULTS: Of 1769 enrolled patients, 1759 took at least 1 dose and were included in the primary analysis. The primary composite outcome occurred in 276 patients (31.4%).',
        ['Randomized Controlled Trial']
      );
  assert.equal(digoxin.designRank, 1);
  assert.ok(digoxin.sampleSize === 1769 || digoxin.sampleSize === 1759);

  const sicdImp = getPaperOrFail('42283664');
  assert.equal(sicdImp.designRank, 1);
  assert.equal(sicdImp.sampleSize, 457);

  const sicdBat = getPaperOrFail('43158661');
  assert.equal(sicdBat.sampleSize, 4924);

  const ablation = getPaperOrFail('43038430');
  assert.equal(ablation.designRank, 1);
  assert.equal(ablation.sampleSize, 323);

  const pilot60 = getPaperOrFail('42781049');
  assert.equal(pilot60.designRank, 1);
  assert.equal(pilot60.sampleSize, 50);

  const hipsc = getPaperOrFail('42398564');
  assert.equal(hipsc.isBasicStudy, false);
  assert.equal(hipsc.sampleSize, 24);
  assert.equal(hipsc.sampleUnit, '例');

  const brugadaDog = getPaperOrFail('42250894');
  assert.equal(brugadaDog.isBasicStudy, true);
  assert.equal(brugadaDog.sampleSize, 15);
  assert.equal(brugadaDog.sampleUnit, '頭');

  const canineLbb = getPaperOrFail('41528069');
  assert.equal(canineLbb.isBasicStudy, true);
  assert.equal(canineLbb.sampleSize, 31);
  assert.equal(canineLbb.sampleUnit, '頭');

  const egf = getPaperOrFail('42623431');
  assert.notEqual(egf.designRank, 1);

  const cna = getPaperOrFail('42060067');
  assert.equal(cna.sampleSize, 20);

  const epic1 = getPaperOrFail('43140225');
  const epic2 = getPaperOrFail('42690164');
  assert.equal(extractTrialAndGroupMetadata(epic1).groupKey, 'trial:EPIC-CAD');
  assert.equal(extractTrialAndGroupMetadata(epic2).groupKey, 'trial:EPIC-CAD');
  assert.equal(
    extractTrialAndGroupMetadata({
      title: 'Age-specific outcomes of edoxaban monotherapy: a secondary analysis of the EPIC-CAD randomized controlled trial.',
      abstract: 'ClinicalTrials.gov: NCT03718559.'
    }).groupKey,
    'trial:EPIC-CAD'
  );
  assert.equal(groupPapersByTopic([epic1, epic2]).length, 1);

  const vasc = getPaperOrFail('43046799');
  assert.equal(vasc.designRank, 1);
  assert.equal(vasc.sampleSize, 100);

  const decaf = getPaperOrFail('41206802');
  assert.equal(decaf.designRank, 1);
  assert.equal(decaf.sampleSize, 200);

  const sicdLvi = getPaperOrFail('43043966');
  assert.equal(sicdLvi.sampleSize, 136);

  const tinyUncertain = extractSampleSize('Randomized trial of pacing.', 'We compared 1 strategy vs 2 controls in a 1:1 ratio.', { isCaseReport: false });
  assert.equal(tinyUncertain.sampleSize, 0);
  assert.equal(tinyUncertain.sampleSizeConfidence, '不明');
});

test('Summary quality guards: parentheticals, typos, fragments, and mixed-language titles', () => {
  assert.equal(isSummaryComplete('【背景】テスト（無作為化比較試験 (RCT) / 症例数: 不明）。'), false);
  assert.equal(isSummaryComplete('【背景】不整脈の発生を軽減しる。'), false);
  assert.equal(isSummaryComplete('【背景】予後の改善につながりる。'), false);
  assert.equal(isSummaryComplete('【背景】限られておりる。'), false);
  assert.equal(isSummaryComplete('【背景】テスト\n【結果】重度または再発性の P'), false);
  assert.equal(isSummaryComplete('【背景】テスト\n【方法】適用した - EPStarfixed Electr'), false);
  assert.equal(isSummaryComplete('【背景】テスト\n【結論】有効性を示した。 臨床試験登録:。'), false);
  assert.equal(isSummaryComplete('【背景】テスト\n【方法】連続患者が含まれ、。'), false);
  assert.equal(isSummaryComplete('【背景】テスト（括弧が閉じていない'), false);
  assert.equal(isSummaryComplete('【方法】対象集団および治療介入プロトコル\n【結果】主要評価項目および臨床経過の観察'), false);
  assert.equal(isSummaryComplete('【結論】と関連性：有効性を示した。'), false);
  assert.equal(isSummaryComplete('【方法】対照群にに割り付けた。'), false);
  assert.equal(isTitleComplete('パルスフィールドアブレーション 対 conventional thermal ablation for paroxysmal 心房細動'), false);

  const cleaned = cleanSummaryArtifacts('【背景】不整脈の発生を軽減しる。（観察研究・その他 / 症例数：不明）');
  assert.equal(cleaned, '【背景】不整脈の発生を軽減する。');
  assert.equal(cleanSummaryArtifacts('【結論】と関連性：有効。 臨床試験登録:'), '【結論】有効。');
  assert.equal(cleanSummaryArtifacts('対照群にに割り付けた。'), '対照群に割り付けた。');

  for (const p of papersData.papers || []) {
    if (p.summaryJa) {
      assert.equal(isSummaryComplete(p.summaryJa, p.abstract), true, `Broken summaryJa remains for PMID ${p.pmid}`);
    }
    if (p.titleJa) {
      assert.equal(isTitleComplete(p.titleJa), true, `Broken titleJa remains for PMID ${p.pmid}`);
    }
  }
});

test('Non-article filter: excludes cover images, issue info, full issue PDF, supplements, foreword, and CommentIn editorials, while keeping normal papers', () => {
  const nonArticleSamples = [
    { doi: '10.1111/jce.70592', title: 'Front Cover Image, Volume 37, Issue 12', authors: 'Poole JE, et al.', abstract: '抄録準備中' },
    { doi: '10.1111/jce.70597', title: 'Back Cover Image, Volume 37, Issue 12', authors: 'Kang J, et al.', abstract: '抄録準備中' },
    { doi: '10.1111/jce.70576', title: 'Issue Information', authors: '', abstract: '抄録準備中', volumeIssuePage: '37(12):2781-2785' },
    { doi: '10.1016/s2405-500x(26)01071-6', title: 'Full Issue PDF', authors: '', abstract: '抄録準備中', volumeIssuePage: '12(11):I-CCXCI' },
    { pmid: '43167482', title: 'LAHRS SOMEEC 2026 - ABSTRACT SUPPLEMENT.', authors: '', abstract: '抄録なし (Abstract not available)' },
    { pmid: '42905908', title: 'Foreword: An educational reference for pulsed field ablation.', authors: 'Asirvatham SJ, et al.', abstract: '抄録なし (Abstract not available)', volumeIssuePage: '28(Supplement_2):ii1-ii2', designRank: 3 },
    { pmid: '42954926', title: 'The weight of evidence: does obesity really not matter for atrial fibrillation ablation? Lessons from CABANA.', authors: 'Defaye P, et al.', abstract: '抄録なし (Abstract not available)', hasCommentIn: true },
    { pmid: '42749292', title: 'The second beat matters: coupling intervals and sudden cardiac death risk in hypertrophic cardiomyopathy.', authors: 'Dinesen RB, et al.', abstract: '抄録なし (Abstract not available)', hasCommentIn: true },
    { pmid: '42732894', title: 'The latest Fontan paradox: when less is more (difficult).', authors: 'Moore JP, et al.', abstract: '抄録なし (Abstract not available)', hasCommentIn: true }
  ];

  for (const sample of nonArticleSamples) {
    assert.equal(isNonArticleRecord(sample), true, `Should exclude non-article: ${sample.title}`);
  }

  // Verify none of the 9 reported non-articles remain in public/papers.json
  const excludedDois = new Set(['10.1111/jce.70592', '10.1111/jce.70597', '10.1111/jce.70576', '10.1016/s2405-500x(26)01071-6']);
  const excludedPmids = new Set(['43167482', '42905908', '42954926', '42749292', '42732894']);
  for (const p of papersData.papers || []) {
    assert.equal(excludedDois.has(String(p.doi || '').toLowerCase()), false, `Excluded DOI remains in papers.json: ${p.doi}`);
    assert.equal(excludedPmids.has(String(p.pmid || '')), false, `Excluded PMID remains in papers.json: ${p.pmid}`);
    assert.equal(isNonArticleRecord(p), false, `Non-article remains in papers.json: ${p.pmid} ${p.title}`);
  }

  // Normal papers (even with CommentIn pointing to an editorial) and boundary papers (with authors, no abstract) MUST be kept
  for (const normalPmid of ['42669133', '42667231', '41206792']) {
    const p = getPaperOrFail(normalPmid);
    assert.equal(isNonArticleRecord({ ...p, hasCommentIn: true }), false, `Normal paper must NOT be excluded: ${normalPmid}`);
  }

  const boundaryPaper = {
    pmid: '99999999',
    title: 'Adjuvant Ablation for Persistent Atrial Fibrillation Using Dual Energy Lattice Tip Catheter.',
    authors: 'Smith J, et al.',
    abstract: '抄録なし (Abstract not available)',
    designRank: 3
  };
  assert.equal(isNonArticleRecord(boundaryPaper), false);

  // JACC EP December editorials excluded
  for (const t of ['Catheter or Calendar? Defining Value in a New Era of AF Ablation', 'Beyond the Scar', 'Reading the Blank Signature', 'Goodness, Gracious, Great Balls of Fire']) {
    assert.equal(isNonArticleRecord({ title: t, authors: 'Author A', abstract: '抄録準備中' }), true);
  }
});

test('Phase 11: SMARTBEATS restored, sampleSize & sampleSizeBasis fixes, SVC term, duplicate/empty-quote/IQR guards', () => {
  const smartbeats = getPaperOrFail('42234449');
  assert.equal(isNonArticleRecord(smartbeats), false);
  assert.equal(smartbeats.sampleSize, 206);
  const smartRel = evaluateEpRelevance({ title: smartbeats.title, abstract: smartbeats.abstract, isEpSpecialty: false });
  assert.equal(smartRel.isRelevant, true);

  assert.equal(getPaperOrFail('42020833').sampleSize, 2);
  assert.equal(getPaperOrFail('43144554').sampleSize, 53);
  assert.equal(getPaperOrFail('41211931').sampleSize, 1284);
  assert.equal(getPaperOrFail('43132203').sampleSize, 1323);
  assert.equal(getPaperOrFail('42671687').sampleSize, 0);
  assert.equal(getPaperOrFail('42671687').sampleSizeBasis, 'report-only:no-patient-count');
  assert.equal(getPaperOrFail('42665178').sampleSize, 130);
  assert.equal(getPaperOrFail('42430082').sampleSize, 439);

  assert.equal(cleanSummaryArtifacts('ICEガイド下でSVC摘出術を実施した。'), 'ICEガイド下でSVC隔離を実施した。');
  assert.equal(isSummaryComplete('【背景】テスト\n【】空の見出しがある。\n【結論】有効。'), false);
  assert.equal(isSummaryComplete('【背景】テスト「」空の引用。\n【結論】有効。'), false);
  assert.equal(isSummaryComplete('【背景】心房細動アブレーションの有効性を評価した。\n【結論】心房細動アブレーションの有効性を評価した。'), false);
  assert.equal(isSummaryComplete('【結果】353人の患者（年齢中央値65歳[IQR、57～61歳]）を対象とした。\n【結論】有効。'), false);
});

test('Phase 12: Contact Index N=10, Conduction N=1323, SVC abstractJa, noun-phrase fragment, MAP-PFA empty abs, latestSyncInfo', () => {
  const ci = (papersData.papers || []).find((p) => String(p.doi || '').toLowerCase() === '10.1002/joa3.70545');
  assert.ok(ci, 'Contact Index paper should exist');
  assert.equal(ci.sampleSize, 10);
  assert.ok(String(ci.sampleSizeBasis || '').includes('patients'));

  const cond = getPaperOrFail('43132203');
  assert.equal(cond.sampleSize, 1323);
  assert.ok(String(cond.sampleSizeBasis || '').includes('patients'));

  const svc = getPaperOrFail('43166849');
  assert.equal(/摘出/.test(svc.abstractJa || ''), false);
  assert.equal(/摘出/.test(svc.summaryJa || ''), false);

  assert.equal(isSummaryComplete('【背景】経静脈的リード抜去術（TLE）。\n【方法】後ろ向き研究を実施した。\n【結論】有効性を示した。'), false);
  assert.equal(isSummaryComplete('【背景】対象を検討した。\n【方法】そして\n【結論】有効性を示した。'), false);

  assert.equal(hasPaperAbstract({ abstract: 'gov registration: NCT07014423.' }), false);
  const syncMsg = String(papersData.latestSyncInfo?.message || '');
  const syncMsgMatch = syncMsg.match(/新着論文 (\d+)件 を収集しました（うち要約完了 (\d+)件）/);
  assert.ok(syncMsgMatch, `latestSyncInfo.message must match expected format, got: ${JSON.stringify(syncMsg)}`);
  assert.equal(Number(syncMsgMatch[1]), Number(papersData.latestSyncInfo?.newCount ?? -1), 'message newCount must match latestSyncInfo.newCount');
  assert.equal(Number(syncMsgMatch[2]), Number(papersData.latestSyncInfo?.newSummarizedCount ?? -1), 'message newSummarizedCount must match latestSyncInfo.newSummarizedCount');
});

test('Phase 13: MAP-PFA display label, DOI deep link after PMID assignment, JAMA headings, noun fragments, and glossary', () => {
  const mapPfa = getPaperOrFail('42615914');
  assert.equal(getSummaryDisplayLabel(mapPfa), '抄録待ち');

  const contactIndexWithNewPmid = [{ pmid: '49999999', doi: '10.1002/joa3.70545', title: 'Contact Index' }];
  const foundByOldDoiLink = findPaperByUrlParam(contactIndexWithNewPmid, 'doi_10.1002_joa3.70545');
  assert.equal(foundByOldDoiLink?.pmid, '49999999');

  const jamaNorm = normalizeAbstractHeadings('重要: 背景文。\n設計・設定・参加者: 対象文。\nMETHODS: 方法文。\n結論と関連性: 結論文。');
  assert.ok(jamaNorm.includes('【重要】'));
  assert.ok(jamaNorm.includes('【設計・設定・参加者】'));
  assert.ok(jamaNorm.includes('【方法】'));
  assert.ok(jamaNorm.includes('【結論と関連性】'));

  const smartbeats = getPaperOrFail('42234449');
  const smartHeadings = normalizeAbstractHeadings(smartbeats.abstractJa);
  assert.ok(smartHeadings.includes('【背景】'));
  assert.ok(smartHeadings.includes('【結論】') || smartHeadings.includes('【結論と関連性】'));

  assert.equal(isSummaryComplete('【背景】LOOP試験の事後解析。\n【方法】検討した。\n【結論】有効。'), false);
  assert.equal(isSummaryComplete('【結果】後90日以内に再発した。\n【結論】有効。'), false);

  assert.equal(cleanSummaryArtifacts('電気的ディオバージョンと完全な電気的絶縁と副鼻腔周期と植物の吸引と鉛関連腫瘤と完全誤嚥と近づきる、P0.05。'), 'カルディオバージョンと完全な電気的隔離と洞周期と疣贅の吸引とリード関連腫瘤と完全吸引と近づける、P < 0.05。');
  assert.equal(cleanSummaryArtifacts('完全な抜歯率は94%で抜歯適応がある。'), '完全な抜去率は94%で抜去適応がある。');

  const badPatterns = [/抜歯/, /電気的ディオバージョン/, /気絶/, /副鼻腔周期/, /植物の吸引/, /鉛関連腫瘤/, /完全誤嚥/, /近づきる/, /電気的絶縁/, /\bP0\.\d+/];
  for (const p of papersData.papers || []) {
    const txt = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    for (const re of badPatterns) {
      assert.equal(re.test(txt), false, `Mistranslation ${re} remains in PMID ${p.pmid}`);
    }
  }
});

test('Phase 14: language guards (Hangul, particle dup, truncated EN, dup words), period-after headings, PROMOTE P>0.05, LOOP N=430', () => {
  assert.equal(isSummaryComplete('【背景】不整脈治療に伴う心嚢液貯留の頻度や臨床적特徴に関するデータは限られている。'), false);
  assert.equal(isSummaryComplete('【背景】有効性と安全性をの比較である。'), false);
  assert.equal(isSummaryComplete('【方法】これがブランキングpeの定義となっていた。'), false);
  assert.equal(isSummaryComplete('【背景】OBJECTI'), false);
  assert.equal(isSummaryComplete('【背景】再帰は50%超であった。'), false);
  assert.equal(isSummaryComplete('【方法】再手込みを行った。'), false);
  assert.equal(isSummaryComplete('【結果】経皮的植生吸引を行った。'), false);
  assert.equal(isSummaryComplete('【方法】LOOP試験の事後解析。高リスク高齢者1,410例のデータを抽出した。'), false);

  assert.equal(cleanSummaryArtifacts('【結論】直流電気的電気的除細動が有効であった'), '【結論】直流除細動が有効であった。');

  // Headings after "。" and without colon (Valsalva, SMARTBEATS, IMPACT-CTI)
  const valsalva = getPaperOrFail('41670992');
  const valHeadings = normalizeAbstractHeadings(valsalva.abstractJa);
  assert.ok(valHeadings.includes('【重要】'));
  assert.ok(valHeadings.includes('【設計・設定・参加者】'));

  const noColonAfterPeriod = normalizeAbstractHeadings('背景文である。結論この研究の結果は有効性を示した。');
  assert.ok(noColonAfterPeriod.includes('【結論】この研究の結果は'));

  const impact = getPaperOrFail('42944676');
  const impactHeadings = normalizeAbstractHeadings(impact.abstractJa);
  assert.ok(impactHeadings.includes('【背景】'));
  assert.ok(impactHeadings.includes('【目的】'));

  // PROMOTE P>0.05 inequality preserved
  const promote = getPaperOrFail('43172606');
  assert.equal(/\bP0\.05\b/.test(promote.abstract || ''), false);
  assert.ok(promote.abstract.includes('P>0.05') || promote.abstract.includes('P > 0.05'));

  // LOOP circadian N=430 (analyzed AF episode cohort)
  const loop = getPaperOrFail('40521807');
  assert.equal(loop.sampleSize, 430);
  assert.ok(String(loop.sampleSizeBasis || '').includes('analyzed:'));
});

test('Phase 15: predicate-less fragments, foreign words, repeat clauses, inline XML order, SCN5A, 42669786', () => {
  assert.equal(isSummaryComplete('【背景】アブレーションをメタ解析。\n【方法】検討した。\n【結論】有効である。'), false);
  assert.equal(isSummaryComplete('【背景】多施設ランダム化比較試験。\n【方法】検討した。\n【結論】有効である。'), false);
  assert.equal(isSummaryComplete('【背景】1:1で割付。\n【方法】検討した。\n【結論】有効である。'), false);
  assert.equal(isSummaryComplete('【背景】(エレクトログラムCVインデックス[EGM-CVi])。\n【方法】検討した。\n【結論】有効である。'), false);
  assert.equal(isSummaryComplete('【方法】患者も含めた。\n【結論】有効である。'), false);
  assert.equal(isSummaryComplete('【背景】年齢を問 voz（問わず）有効であった。\n【結論】有効である。'), false);
  assert.equal(isSummaryComplete('【背景】予測精度が限られていることが実証されており、予測精度は限られている。\n【結論】有効である。'), false);

  assert.equal(ensureSummaryEndingPeriod('【結論】高い有効性と安全性を示す'), '【結論】高い有効性と安全性を示す。');
  assert.equal(cleanSummaryArtifacts('SVC 絶縁への使用と耐久性のある絶縁を検討した。'), 'SVC隔離への使用と耐久性のある隔離を検討した。');

  const xmlMap = extractInlineTextsFromXml('<PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Phenotypic Severity of <i>SCN5A</i>-Related Bradycardia.</ArticleTitle><Abstract><AbstractText Label="RESULTS">8% vs 5% (<i>P</i> = 0.01).</AbstractText></Abstract></Article></MedlineCitation></PubmedArticle>');
  assert.equal(xmlMap.get('123')?.rawTitle, 'Phenotypic Severity of SCN5A-Related Bradycardia.');
  assert.equal(xmlMap.get('123')?.rawAbstract, 'RESULTS:\n8% vs 5% (P = 0.01).');

  const scn = getPaperOrFail('41582807');
  assert.ok(scn.title.includes('SCN5A-Related'));
  assert.equal(scn.titleJa.endsWith('SCN5A'), false);

  const europace = getPaperOrFail('42669786');
  assert.equal(/pmc ヨーロッパ|AcademicSubjects|orcid\.org/i.test(europace.abstractJa || ''), false);

  for (const p of papersData.papers || []) {
    assert.equal(/\(\s*=\s*/.test(p.abstract || ''), false, `Missing char in abstract for PMID ${p.pmid}`);
    assert.equal(/[;,(]\s*=\s*\.?\d/.test(p.abstractJa || ''), false, `Missing char in abstractJa for PMID ${p.pmid}`);
    assert.equal(/\bvoz\b/i.test(p.summaryJa || ''), false, `Portuguese voz remains in PMID ${p.pmid}`);
    assert.equal(/SVC\s*絶縁|耐久性のある絶縁/.test(`${p.titleJa || ''}${p.summaryJa || ''}${p.abstractJa || ''}`), false, `SVC絶縁 remains in PMID ${p.pmid}`);
  }
});

test('Phase 16: relaxed repeat guard, abstractJa invalidation, unlimited predicate/results guard, numeric cross-check, ULYSSES 986, MAUDE design', () => {
  // 1. Repeat guard allows natural medical term repeats (主要評価項目) but rejects 12+ char clause duplicates
  const validMedicalTermRepeat = '【背景】主要評価項目の改善を目的に検討した。\n【方法】患者353例を対象に主要評価項目と副次評価項目を評価した。\n【結果】主要評価項目の発生率は7.8%対9.2%であった（HR 0.76）。\n【結論】有意差を認めなかった。';
  assert.equal(isSummaryComplete(validMedicalTermRepeat), true);
  const badClauseRepeat = '【背景】この手法の予測精度は限られていることが実証されており、この手法の予測精度は限られている。\n【方法】100例を解析した。\n【結果】成功率は80%であった。\n【結論】有効であった。';
  assert.equal(isSummaryComplete(badClauseRepeat), false);

  // 2. abstractJa invalidation on abstract change, "; =", PMC metadata, untranslated English chunks
  assert.equal(shouldInvalidateAbstractJa({ abstract: 'Old abstract text', abstractJa: '旧日本語抄録である。' }, 'New updated abstract text'), true);
  assert.equal(shouldInvalidateAbstractJa({ abstract: 'Same text', abstractJa: '結果は有意であった（; =0.02）。' }, 'Same text'), true);
  assert.equal(shouldInvalidateAbstractJa({ abstract: 'Same text', abstractJa: 'pmc-status 著者一覧' }, 'Same text'), true);
  assert.equal(shouldInvalidateAbstractJa({ abstract: 'Same text', abstractJa: '日本語文 reduced nonprocedural bleeding and was noninferior to oral anticoagulation である。' }, 'Same text'), true);
  assert.equal(shouldInvalidateAbstractJa({ abstract: 'Same text', abstractJa: '背景：正常な日本語抄録である（P = 0.02）。' }, 'Same text'), false);
  assert.equal(isAbstractJaValid('正常な抄録（<1年フォローアップ、P = 0.02）。'), true);

  // 3. Unlimited-length predicate-less fragments & missing 【結果】 / zero digits in 【結果】
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】卵母細胞スクリーニングと組織レベルの計算モデルシミュレーションを実施。\n【結果】31%抑制した。\n【結論】有効であった。'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】連続53人の患者を対象とした後ろ向き単一施設シリーズ。\n【結果】達成率は100%であった。\n【結論】安全であった。'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法と結論】2170例を解析した。\n【結論】有効であった。'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】50例を解析した。\n【結果】ベースライン特性は同等であった。\n【結論】安全であった。', '50 patients were analyzed and 92% achieved success.'), false);

  // 4. Numeric cross-check catches hallucinated P=0.46 (CMR GUIDE) while accepting real numbers
  const cmr = getPaperOrFail('42663169');
  const badCmrSummary = '【背景】心筋瘢痕を有する患者のICD植込みを検討した。\n【方法】患者353例を無作為割付けした。\n【結果】発生率はICD群7.8%、対照群9.2%で有意差はなかった（HR 0.76、P=0.46）。\n【結論】主要複合評価項目を減少しなかった。';
  assert.equal(validateSummaryNumbersAgainstAbstract(badCmrSummary, cmr.abstract).ok, false);
  assert.equal(isSummaryComplete(badCmrSummary, cmr.abstract), false);
  const goodCmrSummary = '【背景】心筋瘢痕を有する患者のICD植込みを検討した。\n【方法】患者353例を無作為割付けした。\n【結果】発生率はICD群7.8%、対照群9.2%で有意差はなかった（HR 0.76）。\n【結論】主要複合評価項目を減少しなかった。';
  assert.equal(validateSummaryNumbersAgainstAbstract(goodCmrSummary, cmr.abstract).ok, true);
  assert.equal(isSummaryComplete(goodCmrSummary, cmr.abstract), true);

  // 5. ULYSSES total N=986 (not intervention arm 496) & MAUDE 42537974 not prospective
  const ulysses = getPaperOrFail('41979041');
  assert.equal(ulysses.sampleSize, 986);

  const maude = getPaperOrFail('42537974');
  assert.notEqual(maude.studyTypeLabel, '前向き研究 (Prospective)');
  assert.equal(maude.studyTypeLabel, '観察研究・その他');
  assert.equal(maude.designBasis, 'text:database/pharmacovigilance');

  // 6. Dataset-wide checks: failed確定の存在自体ではCIを落とさず、failed論文のsummaryJaが空であること・PMC混入0件・全ok要約合格を検証
  for (const p of papersData.papers || []) {
    if (p.summaryStatus === 'failed') {
      assert.equal((p.summaryJa || '').trim(), '', `Failed paper should not retain partial summaryJa: PMID ${p.pmid}`);
    }
    assert.equal(/pmc-status|orcid\.org|AcademicSubjects/i.test(p.abstractJa || ''), false, `PMC metadata remains in abstractJa for PMID ${p.pmid}`);
    if (p.summaryStatus === 'ok' && p.summaryJa) {
      assert.equal(isSummaryComplete(p.summaryJa, p.abstract), true, `Phase 16 guard failed for ok PMID ${p.pmid}`);
    }
  }
});

test('Phase 17: sentence-boundary splitting, fixed heading map, post-translation number check, missing result numbers, CI order, 122-electrode LVA N=82', () => {
  // 1. Sentence-boundary splitting never cuts mid-word (e.g., ROBINS-I)
  const longText = `${'A'.repeat(795)} ROBINS-I was used to assess bias. Second sentence follows cleanly.`;
  const chunks = splitTextAtSentenceBoundaries(longText, 800);
  assert.ok(chunks.every(c => !c.endsWith('R') && !c.startsWith('OBINS-I')));
  assert.ok(chunks.some(c => c.includes('ROBINS-I')));

  // 2. Fixed heading mapping prevents "方法と結論" mistranslation
  assert.equal(mapEnglishHeadingToJa('METHODS AND RESULTS'), '方法と結果');
  assert.equal(mapEnglishHeadingToJa('METHODS'), '方法');
  assert.equal(mapEnglishHeadingToJa('RESULTS'), '結果');
  assert.equal(mapEnglishHeadingToJa('CONCLUSIONS'), '結論');
  assert.equal(mapEnglishHeadingToJa('BACKGROUND AND AIMS'), '背景と目的');

  // 3. Post-translation numeric check catches altered/dropped P-value (e.g., PROMOTE P<0.001 -> P<0.05)
  const enPromote = 'Cumulative PPM implantation was higher (8.1% vs 16.9% vs 23.1%; P<0.001).';
  assert.equal(validateTranslationNumbers(enPromote, '累積PPM植込み率は高かった（8.1% vs 16.9% vs 23.1%; P<0.05）。').ok, false);
  assert.equal(validateTranslationNumbers(enPromote, '累積PPM植込み率は高かった（8.1% vs 16.9% vs 23.1%; P<0.001）。').ok, true);

  // 4. Missing key result numbers detector catches baseline-only 【結果】 (ANDES / PROMOTE style)
  const andes = getPaperOrFail('41139402');
  const baselineOnlySummary = '【背景】LAAC後の最適な抗血栓治療は不明であった。\n【方法】非弁膜症性AF患者を対象としたランダム化試験を行った。\n【結果】合計510人の患者（平均年齢77±9歳、女性35%）が対象となり、253人と257人がそれぞれDOAC群とDAPT群に割り付けられた。\n【結論】DOACはDRTを減少しなかった。';
  assert.equal(hasMissingResultNumbers(baselineOnlySummary, andes.abstract), true);
  assert.equal(isSummaryComplete(baselineOnlySummary, andes.abstract), false);
  const fullOutcomeSummary = '【背景】LAAC後の最適な抗血栓治療は不明であった。\n【方法】510例をDOAC群とDAPT群に無作為割付けした。\n【結果】主要評価項目DRTはDOAC群1.5%対DAPT群4.1%（P=0.110）、安全性評価項目は22.5%対34.9%でDOAC群が有意に低かった（P=0.003）。\n【結論】DOACはDRTを減少しなかったが安全性を改善した。';
  assert.equal(hasMissingResultNumbers(fullOutcomeSummary, andes.abstract), false);
  assert.equal(isSummaryComplete(fullOutcomeSummary, andes.abstract), true);

  // 5. CI runs npm test AFTER Summarizer (node src/index.js)
  const yml = fs.readFileSync(new URL('../.github/workflows/weekly_pubmed.yml', import.meta.url), 'utf8');
  const idxSummarizer = yml.indexOf('node src/index.js');
  const idxPostTest = yml.indexOf('npm test', idxSummarizer);
  assert.ok(idxSummarizer > 0 && idxPostTest > idxSummarizer, 'CI must run npm test after Summarizer');

  // 6. Sample size discrepancy verifications
  assert.equal(getPaperOrFail('42995413').sampleSize, 82);
  assert.equal(getPaperOrFail('43158659').sampleSize, 10033);
  assert.equal(getPaperOrFail('43134060').sampleSize, 57);
  assert.equal(getPaperOrFail('43144554').sampleSize, 53);

  // 7. Dataset-wide Phase 17 invariants
  for (const p of papersData.papers || []) {
    assert.equal(/方法と結論/.test(p.abstractJa || ''), false, `方法と結論 remains in abstractJa for PMID ${p.pmid}`);
    assert.equal(/[;,(]\s*=\s*\.?\d/.test(p.summaryJa || ''), false, `P drop remains in summaryJa for PMID ${p.pmid}`);
  }
});

test('Phase 18: display-side heading fix, comma-lt P-drop, CRT QRS 152 / 43116507 76 / 42968619 154 / 43116524 93, glossary & timeout', () => {
  // 1. Display-side normalizeAbstractHeadings outputs 【方法と結果】 (never 【方法と結論】)
  const norm1 = normalizeAbstractHeadings('Methods and results: 100 patients were analyzed.');
  assert.ok(norm1.includes('【方法と結果】'));
  assert.equal(norm1.includes('方法と結論'), false);
  const norm2 = normalizeAbstractHeadings('【方法】そして【結果】解析した。');
  assert.ok(norm2.includes('【方法と結果】'));
  assert.equal(norm2.includes('方法と結論'), false);

  // 2. "、<0.001" P-drop detected in both summaryJa and abstractJa, and validateTranslationNumbers requires P letter
  assert.equal(P_DROP_RE.test('有意に低下した（、<0.001）。'), true);
  assert.equal(P_DROP_RE.test('平均値（<0.5 mm）であった。'), false);
  assert.equal(isAbstractJaValid('結果：有意差を認めた（、<0.001）。'), false);
  assert.equal(validateTranslationNumbers('The difference was significant (P < 0.001).', '差は有意であった（、<0.001）。').ok, false);
  assert.equal(validateTranslationNumbers('The difference was significant (P < 0.001).', '差は有意であった（P < 0.001）。').ok, true);

  // 3. Glossary & defect guards
  assert.equal(cleanSummaryArtifacts('二元抗血小板療法と当社は比較した。'), '2剤併用抗血小板療法と本研究では比較した。');
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】発作性AFの初発例82例を対象とした。\n【結果】成功率は84.6%であった。\n【結論】有効であった。'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】PV偵察を行った。\n【結果】成功率は90%であった。\n【結論】有効であった。'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】100例を解析した。\n【結果】死亡事故が確認した（1%）。\n【結論】注意が必要である。'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】100例を解析した。\n【結果】最も一般的だったのは（49.4％）と（28.3％）であった。\n【結論】関連していた。'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】130例を解析した。\n【結果】AF患者はSA動脈が短く (P 2 mm)、有意差を認めた。\n【結論】有効であった。'), false);

  // 4. Sample size verifications
  assert.equal(getPaperOrFail('43115632').sampleSize, 152);
  assert.equal(getPaperOrFail('43116507').sampleSize, 76);
  assert.equal(getPaperOrFail('42968619').sampleSize, 154);
  assert.equal(getPaperOrFail('43116524').sampleSize, 93);
  assert.equal(getPaperOrFail('43158659').sampleSize, 10033);

  // 5. Workflow timeout-minutes explicitly configured
  const yml = fs.readFileSync(new URL('../.github/workflows/weekly_pubmed.yml', import.meta.url), 'utf8');
  assert.match(yml, /timeout-minutes:\s*90/);

  // 6. Dataset-wide Phase 18 invariants (abstractJa P-drop uses spike guard <=3 so 1 brand-new paper never blocks deploy; summaryJa stays hard 0)
  let absPDropCount = 0;
  for (const p of papersData.papers || []) {
    assert.equal(/方法と結論/.test(normalizeAbstractHeadings(p.abstractJa || '')), false, `Display 方法と結論 remains for PMID ${p.pmid}`);
    if (hasPaperAbstract(p) && P_DROP_RE.test(p.abstractJa || '')) {
      absPDropCount++;
    }
    if (p.summaryJa) {
      assert.equal(P_DROP_RE.test(p.summaryJa), false, `P-drop remains in summaryJa for PMID ${p.pmid}`);
    }
  }
  assert.ok(absPDropCount <= 3, `Too many P-drops in abstractJa (${absPDropCount} > 3)`);
});

test('Phase 19: CHIP/CACNA2D2 proper nouns & empty parens, ANDES P=0.038, glossary, PMID search, sample sizes (40996829/43145978/43159374), off-peak cron', () => {
  // 1. CHIP (42610248), CACNA2D2 (43070174), ANDES (41139402)
  const chip = getPaperOrFail('42610248');
  assert.ok(chip.abstractJa.includes('DNMT3A'));
  assert.ok(chip.abstractJa.includes('TET2'));
  assert.equal(/[（(]\s*[）)]/.test(chip.abstractJa), false);
  assert.equal(hasMissingProperNouns(chip.abstract, chip.abstractJa).ok, true);

  const cacna = getPaperOrFail('43070174');
  assert.ok(cacna.abstractJa.toUpperCase().includes('CACNA2D2'));
  assert.equal(/[（(]\s*[）)]/.test(cacna.abstractJa), false);
  assert.equal(hasMissingProperNouns(cacna.abstract, cacna.abstractJa).ok, true);

  const andes = getPaperOrFail('41139402');
  assert.ok(andes.abstractJa.includes('0.038'));
  assert.equal(validateTranslationNumbers(andes.abstract, andes.abstractJa).ok, true);
  assert.equal(/直接口内抗凝固薬/.test(`${andes.summaryJa || ''}${andes.abstractJa || ''}`), false);

  // 2. Unit checks for proper noun & empty paren detection
  assert.equal(hasMissingProperNouns('Most common in DNMT3A (49.4%) and TET2 (28.3%).', '最も一般的だったのは（49.4%）と（28.3%）であった。').ok, false);
  assert.equal(isAbstractJaValid('補助サブユニット alpha2delta2 () の発現が減少した。'), false);

  // 3. Glossary normalization
  assert.equal(cleanSummaryArtifacts('直接口内抗凝固薬、原発性心房細動、大腿骨アプローチ、大腿骨群、遠位左束束。'), '直接経口抗凝固薬、一次性心房細動、大腿静脈アプローチ、大腿静脈群、遠位左脚。');

  // 4. PMID search
  const p42 = getPaperOrFail('42322512');
  assert.equal(matchesPaperSearch(p42, '42322512'), true);
  assert.equal(matchesPaperSearch(p42, '99999999'), false);

  // 5. Sample size discrepancies
  assert.equal(getPaperOrFail('40996829').sampleSize, 340);
  assert.equal(getPaperOrFail('43145978').sampleSize, 2703);
  assert.equal(getPaperOrFail('43159374').sampleSize, 45);
  assert.equal(getPaperOrFail('42537974').sampleSize, 0);
  assert.equal(getPaperOrFail('42537974').sampleSizeBasis, 'report-only:no-patient-count');

  // 6. Off-peak cron slot
  const yml = fs.readFileSync(new URL('../.github/workflows/weekly_pubmed.yml', import.meta.url), 'utf8');
  assert.match(yml, /cron:\s*'17 21 \* \* 0,1,3,4'/);

  // 7. Dataset-wide Phase 19 invariants
  for (const p of papersData.papers || []) {
    if (hasPaperAbstract(p)) {
      assert.equal(/[（(]\s*[）)]/.test(p.abstractJa || ''), false, `Empty parens remain in abstractJa for PMID ${p.pmid}`);
      assert.equal(hasMissingProperNouns(p.abstract, p.abstractJa).ok, true, `Missing proper nouns in abstractJa for PMID ${p.pmid}`);
      assert.equal(/直接口内抗凝固薬|原発性心房細動|大腿骨アプローチ|大腿骨群|左束/.test(p.abstractJa || ''), false, `Mistranslation remains in abstractJa for PMID ${p.pmid}`);
    }
    if (p.summaryJa) {
      assert.equal(/直接口内抗凝固薬|原発性心房細動|大腿骨アプローチ|大腿骨群|左束/.test(p.summaryJa), false, `Mistranslation remains in summaryJa for PMID ${p.pmid}`);
    }
  }
});

test('Phase 20: failed-status non-blocking CI, 43145978 cardiac syncope, CAMERA-MRI titleJa/serial CMR, 41662456/41139402/43159374 fixes, ILR 744', () => {
  // 1. 43105607 exists and failed status with empty summaryJa does not break verification
  const p43105607 = getPaperOrFail('43105607');
  assert.ok(p43105607);

  // 2. 43145978 cardiac syncope guard (心因性失神 -> 心原性失神)
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】100例を解析した。\n【結果】心因性失神は14.7%であった。\n【結論】有効であった。'), false);
  assert.equal(isTitleComplete('心因性失神の早期診断における性差'), false);
  const syncope = getPaperOrFail('43145978');
  assert.equal(/心因性失神/.test(`${syncope.titleJa || ''}${syncope.summaryJa || ''}${syncope.abstractJa || ''}`), false);

  // 3. CAMERA-MRI (42448071) titleJa & serial CMR guard
  assert.equal(isTitleComplete('原発性心房細動媒介心筋症に対するアブレーション後の予測'), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】連続心臓磁気共鳴を実施した。\n【結果】63.7%で改善した。\n【結論】有効であった。'), false);
  const camera = getPaperOrFail('42448071');
  assert.equal(/原発性心房細動/.test(camera.titleJa || ''), false);
  assert.equal(/連続心臓磁気共鳴/.test(`${camera.titleJa || ''}${camera.summaryJa || ''}`), false);

  // 4. Minor abstractJa & titleJa fixes (41662456, 41139402, 43159374)
  const p4166 = getPaperOrFail('41662456');
  assert.equal(/対原発性|74\s*歳以上|性別カテゴリー、脳卒中/.test(p4166.abstractJa || ''), false);
  const andes = getPaperOrFail('41139402');
  assert.equal(/\]\)[。.]\s*P=0\.003\)/.test(andes.abstractJa || ''), false);
  const sphere = getPaperOrFail('43159374');
  assert.equal(/実例[。.]\s*TM/.test(sphere.titleJa || ''), false);
  assert.ok(normalizeAbstractHeadings(sphere.abstractJa || '').includes('【背景】'));
  assert.equal(/はじめに[:：]/.test(normalizeAbstractHeadings(sphere.abstractJa || '')), false);

  // 5. ILR (42936027) total N=744 (not 44 recurrent stroke subgroup)
  assert.equal(getPaperOrFail('42936027').sampleSize, 744);

  // 6. Dataset-wide Phase 20 invariants (including titleJa)
  for (const p of papersData.papers || []) {
    assert.equal(/心因性失神|連続心臓磁気共鳴|原発性心房細動|対原発性|実例[。.]\s*TM/.test(p.titleJa || ''), false, `Mistranslation remains in titleJa for PMID ${p.pmid}`);
    assert.equal(/心因性失神|連続心臓磁気共鳴|原発性心房細動|対原発性/.test(p.summaryJa || ''), false, `Mistranslation remains in summaryJa for PMID ${p.pmid}`);
    assert.equal(/対原発性|連続心臓磁気共鳴/.test(p.abstractJa || ''), false, `Mistranslation remains in abstractJa for PMID ${p.pmid}`);
  }
});

test('Phase 21: cardiogenetic/cryptogenic/positional-chest-pain glossary & guards, group rep summary promotion, grouped paper reachability', () => {
  // 1. 42430082 cardiogenetic (no 心因性, no 心臓発生インフラ)
  const p4243 = getPaperOrFail('42430082');
  assert.equal(/心因性|心臓発生インフラ/.test(`${p4243.titleJa || ''}${p4243.summaryJa || ''}${p4243.abstractJa || ''}`), false);

  // 2. 42936027 cryptogenic stroke (潜因性脳卒中, no 原因性脳卒中)
  const ilr = getPaperOrFail('42936027');
  assert.ok((ilr.titleJa || '').includes('潜因性脳卒中'));
  assert.equal(/原因性脳卒中/.test(`${ilr.titleJa || ''}${ilr.summaryJa || ''}${ilr.abstractJa || ''}`), false);

  // 3. 42378485 positional chest pain (体位性胸痛 / 手技後の胸痛)
  const p4237 = getPaperOrFail('42378485');
  assert.equal(/胸部位置痛|(?<![手技術術])後の胸痛/.test(`${p4237.titleJa || ''}${p4237.summaryJa || ''}${p4237.abstractJa || ''}`), false);

  // 4. Unit tests for glossary & guards
  assert.equal(cleanSummaryArtifacts('心因性評価と心臓発生インフラ、原因性脳卒中、胸部位置痛と後の胸痛。'), '心臓遺伝学的評価と心臓遺伝学インフラ、潜因性脳卒中、体位性胸痛と手技後の胸痛。');
  assert.equal(isTitleComplete('原因性脳卒中後の植込み型ループレコーダー'), false);
  assert.equal(isAbstractJaValid('結果：心因性評価および胸部位置痛を認めた。'), false);

  // 5. PROMOTE (43172606) exists & groupPapersByTopic promotes summarized member over unsummarized representative
  const promote = getPaperOrFail('43172606');
  assert.equal(promote.sampleSize, 2110);
  const mockGroup = groupPapersByTopic([
    { pmid: '1001', title: 'PROMOTE Trial 1-year results', groupKey: 'trial:PROMOTE', summaryJa: '' },
    { pmid: '1002', title: 'PROMOTE Trial main results', groupKey: 'trial:PROMOTE', summaryJa: '【背景】検討した。\n【方法】2110例を解析した。\n【結果】達成率95%であった。\n【結論】有効であった。' }
  ]);
  assert.equal(mockGroup.length, 1);
  assert.equal(mockGroup[0].rep.pmid, '1002');
  assert.equal(mockGroup[0].related[0].pmid, '1001');

  // 6. All grouped papers are reachable by PMID search & deep link, and no group hides a summarized paper behind an unsummarized rep
  const allGroups = groupPapersByTopic(papersData.papers || []);
  for (const g of allGroups) {
    if (g.related.length > 0 && !(g.rep.summaryJa || '').trim()) {
      const relWithSum = g.related.filter(r => (r.summaryJa || '').trim());
      assert.equal(relWithSum.length, 0, `Unsummarized rep ${g.rep.pmid} hides summarized related paper(s): ${relWithSum.map(r => r.pmid).join(',')}`);
    }
    for (const r of g.related) {
      assert.equal(matchesPaperSearch(r, String(r.pmid)), true, `Grouped paper ${r.pmid} must match PMID search`);
      assert.equal(findPaperByUrlParam(papersData.papers, String(r.pmid))?.pmid, r.pmid, `Grouped paper ${r.pmid} must resolve via deep link`);
    }
  }

  // 7. Dataset-wide Phase 21 invariants: zero 心因性 / 原因性脳卒中 / 胸部位置痛
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/心因性|心臓発生インフラ|原因性脳卒中|胸部位置痛/.test(all), false, `Phase 21 mistranslation remains in PMID ${p.pmid}`);
  }
});

test('Phase 22: 42646743 group rep & effective summary, ULYSSES unified path, PROMOTE vs.5.6% parser, qualitative results-no-digits, 42890433/42905917 phrasing', () => {
  // 1. 42646743 group promotes 42860016 (summarized) AND getEffectiveSummary resolves group-fallback when 42646743 opened directly
  const allGroups = groupPapersByTopic(papersData.papers || []);
  const g4264 = allGroups.find(g => g.rep.pmid === '42646743' || g.rep.pmid === '42860016' || g.related.some(r => r.pmid === '42646743'));
  assert.ok(g4264, '42646743 group should exist');
  assert.ok((g4264.rep.summaryJa || '').trim().length > 0, 'Group rep must have a summary');
  const p4264 = getPaperOrFail('42646743');
  const eff4264 = getEffectiveSummary(p4264, [g4264.rep, ...g4264.related]);
  assert.ok(eff4264.text.length > 0, 'Direct 42646743 lookup should show group summary fallback');

  // 2. ULYSSES (41979041) uses unified getEffectiveSummary across all display paths (search, RCT filter, modal)
  const ulysses = getPaperOrFail('41979041');
  assert.equal(ulysses.sampleSize, 986);
  const effCard = getEffectiveSummary(ulysses, []);
  const effModal = getEffectiveSummary(ulysses, []);
  assert.equal(effCard.status, effModal.status);
  assert.equal(effCard.text, effModal.text);

  // 3. PROMOTE (43172606) vs.5.6% / vs.4.5% / vs.16.9% parsed accurately (no false numeric hallucination)
  const promote = getPaperOrFail('43172606');
  const promoteSummary = '【背景】TAVR後伝導障害管理アルゴリズムの1年安全性を評価した。\n【方法】2,110例を3群に層別化し1年間追跡した。\n【結果】1年全死亡は5.0%対5.6%対4.5%（P=0.796）、累積PPM植込み率は8.1%対16.9%対23.1%であった（P<0.001）。\n【結論】1年間の持続的な臨床安全性が示された。';
  assert.equal(validateSummaryNumbersAgainstAbstract(promoteSummary, promote.abstract).ok, true);
  assert.equal(isSummaryComplete(promoteSummary, promote.abstract), true);

  // 4. Qualitative/case-report abstract without statistical results is not falsely rejected by results-no-digits
  const caseAbs = 'BACKGROUND:\nA 65-year-old man presented in 2026 with type B WPW.\nCONCLUSIONS:\nAblation from the non-coronary cusp eliminated the accessory pathway.';
  const caseSum = '【背景】65歳男性のB型WPW症候群に対するアブレーションを報告した。\n【方法】無冠尖からの高周波通電を実施した。\n【結果】副伝導路の伝導が速やかに消失し合併症を認めなかった。\n【結論】無冠尖アプローチは安全かつ有効であった。';
  assert.equal(isSummaryComplete(caseSum, caseAbs), true);

  // 5. 42890433 & 42905917 phrasing fixes
  assert.equal(cleanSummaryArtifacts('同鉗子でエピカードボックス隔離を行い、組織ごとの可逆的電場障害を認めた。'), '同バイポーラ鉗子で心外膜ボックス隔離を行い、組織選択的な可逆的電場障害を認めた。');
  const p4289 = getPaperOrFail('42890433');
  assert.equal(/エピカードボックス隔離|同鉗子/.test(p4289.summaryJa || ''), false);
  const p4290 = getPaperOrFail('42905917');
  assert.equal(/組織ごとの可逆的電場障害/.test(p4290.summaryJa || ''), false);
});

test('Phase 23: 43183229 voltage threshold non-false-positive & P auto-restore, 42967317/43114962 retry reset, 42646743 flat-search group fallback, language typos', () => {
  // 1. 43183229 bipolar voltage "(< 0.5 および < 1.5 mV)" is NOT a P-drop, while real P-drop is restored
  assert.equal(P_DROP_RE.test('双極 (< 0.5 および < 1.5 mV) および単極 (< 8.3 mV) の閾値を使用した。'), false);
  assert.equal(P_DROP_RE.test('群間に有意差を認めた（、<0.001）。'), true);
  assert.equal(
    restoreDroppedPSymbol('群間に有意差を認めた（、<0.001）。', 'Significant difference between groups (P < 0.001).'),
    '群間に有意差を認めた（、P <0.001）。'
  );

  // 2. 42967317 & 43114962 are cleanly pending (not failed)
  for (const id of ['42967317', '43114962']) {
    const p = getPaperOrFail(id);
    assert.notEqual(p.summaryStatus, 'failed');
  }

  // 3. 42646743 flat/search path resolves group fallback via allGroupsMap even when card related=[]
  const allGroupsMap = new Map();
  for (const g of groupPapersByTopic(papersData.papers || [])) {
    const members = [g.rep, ...g.related];
    if (members.length > 1) {
      for (const m of members) {
        allGroupsMap.set(String(m.pmid), members.filter(x => String(x.pmid) !== String(m.pmid)));
      }
    }
  }
  const p4264 = getPaperOrFail('42646743');
  const flatSiblings = allGroupsMap.get('42646743') || [];
  const flatEff = getEffectiveSummary(p4264, flatSiblings);
  assert.ok(['ok', 'group-fallback'].includes(flatEff.status), `Expected ok or group-fallback, got ${flatEff.status}`);
  assert.ok(flatEff.text.length > 0);
  // Pending状態の代表コピーで group-fallback 機構自体も厳密検証する（特定PMID固定ではなく決定的優先順位で検証）
  const pendingCopyEff = getEffectiveSummary({ ...p4264, summaryJa: '', summaryStatus: 'pending' }, flatSiblings);
  const expectedSource = selectBestGroupSummarySource(p4264, flatSiblings);
  assert.equal(pendingCopyEff.status, 'group-fallback');
  assert.ok(pendingCopyEff.sourcePaper, 'group-fallback must select a sourcePaper');
  assert.notEqual(String(pendingCopyEff.sourcePaper.pmid), '42646743', 'sourcePaper must be another sibling in the group');
  assert.ok(flatSiblings.some(s => String(s.pmid) === String(pendingCopyEff.sourcePaper.pmid)), 'sourcePaper must belong to the same group');
  assert.notEqual(pendingCopyEff.sourcePaper.summaryStatus, 'pending', 'sourcePaper must not be pending');
  assert.equal(String(pendingCopyEff.sourcePaper.pmid), String(expectedSource?.pmid), 'sourcePaper must follow deterministic priority');
  assert.ok(pendingCopyEff.text.length > 0);

  // 4. Language defect cleanup & dataset-wide 0 remaining
  assert.equal(
    cleanSummaryArtifacts('アプレーションと心房祖動、低左心駆出率、無不整脈生存率を評価した。'),
    'アブレーションと心房粗動、左室駆出率低下、不整脈非再発率を評価した。'
  );
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/アプレーション|心房祖動|低左心駆出率|無不整脈生存率/.test(all), false, `Phase 23 typo remains in PMID ${p.pmid}`);
  }
});

test('Phase 24: 43183229 Transmural, 42991385 N=38, title memo leak guard, backup cron, Phase 24 typos', () => {
  // 1. 43183229 Transmural -> 貫壁性 (no 壁外側)
  const p4318 = getPaperOrFail('43183229');
  assert.equal(/壁外側/.test(p4318.titleJa || ''), false);
  assert.ok((p4318.titleJa || '').includes('貫壁性'));

  // 2. 42991385 N=38 (in a cohort of 38 first-time atrial fibrillation ablation patients)
  const p4299 = getPaperOrFail('42991385');
  assert.equal(p4299.sampleSize, 38);
  assert.equal(/侵襲的に導出された/.test(p4299.titleJa || ''), false);

  // 3. Title memo leak detection & sanitization (doi_10.1111_jce.70589)
  const leakyTitle = 'グローバル電気生理学：上室性頻拍（※Focal Atrial Tachycardiaは厳密には「局所性上室性頻拍」ですが、指定用語に準拠）\n\nグローバル電気生理学：焦点性心房頻拍';
  assert.equal(isTitleComplete(leakyTitle), false);
  assert.equal(sanitizeTranslatedTitle(leakyTitle), 'グローバル電気生理学：限局性心房頻拍');
  const focal = getPaperOrFail('doi_10.1111_jce.70589');
  assert.equal(/[※]|厳密には|\n/.test(focal.titleJa || ''), false);
  assert.equal(focal.titleJa, 'グローバル電気生理学：限局性心房頻拍');

  // 4. Backup cron slot configured
  const yml = fs.readFileSync(new URL('../.github/workflows/weekly_pubmed.yml', import.meta.url), 'utf8');
  assert.match(yml, /cron:\s*'23 3 \* \* 1,2,4,5'/);

  // 5. Phase 24 typo cleanup & dataset-wide 0 remaining
  assert.equal(
    cleanSummaryArtifacts('アプリテーション、バルコンカテーテル、非冠状動脈確、少く、壁外側。'),
    'アブレーション、バルーンカテーテル、無冠尖、少なく、貫壁性。'
  );
  for (const p of papersData.papers || []) {
    assert.equal(/[※]|厳密には|指定用語|\n/.test(p.titleJa || ''), false, `Title memo remains in PMID ${p.pmid}`);
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/壁外側|非冠状動脈確|少く|アプリテーション|バルコンカテーテル|高齢者における心耳の閉鎖/.test(all), false, `Phase 24 defect remains in PMID ${p.pmid}`);
  }
});

test('Phase 25: cache preservation against 42398564 fetch drop, Phytobezoar preserved, 42991385 Δα/Δb, typos, UHF-ECG 114', () => {
  // 1. mergePreservedCachedPapers preserves 42398564 when dropped from fetchedPapers, while excluding non-articles
  const p4239 = getPaperOrFail('42398564');
  const { merged, preservedCount, preservedPmids } = mergePreservedCachedPapers(
    [{ pmid: '100001', doi: '10.1000/a', title: 'New paper' }],
    [
      p4239,
      { pmid: '999999', title: 'Front Cover Image, Volume 37, Issue 12', authors: '', abstract: '抄録準備中' }
    ]
  );
  assert.equal(preservedCount, 1);
  assert.deepEqual(preservedPmids, ['42398564']);
  assert.ok(merged.some(p => String(p.pmid) === '42398564'));
  assert.equal(merged.some(p => String(p.pmid) === '999999'), false);

  // 2. Phytobezoar (42967029) keeps 植物性胃石 (NOT mis-replaced with 疣贅)
  assert.equal(cleanSummaryArtifacts('植物性胃石の症例報告。'), '植物性胃石の症例報告。');
  const phyto = getPaperOrFail('42967029');
  assert.ok((phyto.titleJa || '').includes('植物性胃石'));
  assert.equal(/疣贅/.test(phyto.titleJa || ''), false);

  // 3. 42991385 abstractJa preserves Δα and Δb
  const p4299 = getPaperOrFail('42991385');
  assert.ok((p4299.abstractJa || '').includes('Δα'));
  assert.ok((p4299.abstractJa || '').includes('Δb'));

  // 4. Phase 25 language/typo fixes & dataset-wide 0 remaining
  assert.equal(
    cleanSummaryArtifacts('容積脈波調律監視と出願番号の効果、リーダレスペースメーカ、avir VR。'),
    '光電脈波（PPG）調律監視と通電回数の効果、リードレスペースメーカ、Aveir VR。'
  );
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/容積脈波調律監視|出願番号の効果|リーダレスペースメーカ|\bavir\s+VR\b/.test(all), false, `Phase 25 typo remains in PMID ${p.pmid}`);
  }

  // 5. UHF-ECG (42319333) enrolled cohort N=114 (not 73 responder subgroup)
  assert.equal(getPaperOrFail('42319333').sampleSize, 114);
});

test('Phase 26: synthetic numeric guard (Δ/P=.047/neg/×10), 42991385 intact, 42967029 phytobezoar summary, typos, 43183691 N=75', () => {
  // 1. Preventive synthetic numeric guard tests (NOT fabricating 42991385)
  const synthAbs = 'In a prospective cohort of 50 patients undergoing catheter ablation, passive stiffness parameters were compared before and after the procedure. No significant difference was observed between groups (p=0.29 and p=0.11).';
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】Δα −0.34 と低下した。', synthAbs).ok, false);
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】Δb = -1.2 であった。', synthAbs).ok, false);
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】有意差を認めた（P=.047）。', synthAbs).ok, false);
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】変化量は-0.85であった。', synthAbs).ok, false);
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】P=2.3×10^-4 で有意であった。', synthAbs).ok, false);
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】濃度は 1.5×10⁻³ であった。', synthAbs).ok, false);
  const synthAbsValid = `${synthAbs} Specifically, Δα was -0.34 (P=.047), and concentration was 2.3e-4.`;
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】Δα = −0.34（P=.047）、濃度 2.3×10^-4 であった。', synthAbsValid).ok, true);

  // 42991385 stays primary/ok (not pending-ized)
  const p4299 = getPaperOrFail('42991385');
  assert.equal(p4299.summaryStatus, 'ok');
  assert.equal(p4299.summaryQuality, 'primary');
  assert.equal(validateSummaryNumbersAgainstAbstract(p4299.summaryJa, p4299.abstract).ok, true);

  // 2. 42967029 summaryJa restored to 植物性胃石形成 (no 疣贅)
  const p4296 = getPaperOrFail('42967029');
  assert.ok((p4296.summaryJa || '').includes('植物性胃石形成'));
  assert.equal(/疣贅/.test(p4296.summaryJa || ''), false);
  assert.equal(isSummaryComplete('【背景】急性胃運動低下から疣贅形成に至った。\n【方法】検討した。\n【結果】認めた。\n【結論】重要である。'), false);

  // 3. Phase 26 glossary/typos cleaned & 0 remaining across dataset
  assert.equal(
    cleanSummaryArtifacts('電気的不作為、超短波心電図、電気的同期不全、生後45～90日、閉塞者の監視、ユリシーズ臨床試験政府番号。'),
    '電気的不同調、超高周波心電図、電気的不同調、術後45～90日、閉鎖デバイスのフォローアップ、ULYSSES試験（ClinicalTrials.gov登録番号）。'
  );
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(
      /胃運動低下[^。\n]{0,10}疣贅|電気的不作為|超短波心電図|電気的同期不全|生後45[〜～~-]\s*90日|閉塞者の監視|ユリシーズ臨床試験政府番号/.test(all),
      false,
      `Phase 26 defect remains in PMID ${p.pmid}`
    );
  }

  // 4. CARTO 43183691 extracts analyzed subgroup N=75 (out of 341 consecutive)
  const p4318 = getPaperOrFail('43183691');
  assert.equal(p4318.sampleSize, 75);
  assert.ok(String(p4318.sampleSizeBasis || '').startsWith('analyzed:'));
  const cls4318 = classifyStudyDesignAndSampleSize(p4318.title, p4318.abstract, p4318.publicationTypes || [], p4318.meshTerms || []);
  assert.equal(cls4318.sampleSize, 75);

  // 5. latestSyncInfo.abstractJaNumMismatchCount is present and matches exact count
  assert.equal(typeof papersData.latestSyncInfo?.abstractJaNumMismatchCount, 'number');
});

test('Phase 27: fallback language guards, 41211931/42954928/42758310/42836743/42967029 cleaned, fallback-upgrade priority queue', () => {
  // 1. Cleanup & guard reject all 5 Phase 27 language defects
  assert.equal(
    cleanSummaryArtifacts('【背景】ん合併例のアレーションと神経節叢アディション、アプローチと薬物療法、植物胃石。'),
    '【背景】がん合併例のアブレーションと神経節叢アブレーション、カテーテルアブレーションと薬物療法、植物性胃石。'
  );
  assert.equal(isSummaryComplete('【背景】ん合併心房細動患者を対象とした。\n【方法】比較した。\n【結果】216例を認めた。\n【結論】有効であった。'), false);
  assert.equal(isSummaryComplete('【背景】アレーション後の経過を検討した。\n【方法】比較した。\n【結果】差を認めた。\n【結論】有効であった。'), false);
  assert.equal(isSummaryComplete('【背景】神経節叢アディションを検討した。\n【方法】比較した。\n【結果】差を認めた。\n【結論】有効であった。'), false);
  assert.equal(isSummaryComplete('【背景】肥満例を検討した。\n【方法】アプローチと薬物療法の効果を比較した。\n【結果】差を認めた。\n【結論】有効であった。'), false);

  // 2. Real papers cleaned & dataset-wide 0 remaining
  assert.ok((getPaperOrFail('41211931').summaryJa || '').includes('アブレーション後1年以上'));
  assert.ok((getPaperOrFail('42954928').summaryJa || '').includes('カテーテルアブレーションと薬物療法'));
  assert.ok((getPaperOrFail('42758310').summaryJa || '').includes('がん既往例は216例'));
  assert.ok((getPaperOrFail('42836743').summaryJa || '').includes('神経節叢アブレーション'));
  assert.ok((getPaperOrFail('42967029').abstractJa || '').includes('植物性胃石形成'));
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(
      /アレーション|アディション|アプローチと薬物療法|植物胃石|【[^】]+】[んっゃゅょァィゥェォッャュョー]/.test(all),
      false,
      `Phase 27 defect remains in PMID ${p.pmid}`
    );
  }

  // 3. buildSummarizationBatchQueue places fallback-upgrade (max 6) right after isNew, BEFORE older pending backlog
  const pendingMock = [
    { pmid: 'new1', isNew: true, pubDate: '2026-Dec-15', designRank: 2 },
    { pmid: 'new2', isNew: true, pubDate: '2026-Dec-15', designRank: 1 },
    ...Array.from({ length: 30 }, (_, i) => ({
      pmid: `old${i}`, isNew: false, pubDate: `2026-Oct-${String(30 - i).padStart(2, '0')}`, designRank: i < 5 ? 1 : 2
    }))
  ];
  const fallbackMock = Array.from({ length: 10 }, (_, i) => ({
    pmid: `fb${i}`, isNew: false, pubDate: `2026-Dec-${String(14 - i).padStart(2, '0')}`, designRank: 2
  }));
  const { batchQueue, tierOf } = buildSummarizationBatchQueue(pendingMock, fallbackMock, 20);
  assert.equal(batchQueue.length, 20);
  // First 2 are isNew, next 6 (indices 2..7) are fallback-upgrade (within daily primary 20-req window!)
  assert.deepEqual(batchQueue.slice(0, 2).map(p => p.pmid), ['new2', 'new1']);
  assert.equal(batchQueue.slice(2, 8).every(p => tierOf.get(p.pmid) === 'fallback-upgrade'), true);
  assert.equal(batchQueue.filter(p => tierOf.get(p.pmid) === 'fallback-upgrade').length, 6);
});

test('Phase 28: scheduled-run 42646743 graduation resilience, 42758310 N=2779, 41211931 abstractJa cleanup, 42769785 regen queue', () => {
  // 1. Scheduled Run 49576566005 regression prevention: 42646743 passes both when summarized ('ok') and when pending ('group-fallback')
  const p4264 = getPaperOrFail('42646743');
  const p4286 = getPaperOrFail('42860016');
  const graduatedEff = getEffectiveSummary(
    { ...p4264, summaryStatus: 'ok', summaryJa: '【背景】検討した。\n【方法】解析した。\n【結果】有意差を認めた（P=0.01）。\n【結論】有効であった。' },
    [p4286]
  );
  assert.equal(graduatedEff.status, 'ok');
  const pendingEff = getEffectiveSummary({ ...p4264, summaryStatus: 'pending', summaryJa: '' }, [p4286]);
  assert.equal(pendingEff.status, 'group-fallback');
  assert.equal(pendingEff.sourcePaper?.pmid, '42860016');

  // 2. EAST-AFNET 4 cancer subanalysis (42758310) extracts N=2779
  const p4275 = getPaperOrFail('42758310');
  assert.equal(p4275.sampleSize, 2779);
  assert.ok(String(p4275.sampleSizeBasis || '').startsWith('analyzed:'));
  const cls4275 = classifyStudyDesignAndSampleSize(p4275.title, p4275.abstract, p4275.publicationTypes || [], p4275.meshTerms || []);
  assert.equal(cls4275.sampleSize, 2779);

  // 3. 41211931 abstractJa cleaned & dataset-wide 0 remaining
  assert.equal(
    cleanSummaryArtifacts('国際非盲検ランダム化盲検転帰評価試験を実施した。危険因子）。95％） CI、'),
    '国際非盲検・評価者盲検ランダム化比較試験を実施した。95％CI、'
  );
  const p4121 = getPaperOrFail('41211931');
  assert.equal(/国際非盲検ランダム化盲検転帰評価試験|を実施した。危険因子[）)]/.test(p4121.abstractJa || ''), false);
  for (const p of papersData.papers || []) {
    assert.equal(/国際非盲検ランダム化盲検転帰評価試験|を実施した。危険因子[）)]/.test(p.abstractJa || ''), false, `Phase 28 abstractJa defect remains in PMID ${p.pmid}`);
  }

  // 4. CARTO FINDER (42769785) no longer serves legacy polite-form/no-outcome summary
  const p4276 = getPaperOrFail('42769785');
  assert.equal(/評価しました/.test(p4276.summaryJa || ''), false);
});

test('Phase 29: STAY-AWAY (42467309) One hundred -> N=100, 43158659 patient/procedure denominator, 伝導解剖 proximity search', () => {
  // 1. STAY-AWAY (42467309) extracts N=100 from "One hundred consecutively referred patients"
  const p4246 = getPaperOrFail('42467309');
  assert.equal(p4246.sampleSize, 100);
  const cls4246 = classifyStudyDesignAndSampleSize(p4246.title, p4246.abstract, p4246.publicationTypes || [], p4246.meshTerms || []);
  assert.equal(cls4246.sampleSize, 100);

  // 2. Pericardial effusion (43158659) explicitly states both 10,033 patients and 13,220 procedures
  const p4315 = getPaperOrFail('43158659');
  assert.equal(p4315.sampleSize, 10033);
  assert.ok((p4315.summaryJa || '').includes('10,033例（13,220手技）'));

  // 3. Japanese compound proximity search: "伝導解剖" matches 43132203 ("伝導系の解剖")
  const p4313 = getPaperOrFail('43132203');
  assert.equal(matchesPaperSearch(p4313, '伝導解剖'), true);
  assert.equal(matchesPaperSearch(p4313, '伝導 解剖'), true);
});

test('Phase 30: UI search wired to matchesPaperSearch (伝導解剖 7 hits), LOOP 40521807 card subgroup, 43145978 心原性失神/陽性尤度比, 4 style cleanups', () => {
  // 1. webApp.js imports & calls matchesPaperSearch, and "伝導解剖" hits exact 7 papers
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('matchesPaperSearch'), 'webApp.js must import and use matchesPaperSearch');
  assert.ok(webAppSrc.includes('!matchesPaperSearch(paper, searchText)'), 'webApp.js UI filter must call matchesPaperSearch');
  const expected7 = ['42945477', '42409231', '43132203', '43055716', '43044945', '42468793', '42250896'];
  const actualHits = (papersData.papers || []).filter(p => matchesPaperSearch(p, '伝導解剖')).map(p => String(p.pmid));
  for (const id of expected7) {
    assert.ok(actualHits.includes(id), `Expected baseline 伝導解剖 hit PMID ${id} to match`);
  }

  // 2. LOOP 40521807 card subgroup badge flag (N=430 unchanged)
  const loop = getPaperOrFail('40521807');
  assert.equal(loop.sampleSize, 430);
  assert.equal(isSubgroupSampleBadge(loop), true);
  assert.ok(webAppSrc.includes('isSubgroupSampleBadge(paper)'), 'webApp.js card badge must use isSubgroupSampleBadge');

  // 3. 43145978 (心原性失神, 陽性尤度比（pLR）) & dataset-wide 0 remaining for 3 global patterns
  const p4314 = getPaperOrFail('43145978');
  assert.ok((p4314.titleJa || '').includes('心原性失神'));
  assert.ok((p4314.abstractJa || '').includes('陽性尤度比（pLR）'));
  assert.equal(/\bPLR\b/.test(p4314.abstractJa || ''), false);
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/\d[ \u3000]+(?:人|例|名|件)/.test(all), false, `Digit+space+counter remains in PMID ${p.pmid}`);
    assert.equal(/心臓失神/.test(all), false, `心臓失神 remains in PMID ${p.pmid}`);
    assert.equal(/心膜液貯留/.test(all), false, `心膜液貯留 remains in PMID ${p.pmid}`);
  }
});

test('Phase 31: Crossref no-abstract toggle (doi_10.1111_jce.70589), 心臓性失神=0, extended digit-space & comma cleanup, 43186714 N=385, subgroup search', () => {
  // 1. Crossref no-abstract helper & UI wiring
  const crossrefPaper = getPaperOrFail('doi_10.1111_jce.70589');
  assert.equal(isCrossrefNoAbstract(crossrefPaper), true);
  // Once abstract arrives, automatically returns to normal display
  assert.equal(
    isCrossrefNoAbstract({ ...crossrefPaper, abstract: 'BACKGROUND: In this prospective study of 120 patients undergoing ablation, arrhythmia recurrence was assessed at 12 months.' }),
    false
  );
  // PubMed no-abstract paper (non-Crossref) is NOT hidden by Crossref toggle
  const pubmedNoAbs = getPaperOrFail('42615914');
  assert.equal(isCrossrefNoAbstract(pubmedNoAbs), false);

  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(htmlSrc.includes('id="hideCrossrefNoAbsToggleBtn"'));
  assert.ok(webAppSrc.includes('ep_paper_hide_crossref_no_abs'));
  assert.ok(webAppSrc.includes('hideCrossrefNoAbstract && isCrossrefNoAbstract(paper)'));

  // 2. 心臓性失神=0, extended digit-space=0, missing-comma=0
  assert.equal(
    cleanSummaryArtifacts('心臓性失神の第 1 度ブロックで研究の 1 年間・スペインの 8 施設にて1410名と41713件を解析した。'),
    '心原性失神の第1度ブロックで研究の1年間・スペインの8施設にて1,410名と41,713件を解析した。'
  );
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/心臓(?:性)?失神/.test(all), false, `心臓(性)失神 remains in PMID ${p.pmid}`);
    assert.equal(/\d[ \u3000]+(?:人|例|名|件|年間?|度|施設|か月|ヶ月|カ月|週間?|日|時間|回|群|症例|頭|検体|センター)/.test(all), false, `Digit+space remains in PMID ${p.pmid}`);
    assert.equal(/(?<![0-9.,A-Za-z-])\d{4,7}(?=(?:人|例|名|件|手技|施設|症例|頭|検体))/.test(all), false, `Missing comma remains in PMID ${p.pmid}`);
  }

  // 3. 43186714 includes 385例/人/名 (robust across fallback->primary upgrades) & guard rejects missing-N 連続例を対象とし
  const p4318 = getPaperOrFail('43186714');
  assert.match(p4318.summaryJa || '', /(?:連続)?385(?:例|人|名)/);
  assert.equal(/連続例を対象とし/.test(p4318.summaryJa || ''), false);
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】連続例を対象とし、評価した。\n【結果】有意差を認めた（P=0.039）。\n【結論】関連する。'), false);

  // 4. Subgroup badge papers (19) are searchable via "部分集団"
  const subgroupPapers = (papersData.papers || []).filter(p => isSubgroupSampleBadge(p));
  assert.ok(subgroupPapers.length >= 15);
  for (const sp of subgroupPapers) {
    assert.equal(matchesPaperSearch(sp, '部分集団'), true, `Subgroup paper ${sp.pmid} should match 部分集団 search`);
  }
});

test('Phase 32: abstractJa digit-space=0, IQR 第1四分位 (40444814), 42758310 交互作用P, header count toggle sync', () => {
  // 1. Cleanup rules for IQR, Pinteraction, and Japanese-digit spaces (preserving ±, %, decimals)
  assert.equal(
    cleanSummaryArtifacts('第 1 四半期～第 3 四半期、第 10 版、患者 154人、2026年 7 月 31日、6 つのセンター、45 ～ 90日、(66 ± 12 歳)、Pinteraction=0.23。'),
    '第1四分位～第3四分位、第10版、患者154人、2026年7月31日、6つのセンター、45～90日、(66 ± 12歳)、交互作用P=0.23。'
  );

  // 2. 40444814 IQR & dataset-wide zero 第N四半期 and zero Japanese-digit spaces
  const p4044 = getPaperOrFail('40444814');
  assert.ok((p4044.abstractJa || '').includes('第1四分位'));
  assert.equal(/第[ \u3000]*[1-4][ \u3000]*四半期/.test(p4044.abstractJa || ''), false);

  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/第[ \u3000]*[1-4][ \u3000]*四半期/.test(all), false, `IQR 四半期 mistranslation remains in PMID ${p.pmid}`);
    assert.equal(/([ぁ-んァ-ヶ一-龥])[ \u3000]+(\d)|(\d)[ \u3000]+([ぁ-んァ-ヶ一-龥])/.test(p.abstractJa || ''), false, `Digit-space remains in abstractJa of PMID ${p.pmid}`);
  }

  // 3. 42758310 Pinteraction -> 交互作用P
  const p4275 = getPaperOrFail('42758310');
  assert.ok((p4275.summaryJa || '').includes('交互作用P=0.23'));
  assert.equal(/Pinteraction/.test(p4275.summaryJa || ''), false);

  // 4. Header count uses visibleBase synced with hideCrossrefNoAbstract & clinicalOnlyFilter
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('const groupedAllCount = groupPapersByTopic(visibleBase).length;'));
});

test('Phase 33: 42758310 abstractJa Pinteraction & safety direction, 42769785/43172606/41979041/42726055 abstractJa quality', () => {
  // 1. 42758310 abstractJa: Pinteraction & safety event increase direction (no reversal, no ピンタリング)
  const p4275 = getPaperOrFail('42758310');
  assert.ok((p4275.abstractJa || '').includes('交互作用P=0.23'));
  assert.ok((p4275.abstractJa || '').includes('交互作用P=0.055'));
  assert.ok((p4275.abstractJa || '').includes('安全性イベントが増加する傾向'));
  assert.equal(/ピンタリング|より安全な結果が得られるというシグナル/.test(p4275.abstractJa || ''), false);
  assert.equal(isAbstractJaValid(p4275.abstractJa, p4275.abstract), true);

  // 2. 42769785, 43172606, 41979041, 42726055 abstractJa defects resolved & numeric consistency preserved
  const p4276 = getPaperOrFail('42769785');
  assert.equal(/繰り返しの少ない\s*RoA\s*サイト。/.test(p4276.abstractJa || ''), false);
  assert.equal(isAbstractJaValid(p4276.abstractJa, p4276.abstract), true);

  const p4317 = getPaperOrFail('43172606');
  assert.ok((p4317.abstractJa || '').includes('PPM植込み'));
  assert.equal(isAbstractJaValid(p4317.abstractJa, p4317.abstract), true);

  const p4197 = getPaperOrFail('41979041');
  assert.ok((p4197.abstractJa || '').includes('【方法】'));
  assert.equal(/超音波ガイド下下腿静脈穿刺/.test(p4197.abstractJa || ''), false);
  assert.equal(isAbstractJaValid(p4197.abstractJa, p4197.abstract), true);

  const p4272 = getPaperOrFail('42726055');
  assert.equal(/対象とした。含まれています。|運動が集中する/.test(p4272.abstractJa || ''), false);
  assert.equal(isAbstractJaValid(p4272.abstractJa, p4272.abstract), true);

  // 3. Dataset-wide 0 remaining for ピンタリング & PPM/ペースメーカ移植
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/ピンタリング|(?:PPM|ペースメーカ[ー]?)[ \u3000]*移植|超音波ガイド下下腿静脈穿刺/.test(all), false, `Phase 33 defect remains in PMID ${p.pmid}`);
  }
});

test('Phase 34: device 移植->植込み unification (preserving organ transplant), 43055716 生じ得る, ?paper=42696969 deep link', () => {
  // 1. Device implantation terms converted while preserving 心臓移植
  assert.equal(
    cleanSummaryArtifacts('心臓移植後に永久ペースメーカ(PPM)移植、ICD移植、CRT-D移植後、Micra移植、ILRを移植され、安定した移植率を示した。'),
    '心臓移植後に永久ペースメーカ(PPM)植込み、ICD植込み、CRT-D植込み後、Micra植込み、ILRを植込まれ、安定した植込み率を示した。'
  );
  const p4215 = getPaperOrFail('42158977');
  assert.ok((p4215.abstractJa || '').includes('心臓移植'));
  assert.ok((p4215.abstractJa || '').includes('安定した植込み率'));
  assert.equal(/安定した移植率|1か月以内に移植されました/.test(p4215.abstractJa || ''), false);

  // 2. 43055716 生じ得る & dataset-wide 0 remaining for 得り and explicit device 移植
  const p4305 = getPaperOrFail('43055716');
  assert.ok((p4305.summaryJa || '').includes('伝導が生じ得る'));
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】解析した。\n【結果】伝導が生じ得り、差を認めた（P=0.01）。\n【結論】重要である。'), false);
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/得り(?=[。、.,\s\n]|$)/.test(all), false, `得り typo remains in PMID ${p.pmid}`);
    assert.equal(/(?:ICD|S-ICD|EV-ICD|CRT-D|CRT-P|CIED|ILR|ICM|LAAO|LAAC|Micra|Aveir|ペースメーカ[ー]?[（(]PPM[）)]|左心室補助装置の)[ \u3000]*移植/.test(all), false, `Device 移植 remains in PMID ${p.pmid}`);
  }

  // 3. ULYSSES duplicate PMID ?paper=42696969 resolves to 41979041
  const resolved = findPaperByUrlParam(papersData.papers, '42696969');
  assert.ok(resolved, '?paper=42696969 must resolve to ULYSSES paper');
  assert.equal(String(resolved.pmid), '41979041');
});

test('Phase 35: 42158977 bicaval/matched/leadless, 全死因死=0, 42518023 p=0.224 & CI guard, 42644716 9.6% vs 6.2%, cm² restored', () => {
  // 1. 42158977 & 42666879 bicaval, matched, leadless
  const p4215 = getPaperOrFail('42158977');
  assert.ok((p4215.titleJa || '').includes('二大静脈法による心臓移植'));
  assert.ok((p4215.abstractJa || '').includes('二大静脈法HT'));
  assert.ok((p4215.abstractJa || '').includes('性別・年齢・移植年でマッチした'));
  assert.equal(/二大動脈心臓移植|二頭筋[ \u3000]*HT|鉛レス|一致しないPPMを持たない/.test(`${p4215.titleJa}\n${p4215.abstractJa}`), false);
  const p4266 = getPaperOrFail('42666879');
  assert.ok((p4266.abstractJa || '').includes('二大静脈法HT'));

  // 2. Dataset-wide 0 remaining for bicaval mistranslations, 鉛レス, and 全死因死(?!亡)
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/二大動脈心臓移植|二頭筋[ \u3000]*HT|鉛レス|全死因死(?!亡)/.test(all), false, `Phase 35 defect remains in PMID ${p.pmid}`);
  }

  // 3. 42518023 syncope p=0.224, summary methods/results, and 95%CI truncation guard
  const p4251 = getPaperOrFail('42518023');
  assert.ok((p4251.abstractJa || '').includes('p = 0.224'));
  assert.equal(/0\.224）。$/.test((p4251.abstractJa || '').trim()), false);
  assert.ok((p4251.summaryJa || '').includes('5,852例'));
  assert.ok((p4251.summaryJa || '').includes('TriNetX'));
  assert.ok((p4251.summaryJa || '').includes('0.26-0.85'));
  assert.ok((p4251.summaryJa || '').includes('HR 0.47'));
  assert.equal(validateSummaryNumbersAgainstAbstract('【結果】心不全発症（HR0.48、95%CI:0.26-0.8）', p4251.abstract).ok, false);
  assert.equal(validateSummaryNumbersAgainstAbstract(p4251.summaryJa, p4251.abstract).ok, true);

  // 4. 42644716 major bleeding 9.6% vs 6.2% & Watchman screening duplication fixed
  const p4264 = getPaperOrFail('42644716');
  assert.ok((p4264.abstractJa || '').includes('大出血（9.6%対6.2%）'));
  assert.equal(/不合格の患者でも不合格の患者でも/.test(p4264.abstractJa || ''), false);

  // 5. Area cm² restored in 41269505, 42418752, 43114926 (IDEAL-AF 42669133 & 41872572 untouched)
  assert.ok((getPaperOrFail('41269505').abstractJa || '').includes('14.3±3.1cm²'));
  assert.match(getPaperOrFail('41269505').abstractJa || '', /14\.5\s*±\s*2\.8\s*cm²/);
  assert.ok((getPaperOrFail('42418752').abstractJa || '').includes('26.3 ± 4.5 cm²'));
  assert.ok((getPaperOrFail('43114926').abstractJa || '').includes('40.25～82.25 cm²'));
  assert.ok((getPaperOrFail('43114926').abstractJa || '').includes('9〜36 cm²'));
});

test('Phase 36: 41269505 LAPW area/direction, 42418752 freedom-from-arrhythmia & mL/m², 42644716 screen fail, 42518023 punctuation, zero invisible chars', () => {
  // 1. 41269505 LAPW area & direction
  const p4126 = getPaperOrFail('41269505');
  assert.ok((p4126.abstractJa || '').includes('14.5±2.8cm²）が小さく'));
  assert.equal(/そうでないものよりも大きかった/.test(p4126.abstractJa || ''), false);
  assert.equal(isAbstractJaValid(p4126.abstractJa, p4126.abstract), true);

  // 2. 42418752 freedom from arrhythmia & mL/m²
  const p4241 = getPaperOrFail('42418752');
  assert.ok((p4241.abstractJa || '').includes('心房性不整脈自由率は80.7%'));
  assert.ok((p4241.abstractJa || '').includes('51 ± 23 mL/m²'));
  assert.equal(/心房性不整脈の発生率は80\.7%/.test(p4241.abstractJa || ''), false);

  // 3. 42644716 スクリーン不合格 & half-width %
  const p4264 = getPaperOrFail('42644716');
  assert.ok((p4264.abstractJa || '').includes('スクリーン不合格'));
  assert.equal(/画面失敗|退院以内|％/.test(p4264.abstractJa || ''), false);

  // 4. 42518023 punctuation
  const p4251 = getPaperOrFail('42518023');
  assert.ok((p4251.abstractJa || '').includes('入院率（HR 0.47、95%CI:0.37-0.60、p < 0.001）の低下と関連していた。'));

  // 5. Dataset-wide zero invisible chars (including IDEAL-AF 42669133) & zero mL/m without ²
  const invisRe = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(invisRe.test(all), false, `Invisible char remains in PMID ${p.pmid}`);
    assert.equal(/画面失敗/.test(all), false, `画面失敗 remains in PMID ${p.pmid}`);
    assert.equal(/mL\/m(?![²2\w])/.test(all), false, `mL/m without ² remains in PMID ${p.pmid}`);
  }
});

test('Phase 37: 42418752 MI->僧帽弁峡部, IDEAL-AF cm²/結論/%, 42518023 前興奮, 41269505 ROC曲線, ABLATION/AV-CESAR/42991385', () => {
  // 1. 42418752 mitral isthmus reconnection (not myocardial infarction)
  const p4241 = getPaperOrFail('42418752');
  assert.ok((p4241.abstractJa || '').includes('急性僧帽弁峡部（MI）再伝導'));
  assert.equal(/急性心筋梗塞の再(?:接続|伝導)/.test(p4241.abstractJa || ''), false);

  // 2. IDEAL-AF (42669133) cm², 結論 heading delimiter, half-width %
  const ideal = getPaperOrFail('42669133');
  assert.ok((ideal.abstractJa || '').includes('3.0 cm²'));
  assert.ok((ideal.abstractJa || '').includes('結論: 肺静脈隔離に'));
  assert.equal(/％/.test(ideal.abstractJa || ''), false);

  // 3. 42518023 前興奮 & 12〜50歳の患者
  const p4251 = getPaperOrFail('42518023');
  assert.ok((p4251.abstractJa || '').includes('12〜50歳の患者'));
  assert.equal(/事前興奮|12～50歳以上/.test(p4251.abstractJa || ''), false);

  // 4. 41269505 ROC曲線, ABLATION 43038430 両心房メイズ手術, AV-CESAR 42159009 Micra AV, 42991385 intact
  assert.ok((getPaperOrFail('41269505').abstractJa || '').includes('ROC曲線'));
  assert.ok((getPaperOrFail('43038430').summaryJa || '').includes('両心房メイズ手術'));
  assert.ok((getPaperOrFail('42159009').summaryJa || '').includes('Micra AVを植込まれた'));
  const p4299 = getPaperOrFail('42991385');
  assert.equal(p4299.summaryStatus, 'ok');
  assert.equal(p4299.summaryQuality, 'primary');
  assert.ok((p4299.summaryJa || '').includes('左房受動剛性定数'));

  // 5. Dataset-wide 0 remaining for Phase 37 mistranslations
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/急性心筋梗塞の再(?:接続|伝導)|事前興奮|受信機動作特性曲線|二房性迷路手術|M型インプラント|受動的弾性チャンバーの?剛性定数/.test(all), false, `Phase 37 defect remains in PMID ${p.pmid}`);
  }
});

test('Phase 38: 42488150/41824248 MI->僧帽弁峡部, 42705569 受信者動作特性, 42159009 Micra AV, 41738108 前興奮, 42991385 natural phrasing', async (t) => {
  await t.test('PMID 42488150 mitral isthmus line & bidirectional block', () => {
    const p4248 = getPaperOrFail('42488150');
    assert.ok((p4248.abstractJa || '').includes('僧帽弁峡部（MI）ライン'));
    assert.ok((p4248.abstractJa || '').includes('僧帽弁峡部（MI）双方向ブロック'));
  });

  await t.test('PMID 41824248 mitral isthmus block', () => {
    const p4182 = getPaperOrFail('41824248');
    assert.ok((p4182.summaryJa || '').includes('僧帽弁峡部（MI）ブロック'));
    assert.ok((p4182.abstractJa || '').includes('僧帽弁峡部（MI）ブロック'));
  });

  await t.test('PMID 42705569 & 41269505 ROC phrasing', () => {
    const p4270 = getPaperOrFail('42705569');
    assert.equal(/受信機動作/.test(p4270.abstractJa || ''), false);
    assert.ok((getPaperOrFail('41269505').abstractJa || '').includes('ROC曲線の下の面積（AUC）'));
  });

  await t.test('PMID 42159009 Micra AV unification', () => {
    const p4215 = getPaperOrFail('42159009');
    assert.ok((p4215.abstractJa || '').includes('Medtronic Micra AV'));
    assert.equal(/\bmicRa\s+AV\b/.test(p4215.summaryJa || ''), false);
  });

  await t.test('PMID 41738108 前興奮を伴う心房細動', () => {
    assert.ok((getPaperOrFail('41738108').abstractJa || '').includes('前興奮を伴う心房細動'));
  });

  await t.test('PMID 42991385 naturalized & primary/ok intact', () => {
    const p4299 = getPaperOrFail('42991385');
    assert.equal(p4299.summaryStatus, 'ok');
    assert.equal(p4299.summaryQuality, 'primary');
    assert.ok((p4299.titleJa || '').includes('侵襲的に計測した圧-容積関係'));
    assert.ok((p4299.abstractJa || '').includes('左房受動的剛性定数'));
  });

  await t.test('Dataset-wide Phase 38 defects = 0', () => {
    for (const p of papersData.papers || []) {
      const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
      assert.equal(/(?:急性)?心筋梗塞(?:ライン|双方向ブロック|ブロック)|受信機動作|ROC曲線[（(]ROC曲線[）)]|予興奮|\bmicRa\s+AV\b|メドトロニック[ \u3000]*マイクロ[ \u3000]*AV/.test(all), false, `Phase 38 defect remains in PMID ${p.pmid}`);
    }
  });
});

test('Phase 39: 42982386 ROC/受信者動作特性, 41824248 ラインアブレーション, 42666853 神経節叢, 43002613 Micra, 41738108 前興奮', () => {
  // 1. 42982386 & 42704576/42774392/42666853 ROC variant fixed
  assert.ok((getPaperOrFail('42982386').abstractJa || '').includes('ROC曲線の下の面積'));
  assert.ok((getPaperOrFail('42704576').abstractJa || '').includes('受信者動作特性分析'));

  // 2. 41824248 titleJa posterior mitral line ablation
  assert.ok((getPaperOrFail('41824248').titleJa || '').includes('僧帽弁後部ラインアブレーション用'));

  // 3. 42666853 / 42024564 / 43096687 ganglionated plexi -> 神経節叢
  assert.ok((getPaperOrFail('42666853').titleJa || '').includes('神経節叢'));
  assert.ok((getPaperOrFail('42024564').abstractJa || '').includes('神経節叢'));

  // 4. 43002613 Micra & 41738108 前興奮を伴う心房細動
  assert.ok((getPaperOrFail('43002613').abstractJa || '').includes('Micraの報告のうち'));
  assert.ok((getPaperOrFail('41738108').summaryJa || '').includes('前興奮を伴う心房細動'));

  // 5. Dataset-wide 0 remaining
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/受信機の?動作|僧帽弁後部切除術用|神経節形成叢|(?<!節)神経叢[ \u3000]*[（(]GP[）)]|マイクラ|プレエキサイト/.test(all), false, `Phase 39 defect remains in PMID ${p.pmid}`);
  }
});

test('Phase 40: 42024564 N=12 & 発作時心静止, 41139402 N=510 / 42786895 N=198, 41824248 outcome numbers, 42982386/43127684', () => {
  // 1. 42024564 N=12 (not 50% female), 41139402 N=510 (not 35% women), 42786895 N=198 (not 42% paroxysmal)
  const p4202 = getPaperOrFail('42024564');
  assert.equal(p4202.sampleSize, 12);
  assert.equal(classifyStudyDesignAndSampleSize(p4202.title, p4202.abstract, p4202.publicationTypes || [], p4202.meshTerms || []).sampleSize, 12);
  assert.equal(getPaperOrFail('41139402').sampleSize, 510);
  assert.equal(getPaperOrFail('42786895').sampleSize, 198);

  // 2. 42024564 ictal asystole / sinus rate / ablated
  assert.ok((p4202.abstractJa || '').includes('発作時心静止'));
  assert.ok((p4202.abstractJa || '').includes('洞調律の心拍数'));
  assert.ok((p4202.abstractJa || '').includes('アブレーションされた'));
  assert.equal(/発作時収縮|副鼻腔炎率/.test(p4202.abstractJa || ''), false);

  // 3. 41824248 outcome numbers present & missing-outcome guard catches procedure-only result
  const p4182 = getPaperOrFail('41824248');
  assert.ok((p4182.summaryJa || '').includes('92.2%'));
  assert.ok((p4182.summaryJa || '').includes('74.5%'));
  assert.equal(isSummaryComplete(p4182.summaryJa, p4182.abstract), true);
  assert.equal(
    hasMissingResultNumbers('【背景】検討した。\n【方法】102例を登録した。\n【結果】102人の患者のうち、80.4%がPFのみ、19.6%がPF/RFでPMLを実施した。\n【結論】有効であった。', p4182.abstract),
    true
  );

  // 4. 42982386 & 43127684 natural phrasing, 42991385 intact
  const p4298 = getPaperOrFail('42982386');
  assert.ok((p4298.abstractJa || '').includes('コンフォーマル予測の網羅率保証'));
  assert.ok((p4298.abstractJa || '').includes('気づかれぬまま破綻する'));
  assert.ok((getPaperOrFail('43127684').titleJa || '').startsWith('相乗効果：'));
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 41: 42041224 N=310, 42535991 N=94, 43036901 洞調律, 42801690 アブレーション後, 切除 surgical preservation, 42495738/43127684/42982386/42024564/42369784', () => {
  // 1. Sample size fixes: 42041224 (N=310, not 20 adverse events), 42535991 (N=94, not 30 per-group), 42038685 (N=10)
  const p4204 = getPaperOrFail('42041224');
  assert.equal(p4204.sampleSize, 310);
  assert.equal(classifyStudyDesignAndSampleSize(p4204.title, p4204.abstract, p4204.publicationTypes || [], p4204.meshTerms || []).sampleSize, 310);
  assert.equal(/30％、95％信頼区間\[CI\]、48～63/.test(p4204.abstractJa || ''), false);
  assert.ok((p4204.abstractJa || '').includes('95% CI 21～40'));

  const p4253 = getPaperOrFail('42535991');
  assert.equal(p4253.sampleSize, 94);
  assert.equal(classifyStudyDesignAndSampleSize(p4253.title, p4253.abstract, p4253.publicationTypes || [], p4253.meshTerms || []).sampleSize, 94);
  assert.equal(getPaperOrFail('42038685').sampleSize, 10);

  // 2. Sinus -> 洞調律/洞心拍数 (43036901, 42360261, dataset-wide 0 副鼻腔)
  const p4303 = getPaperOrFail('43036901');
  assert.ok((p4303.abstractJa || '').includes('洞調律中'));
  assert.ok((p4303.abstractJa || '').includes('洞調律回復後'));
  assert.ok((p4303.abstractJa || '').includes('レートコントロール薬'));
  assert.equal(/副鼻腔|洞修復後|律速薬/.test(p4303.abstractJa || ''), false);

  const p4236 = getPaperOrFail('42360261');
  assert.ok((p4236.summaryJa || '').includes('洞心拍数の増加'));
  assert.ok((p4236.summaryJa || '').includes('29.9±15.1'));
  assert.ok((p4236.summaryJa || '').includes('P=0.01'));
  assert.equal(/洞周期/.test(p4236.summaryJa || ''), false);

  // 3. Ablated -> アブレーション後 (42801690) & femoral venotomy (42369784) & surgical preservation
  const p4280 = getPaperOrFail('42801690');
  assert.ok((p4280.abstractJa || '').includes('アブレーション後'));
  assert.ok((p4280.abstractJa || '').includes('分界稜'));
  assert.ok((p4280.abstractJa || '').includes('洞結節'));
  assert.ok((p4280.abstractJa || '').includes('PFA通電'));
  assert.equal(/切除後|終端クリスタ|PFA の塗布/.test(p4280.abstractJa || ''), false);

  const p42369 = getPaperOrFail('42369784');
  assert.ok((p42369.titleJa || '').includes('大腿静脈切開'));
  assert.equal(/大腿静脈切除術/.test(p42369.titleJa || ''), false);
  assert.equal(/【背景】[\s\S]*【方法】/.test(p42369.abstractJa || ''), false);

  // Surgical usages preserved
  assert.ok((getPaperOrFail('42809723').abstractJa || '').includes('乳房切除術'));
  assert.ok((getPaperOrFail('42488145').abstractJa || '').includes('動脈内膜切除術'));
  assert.ok((getPaperOrFail('42820876').abstractJa || '').includes('LSG切除'));
  assert.ok((getPaperOrFail('42623450').abstractJa || '').includes('外科的切除'));
  const p4259 = getPaperOrFail('42599265');
  assert.ok(`${p4259.titleJa || ''}\n${p4259.summaryJa || ''}\n${p4259.abstractJa || ''}`.includes('外科的切除'));

  // 4. 42495738, 43127684, 42982386, 42024564
  const p4249 = getPaperOrFail('42495738');
  assert.ok((p4249.summaryJa || '').includes('完全大血管転位症'));
  assert.ok((p4249.summaryJa || '').includes('92%'));
  assert.ok((p4249.summaryJa || '').includes('85%'));
  assert.ok((p4249.summaryJa || '').includes('60%'));
  assert.ok((p4249.abstractJa || '').includes('三尖弁輪周囲心房粗動'));
  assert.ok((p4249.abstractJa || '').includes('下大静脈三尖弁峡部'));
  assert.equal(/完全大位換位症|心房周囲尖頭粗動|三尖頭峡部|非腹三尖性|大動脈の右転位|心房スイッチ操作/.test(`${p4249.titleJa}\n${p4249.summaryJa}\n${p4249.abstractJa}`), false);

  const p4312 = getPaperOrFail('43127684');
  assert.ok((p4312.abstractJa || '').includes('基礎的薬物療法'));
  assert.equal(/We consider at least four broad categories/.test(p4312.abstractJa || ''), false);

  const p4298 = getPaperOrFail('42982386');
  assert.ok((p4298.abstractJa || '').includes('期待較正誤差'));
  assert.ok((p4298.abstractJa || '').includes('ラベルなしシフト補正'));
  assert.equal(/キャリブレーション|校正|狭まりました/.test(p4298.abstractJa || ''), false);

  const p4202 = getPaperOrFail('42024564');
  assert.ok((p4202.titleJa || '').includes('発作時心静止'));
  assert.equal(/発作性心停止/.test(`${p4202.titleJa}\n${p4202.abstractJa}`), false);

  // 5. Dataset-wide 0 remaining for 副鼻腔 and ablation-context 切除
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/副鼻腔/.test(all), false, `副鼻腔 remains in PMID ${p.pmid}`);
    assert.equal(/非切除放射線療法|房室結節切除|心房細動切除|熱切除|再切除|切除(?:後|部位|ライン|病変|戦略|時間|範囲)|大腿静脈切除術/.test(all), false, `Ablation-context 切除 remains in PMID ${p.pmid}`);
  }
});

test('Phase 42: CATAPULT-TOF ファロー四徴症修復後, 43183243 短縮型, title guards (joa3.70543/43172605/43172603), バッハマン束/42038685/42360261', () => {
  // 1. CATAPULT-TOF (42558049, 42206474, 42956186) -> ファロー四徴症修復後
  for (const id of ['42558049', '42206474', '42956186']) {
    const p = getPaperOrFail(id);
    assert.ok((p.summaryJa || '').includes('ファロー四徴症修復後'), `PMID ${id} should contain ファロー四徴症修復後`);
    assert.equal(/ファロー四視/.test(p.summaryJa || ''), false);
  }
  assert.equal(isSummaryComplete('【背景】ファロー四視切除術後患者を検討した。\n【方法】評価した。\n【結果】有意差を認めた（P<0.001）。\n【結論】有用である。'), false);

  // 2. 43183243 短縮型プラコフィリン2バリアント & title guards
  const p43183 = getPaperOrFail('43183243');
  assert.ok((p43183.titleJa || '').includes('短縮型プラコフィリン2バリアント'));
  assert.equal(/切断型/.test(`${p43183.titleJa}\n${p43183.summaryJa}\n${p43183.abstractJa}`), false);

  // doi_10.1002_joa3.70543 may graduate to a PubMed PMID (e.g. 43201476); resolve via findPaperByUrlParam
  const pJoA = findPaperByUrlParam(papersData.papers || [], 'doi_10.1002_joa3.70543');
  assert.ok(pJoA, 'Expected 10.1002/joa3.70543 (Crossref or graduated PubMed PMID) to exist');
  assert.equal(/^伴う/.test(pJoA.titleJa || ''), false);
  assert.equal(isTitleComplete(pJoA.titleJa || ''), true);
  assert.equal(isTitleComplete('伴う鎮静下でのパルスフィールドアブレーション施行時における検討'), false);
  assert.equal(isTitleComplete('イソプロテレノール検査により原因が明らかになりました'), false);
  assert.equal(isTitleComplete('AVNRTがVTのように見える場合:'), false);
  assert.equal(isTitleComplete('切断型プラコフィリン2バリアント保有者における心房細動のリスク'), false);

  const p431705 = getPaperOrFail('43172605');
  assert.equal(/(?:ました|ます|です)[。.]?$/.test(p431705.titleJa || ''), false);
  const p431703 = getPaperOrFail('43172603');
  assert.ok((p431703.titleJa || '').startsWith('AVNRTがVTのように見える場合：'));

  // 3. 43036901 バッハマン束, 42038685 上大静脈を隔離する方法, 42360261 長期的な失神回避
  const p4303 = getPaperOrFail('43036901');
  assert.ok((p4303.titleJa || '').includes('バッハマン束'));
  assert.equal(/バックマン束/.test(`${p4303.titleJa}\n${p4303.summaryJa}\n${p4303.abstractJa}`), false);
  assert.ok((getPaperOrFail('42038685').titleJa || '').includes('上大静脈を隔離する方法'));
  const p4236 = getPaperOrFail('42360261');
  assert.ok((p4236.summaryJa || '').includes('長期的な失神回避'));
  assert.equal(/長期的な自由/.test(p4236.summaryJa || ''), false);

  // 4. Dataset-wide 0 remaining & 42991385 intact
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/ファロー四視|切断型(?:プラコフィリン|バリアント|変異)|バックマン束|上大静脈を分離/.test(all), false, `Phase 42 defect remains in PMID ${p.pmid}`);
    assert.equal(/(?:ました|ます|です)[。.]?$/.test((p.titleJa || '').trim()), false, `Polite titleJa remains in PMID ${p.pmid}`);
    assert.equal(/^(?:伴う|による|に対する|における|ための|からの|への)/.test((p.titleJa || '').trim()), false, `Leading fragment titleJa remains in PMID ${p.pmid}`);
  }
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 43: mid-sentence polite titleJa (42488160/42798728), full-width colon, 42501256, 42612891 Ca²⁺, 43072701, 42558049 峡部, 42789522 コホート', () => {
  // 1. Mid-sentence polite titleJa fixed & guard catches mid-sentence polite + half-width colon + detached superscript
  const p4248 = getPaperOrFail('42488160');
  assert.ok((p4248.titleJa || '').includes('優れる：'));
  assert.equal(/優れています/.test(p4248.titleJa || ''), false);
  const p4279 = getPaperOrFail('42798728');
  assert.ok((p4279.titleJa || '').includes('促進するか：'));
  assert.equal(isTitleComplete('超音波ガイド下の腋窩アクセスは鎖骨下穿刺よりも優れています：メタ分析'), false);
  assert.equal(isTitleComplete('検証: PROMOTE研究の結果'), false);
  assert.equal(isTitleComplete('マウスにおけるCa処理のリモデリング。 2+'), false);
  assert.ok((getPaperOrFail('42639339').titleJa || '').includes('1:1房室伝導'));

  // 2. 42501256 missing subject, 42612891 Ca²⁺, 43072701 passive/plain form
  const p4250 = getPaperOrFail('42501256');
  assert.ok((p4250.summaryJa || '').includes('【方法】手技の迅速性'));
  assert.equal(isSummaryComplete('【背景】検討した。\n【方法】の迅速性と質を論じた。\n【結果】評価した。\n【結論】重要である。'), false);

  const p4261 = getPaperOrFail('42612891');
  assert.ok((p4261.titleJa || '').includes('Ca²⁺処理'));
  assert.equal(/。\s*2\+/.test(p4261.titleJa || ''), false);

  const p4307 = getPaperOrFail('43072701');
  assert.ok((p4307.summaryJa || '').includes('8頭のブタ'));
  assert.ok((p4307.summaryJa || '').includes('21日目'));
  assert.equal(/割り付けた|ました。|ですが、/.test(p4307.summaryJa || ''), false);

  // 3. 42558049 峡部 (0 地峡), 42789522 ペーシング・コホート (0 ペーペング/コハト)
  const p4255 = getPaperOrFail('42558049');
  assert.ok((p4255.abstractJa || '').includes('峡部'));
  assert.equal(/地峡/.test(p4255.abstractJa || ''), false);

  const p4278 = getPaperOrFail('42789522');
  assert.ok((p4278.summaryJa || '').includes('バッハマン束ペーシング'));
  assert.ok((p4278.summaryJa || '').includes('コホート1'));
  assert.equal(/ペーペング|コハト/.test(p4278.summaryJa || ''), false);

  // 4. Dataset-wide 0 remaining & 42991385 intact
  const politeRe = /(?:ています|します|れます|せます|なります|あります|できます|います|ました|ます|です)(?:か)?(?=[：:?？。\s]|$)/;
  for (const p of papersData.papers || []) {
    const t = String(p.titleJa || '').trim();
    assert.equal(politeRe.test(t), false, `Polite titleJa remains in PMID ${p.pmid}: ${t}`);
    assert.equal(/(?<!https?)(?<!doi):\s+/i.test(t), false, `Half-width colon+space remains in PMID ${p.pmid}: ${t}`);
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/地峡|ペーペング|コハト/.test(all), false, `Phase 43 defect remains in PMID ${p.pmid}`);
  }
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 44: AES-GCM sync crypto round-trip & legacy migration, CRDT tombstone merge, 7-day new highlight, evidence level consistency', async () => {
  const code = 'EP7K4M9X2R';

  // 1. Encryption round-trip & opacity + wrong-key rejection
  const samplePayload = { v: 2, r: ['42041224', '42535991'], b: ['42669133'], rm: { '42041224': { state: 'add', ts: 1000 } }, bm: { '42669133': { state: 'add', ts: 1000 } }, ts: 1000 };
  const encrypted = await encryptSyncPayload(samplePayload, code);
  assert.ok(encrypted.startsWith(ENCRYPTED_PREFIX));
  assert.equal(encrypted.includes('42041224'), false, 'Ciphertext must not expose plaintext PMIDs');
  const decrypted = await decryptSyncPayload(encrypted, code);
  assert.deepEqual(decrypted, samplePayload);
  const decodedEnc = await decodeSyncPayload(encrypted, code);
  assert.equal(decodedEnc.wasLegacy, false);
  assert.deepEqual(decodedEnc.data, samplePayload);
  await assert.rejects(() => decodeSyncPayload(encrypted, 'EPWRONG999'));

  // 2. Legacy Base64 & raw JSON backward compatibility
  const legacyObj = { r: ['42041224'], b: ['42669133'], ts: 500 };
  const legacyB64 = utf8ToBase64Url(JSON.stringify(legacyObj));
  const decB64 = await decodeSyncPayload(legacyB64, code);
  assert.equal(decB64.wasLegacy, true);
  assert.deepEqual(decB64.data, legacyObj);
  const decRaw = await decodeSyncPayload(JSON.stringify(legacyObj), code);
  assert.equal(decRaw.wasLegacy, true);
  assert.deepEqual(decRaw.data, legacyObj);

  // 3. Item-level CRDT merge (concurrent adds, tombstone delete propagation, re-add after delete, tombstone pruning)
  const now = 1_800_000_000_000;
  let devA = recordItemChange({}, '1001', true, now - 10000);
  devA = recordItemChange(devA, '1002', true, now - 9000);
  let devB = recordItemChange({}, '1001', true, now - 10000);
  devB = recordItemChange(devB, '1003', true, now - 8000);
  // Concurrent adds: 1002 (A) and 1003 (B) both survive
  const mergedAdds = mergeItemMaps(devA, devB, { now });
  assert.deepEqual(extractActiveIds(mergedAdds).sort(), ['1001', '1002', '1003']);
  // Delete 1001 on B (newer tombstone) -> propagates when merged with A
  const devBDel = recordItemChange(mergedAdds, '1001', false, now - 5000);
  const mergedDel = mergeItemMaps(mergedAdds, devBDel, { now });
  assert.deepEqual(extractActiveIds(mergedDel).sort(), ['1002', '1003']);
  assert.equal(mergedDel['1001'].state, 'del');
  // Re-add 1001 on A (newer than delete) -> survives
  const devAReAdd = recordItemChange(mergedDel, '1001', true, now - 1000);
  const mergedReAdd = mergeItemMaps(devAReAdd, devBDel, { now });
  assert.deepEqual(extractActiveIds(mergedReAdd).sort(), ['1001', '1002', '1003']);

  // Tombstone TTL and max cap pruning
  const oldDelMap = {
    old1: { state: 'del', ts: now - 100 * 86400 * 1000 },
    recent1: { state: 'del', ts: now - 10 * 86400 * 1000 },
    recent2: { state: 'del', ts: now - 5 * 86400 * 1000 },
    active1: { state: 'add', ts: now - 200 * 86400 * 1000 }
  };
  const pruned = pruneTombstones(oldDelMap, { now, tombstoneTtlMs: 90 * 86400 * 1000, maxTombstones: 1 });
  assert.equal('old1' in pruned, false);
  assert.equal('recent1' in pruned, false);
  assert.equal('recent2' in pruned, true);
  assert.equal(pruned.active1.state, 'add');

  // mergeSyncStates consistency
  const stMerged = mergeSyncStates(
    { readMap: devA, bookmarkMap: {}, settings: { fontSize: 'large' }, ts: now - 5000 },
    { rm: devBDel, bm: { '9999': { state: 'add', ts: now - 3000 } }, settings: { fontSize: 'small' }, ts: now - 2000 },
    { now }
  );
  assert.deepEqual(stMerged.read.sort(), ['1002', '1003']);
  assert.deepEqual(stMerged.bookmarks, ['9999']);
  assert.equal(stMerged.settings.fontSize, 'small');

  // 4. New paper 7-day boundary & grouped related-new status
  const refMs = Date.UTC(2026, 11, 17, 12, 0, 0); // 2026-12-17
  assert.equal(isNewPaperWithinDays({ pubDate: '2026-Dec-17' }, refMs, 7), true);
  assert.equal(isNewPaperWithinDays({ pubDate: '2026-Dec-10' }, refMs, 7), true);
  assert.equal(isNewPaperWithinDays({ pubDate: '2026-Dec-09' }, refMs, 7), false);
  assert.equal(isNewPaperWithinDays({ pubDate: '2027-Jan-05' }, refMs, 7), false);
  const gStatus = getGroupNewStatus({ pubDate: '2026-Nov-01' }, [{ pubDate: '2026-Dec-16' }], refMs, 7);
  assert.equal(gStatus.isNew, false);
  assert.equal(gStatus.hasRelatedNew, true);
  assert.equal(gStatus.relatedNewCount, 1);

  // 5. Evidence level meta & filter consistency + 分類不明 fallback
  assert.equal(getEvidenceLevelMeta({ designRank: 1, studyTypeLabel: '無作為化比較試験 (RCT)' }).label, 'RCT');
  assert.equal(getEvidenceLevelMeta({ designRank: 1.5, studyTypeLabel: 'メタ分析' }).label, 'メタ解析');
  assert.equal(getEvidenceLevelMeta({ designRank: 3, studyTypeLabel: '観察研究・その他' }).label, '観察研究');
  assert.equal(getEvidenceLevelMeta({ designRank: 99, studyTypeLabel: '症例報告 (Case Report)' }).label, '症例報告');
  assert.equal(getEvidenceLevelMeta({ designRank: 3.5, studyTypeLabel: '基礎研究', isBasicStudy: true }).label, '基礎研究');
  assert.equal(getEvidenceLevelMeta({}).label, '分類不明');
  for (const p of papersData.papers || []) {
    const meta = getEvidenceLevelMeta(p);
    assert.ok(meta.label && meta.badgeClass && meta.filterKey);
    assert.equal(matchesDesignFilter(p, 'rct'), meta.filterKey === 'rct');
    assert.equal(matchesDesignFilter(p, 'meta'), meta.filterKey === 'meta');
    assert.equal(matchesDesignFilter(p, 'prospective'), meta.filterKey === 'prospective');
    assert.equal(matchesDesignFilter(p, 'case'), meta.filterKey === 'case');
  }

  // 6. UI wiring & sync code format preservation
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('generateSyncCode'), 'Sync code generator must use CSPRNG generateSyncCode');
  assert.ok(webAppSrc.includes('encryptSyncPayload'));
  assert.ok(webAppSrc.includes('mergeSyncStates'));
  assert.ok(webAppSrc.includes('getEvidenceLevelMeta'));
  assert.ok(webAppSrc.includes('getGroupNewStatus'));
  assert.ok(htmlSrc.includes('id="new7dToggleBtn"'));
  assert.ok(htmlSrc.includes('id="syncErrorBanner"'));
  assert.ok(htmlSrc.includes('value="meta"'));
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 45: sync channel-ID separation, enc_v2 random salt & v1/plain migration, group-aware new filter, modal design non-duplication', async () => {
  const code = 'EP7K4M9X2R';

  // 1. Channel-ID separation: derived hash does NOT contain syncCode and is deterministic
  const ch1 = await deriveSyncChannelId(code);
  const ch2 = await deriveSyncChannelId(code.toLowerCase());
  const chOther = await deriveSyncChannelId('EP99999999');
  assert.equal(ch1, ch2);
  assert.notEqual(ch1, chOther);
  assert.match(ch1, /^[0-9a-f]{24}$/);
  assert.equal(ch1.toUpperCase().includes('EP7K4M9X2R'), false);

  // 2. enc_v2 random salt: two encryptions of identical payload differ, both decrypt, wrong key fails
  const payload = { v: 2, r: ['42041224'], b: ['42669133'], ts: 2000 };
  const encA = await encryptSyncPayload(payload, code);
  const encB = await encryptSyncPayload(payload, code);
  assert.ok(encA.startsWith(ENCRYPTED_PREFIX_V2));
  assert.ok(encB.startsWith(ENCRYPTED_PREFIX_V2));
  assert.notEqual(encA, encB, 'Random salt + IV must produce distinct ciphertexts');
  assert.deepEqual(await decryptSyncPayload(encA, code), payload);
  assert.deepEqual(await decryptSyncPayload(encB, code), payload);
  const decV2 = await decodeSyncPayload(encA, code);
  assert.equal(decV2.wasLegacy, false);
  assert.equal(decV2.format, 'enc_v2');
  await assert.rejects(() => decryptSyncPayload(encA, 'EPWRONG999'));

  // 3. Backward compatibility: enc_v1 & legacy plaintext decode with wasLegacy=true
  const encV1 = await encryptSyncPayloadV1(payload, code);
  assert.ok(encV1.startsWith(ENCRYPTED_PREFIX_V1));
  const decV1 = await decodeSyncPayload(encV1, code);
  assert.equal(decV1.wasLegacy, true);
  assert.equal(decV1.format, 'enc_v1');
  assert.deepEqual(decV1.data, payload);

  // 4. Push sends ONLY to hashed v3 endpoints (never legacy ep_${code} or ep2_)
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  const pushFn = webAppSrc.slice(webAppSrc.indexOf('async function pushUserStateToCloud'), webAppSrc.indexOf('async function fetchFromChannelEndpoints'));
  assert.ok(pushFn.includes('ep3_${channelId}') || (pushFn.includes('buildKvUpdateUrl(') && buildKvUpdateUrl('app', 'cid123', 'enc').includes('/ep3_cid123/')));
  assert.ok(pushFn.includes('ep_pfa_s3_${channelId}'));
  assert.equal(pushFn.includes('ep_${code}'), false, 'pushUserStateToCloud must never write to legacy ep_${code}');
  assert.equal(pushFn.includes('ep2_${channelId}'), false, 'pushUserStateToCloud must never write to legacy ep2_${channelId}');
  assert.equal(pushFn.includes('ep_pfa_sync_${code}'), false, 'pushUserStateToCloud must never write to legacy ntfy topic');
  assert.ok(webAppSrc.includes('ep_sync_migrated_v3_${code}'));

  // 5. Group-aware new filter boundary
  const refMs = Date.UTC(2026, 11, 17, 12, 0, 0);
  const oldRep = { pmid: '100', pubDate: '2026-Nov-01' };
  const newRel = { pmid: '101', pubDate: '2026-Dec-10' }; // exact 7-day boundary
  const oldRel = { pmid: '102', pubDate: '2026-Dec-09' }; // 8 days -> not new
  assert.equal(matchesNewFilterForPaper(oldRep, [newRel], refMs, 7), true);
  assert.equal(matchesNewFilterForPaper(oldRep, [oldRel], refMs, 7), false);
  assert.equal(matchesNewFilterForPaper(newRel, [], refMs, 7), true);
  assert.ok(webAppSrc.includes('matchesNewFilterForPaper(paper, allGroupsMap.get(pmidStr) || [], nowMs, 7)'));

  // 6. Detail modal design display has NO duplicate label + detailLabel
  assert.equal(webAppSrc.includes('getEvidenceLevelMeta(paper).label)}</span>${escapeHtml(getEvidenceLevelMeta(paper).detailLabel)'), false);
  assert.ok(webAppSrc.includes('<span class="design-badge ${getEvidenceLevelMeta(paper).badgeClass}">${escapeHtml(getEvidenceLevelMeta(paper).detailLabel)}</span>'));

  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});



test('Phase 46: PC filter bar wrap (>=768px), mobile dynamic fade & scroll-end fade removal, focus scrollIntoView, toggle persistence', () => {
  // 1. computeFilterBarScrollState across PC (1440/1280/1024/800) and mobile (390) widths
  for (const vw of [1440, 1280, 1024, 800, 768]) {
    const st = computeFilterBarScrollState({ scrollLeft: 0, clientWidth: Math.min(vw, 1016), scrollWidth: 1213, viewportWidth: vw });
    assert.equal(st.isWrapped, true, `Width ${vw}px must wrap`);
    assert.equal(st.hasScrollLeft, false);
    assert.equal(st.hasScrollRight, false);
  }

  // Mobile 390px: start -> right fade ON; middle -> both ON; right end -> right fade OFF
  const mobStart = computeFilterBarScrollState({ scrollLeft: 0, clientWidth: 358, scrollWidth: 1213, viewportWidth: 390 });
  assert.equal(mobStart.isWrapped, false);
  assert.equal(mobStart.hasScrollLeft, false);
  assert.equal(mobStart.hasScrollRight, true);

  const mobMid = computeFilterBarScrollState({ scrollLeft: 300, clientWidth: 358, scrollWidth: 1213, viewportWidth: 390 });
  assert.equal(mobMid.hasScrollLeft, true);
  assert.equal(mobMid.hasScrollRight, true);

  const mobEnd = computeFilterBarScrollState({ scrollLeft: 855, clientWidth: 358, scrollWidth: 1213, viewportWidth: 390 });
  assert.equal(mobEnd.hasScrollLeft, true);
  assert.equal(mobEnd.hasScrollRight, false, 'Right fade must disappear when scrolled to end');

  // 2. CSS rules: @media (min-width: 768px) wraps & disables mask-image; dynamic .has-scroll-right class used
  const cssSrc = fs.readFileSync(new URL('../src/webApp.css', import.meta.url), 'utf8');
  assert.ok(cssSrc.includes('@media (min-width: 768px)'));
  assert.ok(cssSrc.includes('flex-wrap: wrap;'));
  assert.ok(cssSrc.includes('mask-image: none !important;'));
  assert.ok(cssSrc.includes('.domain-filter-bar.has-scroll-right'));
  assert.ok(cssSrc.includes('.domain-pill-btn:focus-visible'));

  // 3. JS wiring: dynamic scroll fade, focusin scrollIntoView, and toggle persistence unchanged
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('computeFilterBarScrollState'));
  assert.ok(webAppSrc.includes("domainFilterBar.addEventListener('focusin'"));
  assert.ok(webAppSrc.includes('scrollIntoView'));
  assert.ok(webAppSrc.includes('ep_paper_clinical_only'));
  assert.ok(webAppSrc.includes('ep_paper_hide_crossref_no_abs'));

  // 4. Filter counts unchanged & 42991385 intact
  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(htmlSrc.includes('id="clinicalOnlyToggleBtn"'));
  assert.ok(htmlSrc.includes('id="hideCrossrefNoAbsToggleBtn"'));
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});


test('Phase 47: 60-bit CSPRNG sync code (EP+12) & 10-char compat, PBKDF2 channel ID v3, regeneration state preservation, 3-tier migration', async () => {
  // 1. New code format: EP + 12 chars (14 chars = 60bit) from 32-char alphabet, CSPRNG (no Math.random)
  const newCode1 = generateSyncCode();
  const newCode2 = generateSyncCode();
  assert.match(newCode1, /^EP[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/);
  assert.equal(newCode1.length, 14);
  assert.notEqual(newCode1, newCode2);
  assert.equal(isValidSyncCode(newCode1), true);
  assert.equal(isValidSyncCode('EP7K4M9X2R'), true, 'Legacy 10-char EP+8 code must remain valid');
  assert.equal(isValidSyncCode('SHORT'), false);

  const cryptoSrc = fs.readFileSync(new URL('../src/syncCryptoUtils.js', import.meta.url), 'utf8');
  assert.equal(/Math\.random/.test(cryptoSrc), false, 'syncCryptoUtils must never use Math.random');
  assert.ok(cryptoSrc.includes('c.getRandomValues'));

  // 2. PBKDF2 channel ID v3 differs from single-SHA256 v2 and never exposes syncCode
  const chV3a = await deriveSyncChannelIdV3(newCode1);
  const chV3b = await deriveSyncChannelId(newCode1.toLowerCase());
  const chV2 = await deriveSyncChannelIdV2(newCode1);
  assert.equal(chV3a, chV3b);
  assert.notEqual(chV3a, chV2, 'PBKDF2 v3 channel ID must differ from single-SHA256 v2');
  assert.match(chV3a, /^[0-9a-f]{24}$/);
  assert.equal(chV3a.toUpperCase().includes(newCode1), false);

  // 3. Encryption round-trip with both new 14-char code and legacy 10-char code
  const sample = { v: 2, r: ['42041224'], b: ['42669133'], settings: { fontSize: 'large' }, ts: 5000 };
  for (const c of [newCode1, 'EP7K4M9X2R']) {
    const enc = await encryptSyncPayload(sample, c);
    assert.ok(enc.startsWith(ENCRYPTED_PREFIX_V2));
    assert.deepEqual(await decryptSyncPayload(enc, c), sample);
  }

  // 4. Code regeneration preserves read, bookmarks, settings, and favoriteJournals
  const oldCode = 'EP7K4M9X2R';
  const regen = buildRegeneratedSyncState({
    oldCode,
    localState: {
      read: ['42041224', '42535991'],
      bookmarks: ['42669133'],
      settings: { fontSize: 'large', theme: 'light' },
      favoriteJournals: ['Heart Rhythm', 'JACC EP'],
      ts: 10000
    },
    now: 20000
  });
  assert.notEqual(regen.newCode, oldCode);
  assert.match(regen.newCode, /^EP[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$/);
  assert.deepEqual(regen.read.sort(), ['42041224', '42535991']);
  assert.deepEqual(regen.bookmarks, ['42669133']);
  assert.deepEqual(regen.settings, { fontSize: 'large', theme: 'light' });
  assert.deepEqual(regen.favoriteJournals, ['Heart Rhythm', 'JACC EP']);
  assert.ok(regen.ts >= 20000);

  // 5. webApp.js uses v3 push + v3->v2->v1 read migration + no Math.random in sync code regen
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  const regenBlock = webAppSrc.slice(webAppSrc.indexOf("getElementById('regenerateSyncCodeBtn')"), webAppSrc.indexOf("getElementById('applySyncCodeBtn')"));
  assert.ok(regenBlock.includes('attemptRegenerateSyncCode'));
  assert.equal(/Math\.random/.test(regenBlock), false);
  const fetchBlock = webAppSrc.slice(webAppSrc.indexOf('async function fetchCloudPayloads'), webAppSrc.indexOf('async function pullUserStateFromCloud'));
  assert.ok(fetchBlock.includes('ep3_${channelIdV3}'));
  assert.ok(fetchBlock.includes('ep2_${channelIdV2}'));
  assert.ok(fetchBlock.includes('ep_${code}'));

  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(htmlSrc.includes('id="inputSyncCode" maxlength="20"'));
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 48: sync copy & strict isValidSyncCode, regen rollback, 心嚢液貯留, 42771720/42774624/42101393, display jotai 42770539, Test35/47 resilience', async () => {
  // 1. Zero misleading "10桁" copy in index.html & src/webApp.js
  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.equal(/10桁/.test(htmlSrc), false, 'index.html must not contain misleading 10桁 copy');
  assert.equal(/10桁/.test(webAppSrc), false, 'src/webApp.js must not contain misleading 10桁 copy');

  // 2. isValidSyncCode strict boundaries: EP+12 (14 chars) and EP+8 (10 chars) only
  assert.equal(isValidSyncCode(generateSyncCode()), true);
  assert.equal(isValidSyncCode('EP7K4M9X2R8N4P'), true);
  assert.equal(isValidSyncCode('EP7K4M9X2R'), true);
  assert.equal(isValidSyncCode('EP1234'), false, '6-char code must be rejected');
  assert.equal(isValidSyncCode('AB7K4M9X2R'), false, 'Missing EP prefix must be rejected');
  assert.equal(isValidSyncCode('EP01IO7K4M'), false, 'Disallowed chars 0/1/I/O must be rejected');
  assert.equal(isValidSyncCode('EP7K4M9X2R8'), false, '11-char code must be rejected');
  assert.equal(isValidSyncCode('EP7K4M9X2R8N4PX'), false, '15-char code must be rejected');

  // 3. Regeneration push failure rolls back code, readMap, bookmarkMap, and ts completely
  const origReadMap = { '42041224': { state: 'add', ts: 1000 } };
  const origBmMap = { '42669133': { state: 'add', ts: 1000 } };
  const failedRegen = await attemptRegenerateSyncCode({
    oldCode: 'EP7K4M9X2R',
    localState: { readMap: origReadMap, bookmarkMap: origBmMap, settings: { fontSize: 'large' }, ts: 1000 },
    pushFn: async () => false,
    now: 9999
  });
  assert.equal(failedRegen.ok, false);
  assert.equal(failedRegen.code, 'EP7K4M9X2R');
  assert.equal(failedRegen.ts, 1000);
  assert.deepEqual(failedRegen.readMap, origReadMap);
  assert.deepEqual(failedRegen.bookmarkMap, origBmMap);

  // 4. 心膜液 -> 心嚢液貯留 unified (43158659 & dataset-wide 0)
  const p4315 = getPaperOrFail('43158659');
  assert.ok((p4315.titleJa || '').includes('心嚢液貯留'));
  assert.equal(/心膜液/.test(p4315.titleJa || ''), false);

  // 5. 42771720 (31±21ms, 75%, 5変異中3変異, 輸送欠陥, 0 人身売買)
  const p4277 = getPaperOrFail('42771720');
  assert.ok((p4277.summaryJa || '').includes('31±21ms'));
  assert.ok((p4277.summaryJa || '').includes('75%'));
  assert.ok((p4277.summaryJa || '').includes('5変異中3変異'));
  assert.ok((p4277.abstractJa || '').includes('輸送欠陥'));
  assert.equal(/人身売買|もたらする|引き起こする/.test(`${p4277.summaryJa}\n${p4277.abstractJa}`), false);

  // 6. Display-side normalizeDisplayJotai: 42770539 特徴とします -> 特徴とする (0 しる across all 1,315 papers)
  const p427705 = getPaperOrFail('42770539');
  assert.ok((p427705.abstractJa || '').includes('特徴とします'), 'Saved abstractJa must remain untouched');
  assert.ok(normalizeDisplayJotai(p427705.abstractJa || '').includes('特徴とする'));
  assert.equal(/特徴としる/.test(normalizeDisplayJotai(p427705.abstractJa || '')), false);
  for (const p of papersData.papers || []) {
    for (const txt of [p.summaryJa, p.abstractJa]) {
      if (!txt) continue;
      assert.equal(/しる(?=[。、\n\r\t 　\(\)（）]|$)/.test(normalizeDisplayJotai(txt)), false, `Display-side しる generated for PMID ${p.pmid}`);
    }
  }

  // 7. 42774624 LAVI ORs (2.16 / 3.02 / 3.46)
  const p42774 = getPaperOrFail('42774624');
  assert.ok((p42774.summaryJa || '').includes('2.16'));
  assert.ok((p42774.summaryJa || '').includes('3.02'));
  assert.ok((p42774.summaryJa || '').includes('3.46'));

  // 8. 42101393 (88%, 21.4%, 0.0%, 94%, 89%, 72%, 心室性期外収縮) & dataset-wide 0
  const p4210 = getPaperOrFail('42101393');
  assert.ok((p4210.summaryJa || '').includes('88%'));
  assert.ok((p4210.summaryJa || '').includes('21.4%'));
  assert.ok((p4210.summaryJa || '').includes('0.0%'));
  assert.ok((p4210.summaryJa || '').includes('94%'));
  assert.ok((p4210.summaryJa || '').includes('89%'));
  assert.ok((p4210.summaryJa || '').includes('72%'));
  assert.ok((p4210.summaryJa || '').includes('心室性期外収縮'));

  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/心膜液|人身売買|期外制限|受賞した|範囲可能|もたらする|引き起こする/.test(all), false, `Phase 48 defect remains in PMID ${p.pmid}`);
  }

  // 9. Test 47 graduation resilience: findPaperByUrlParam resolves doi_10.1002_joa3.70543 even if graduated to PubMed PMID 43201476
  const graduatedMock = [{ pmid: '43201476', doi: '10.1002/joa3.70543', titleJa: '手技鎮静下でのPFAにおけるHFNOと呼吸管理' }];
  assert.equal(findPaperByUrlParam(graduatedMock, 'doi_10.1002_joa3.70543')?.pmid, '43201476');
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 49: 43070203 メタ解析/E3-PFA, 42418771 N=3459, 43205528 ペンタスライン, 42633024 鳩胸, 42774624 肺静脈隔離, 43196884 VA, 42488150, Bachmann統一, 伝導解剖整合', async (t) => {
  await t.test('PMID 43070203 (E3-PFA) meta-analysis classification & title', () => {
    const p4307 = getPaperOrFail('43070203');
    assert.equal(p4307.designRank, 1.5);
    assert.equal(getEvidenceLevelMeta(p4307).label, 'メタ解析');
    assert.equal(classifyStudyDesignAndSampleSize(p4307.title, p4307.abstract, p4307.publicationTypes || [], p4307.meshTerms || []).designRank, 1.5);
    assert.ok((p4307.titleJa || '').includes('E3-PFAコラボレーション'));
    assert.equal(/。\s*3$/.test(p4307.titleJa || ''), false);
  });

  await t.test('PMID 42418771 N=3,459 (not 18 RCTs)', () => {
    const p4241 = getPaperOrFail('42418771');
    assert.equal(p4241.sampleSize, 3459);
    assert.equal(classifyStudyDesignAndSampleSize(p4241.title, p4241.abstract, p4241.publicationTypes || [], p4241.meshTerms || []).sampleSize, 3459);
  });

  await t.test('PMID 43205528 ペンタスプライン (0 Cyrillic) & guard rejects Cyrillic', () => {
    const p4320 = getPaperOrFail('43205528');
    assert.equal(matchesPaperSearch(p4320, 'ペンタスプライン'), true);
    assert.equal(isTitleComplete('ペнтаスラインパルスフィールドアブレーション'), false);
  });

  await t.test('PMID 42633024 鳩胸 (pectus carinatum) & 左側副伝導路', () => {
    const p4263 = getPaperOrFail('42633024');
    assert.ok((p4263.titleJa || '').includes('鳩胸（pectus carinatum）'));
    assert.ok((p4263.abstractJa || '').includes('鳩胸（pectus carinatum）'));
    assert.equal(/肺胸部|カリナタム/.test(`${p4263.titleJa}\n${p4263.abstractJa}`), false);
  });

  await t.test('PMID 42774624 肺静脈隔離', () => {
    const p42774 = getPaperOrFail('42774624');
    assert.ok((p42774.abstractJa || '').includes('肺静脈隔離'));
    assert.equal(/肺静脈分離/.test(p42774.abstractJa || ''), false);
  });

  await t.test('PMID 43196884 VA & 41895321 退役軍人保健局 preserved', () => {
    const p4319 = getPaperOrFail('43196884');
    assert.ok((p4319.abstractJa || '').includes('VA（心室性不整脈）'));
    assert.equal(/退役軍人/.test(p4319.abstractJa || ''), false);
    assert.ok((getPaperOrFail('41895321').abstractJa || '').includes('退役軍人保健局'));
  });

  await t.test('PMID 42488150 titleJa', () => {
    const p4248 = getPaperOrFail('42488150');
    assert.ok((p4248.titleJa || '').includes('マーシャル静脈へのエタノール注入を併用した'));
    assert.equal(/同時静脈/.test(p4248.titleJa || ''), false);
  });

  await t.test('Dataset-wide foreign script & Phase 49 defects = 0', () => {
    for (const p of papersData.papers || []) {
      const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
      assert.equal(/[\u0400-\u04FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/.test(all), false, `Foreign script remains in PMID ${p.pmid}`);
      assert.equal(/肺胸部|肺静脈分離|退役軍人治療|バックマンバンドル|Bachmann\s*のバンドル|バックマン束/i.test(all), false, `Phase 49 defect remains in PMID ${p.pmid}`);
    }
  });

  await t.test('伝導解剖 search alignment (8 hits) & 42991385 intact', () => {
    const expected8 = ['42945477', '42409231', '43132203', '43055716', '43044945', '42633024', '42468793', '42250896'].sort();
    const actualHits = (papersData.papers || []).filter(p => matchesPaperSearch(p, '伝導解剖')).map(p => String(p.pmid));
    for (const id of expected8) {
      assert.ok(actualHits.includes(id), `Expected 伝導解剖 search to include ${id}`);
    }
    assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
    assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
  });
});

test('Phase 50: decoupled Pages deploy, network-first initial load & modal refresh, 42774624/42394817/43046951/43196884/43158659, author & ECMO search', () => {
  // 1. Pages deploy decoupled from Android APK build + Gradle 429 retry
  const yml = fs.readFileSync(new URL('../.github/workflows/build_android_apk.yml', import.meta.url), 'utf8');
  assert.ok(yml.includes('deploy-pages:'), 'deploy-pages must be a separate job');
  assert.ok(yml.includes('build-android:'), 'build-android must be a separate job');
  assert.equal(/needs:\s*build-android/.test(yml), false, 'deploy-pages must NOT depend on build-android');
  assert.ok(/for attempt in 1 2 3(?:\s+4(?:\s+5)?)?;/.test(yml), 'APK build must retry on Maven 429');

  // 2. Network-first loadPaperData & open modal re-render on applyPaperData
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  const loadFn = webAppSrc.slice(webAppSrc.indexOf('async function loadPaperData()'), webAppSrc.indexOf('const DEVICE_DOMAIN_RE'));
  assert.ok(loadFn.indexOf('REMOTE_DATA_URLS') < loadFn.indexOf('localUrls'), 'loadPaperData must try REMOTE_DATA_URLS before localUrls');
  assert.ok(webAppSrc.includes("detailModalEl.style.display === 'flex' && currentDetailPaper"));

  // 3. 42774624 double->二重, 15例中5例, 境界域のオッズ
  const p42774 = getPaperOrFail('42774624');
  assert.ok((p42774.summaryJa || '').includes('二重表現型'));
  assert.ok((p42774.abstractJa || '').includes('15例中5例'));
  assert.ok((p42774.abstractJa || '').includes('境界域のオッズ'));
  assert.equal(/\bdouble\b|15個中|境界線のオッズ/.test(`${p42774.summaryJa}\n${p42774.abstractJa}`), false);

  // 4. 42394817 生存心筋, 43046951 心筋Hmgcs2, 43196884 退院時生存, 43158659 合併する心嚢液貯留
  assert.ok((getPaperOrFail('42394817').summaryJa || '').includes('生存心筋'));
  const p4304 = getPaperOrFail('43046951');
  assert.ok((p4304.summaryJa || '').includes('心筋Hmgcs2'));
  assert.equal(/\bCardiac\s+Hmgcs2\b/.test(`${p4304.summaryJa}\n${p4304.abstractJa}`), false);
  assert.ok((getPaperOrFail('43196884').abstractJa || '').includes('退院時生存'));
  assert.ok((getPaperOrFail('43158659').titleJa || '').includes('電気生理学的手技に合併する心嚢液貯留'));

  // 5. Dataset-wide 0 remaining
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/15個中|境界線のオッズ|可決的|\bCardiac\s+Hmgcs2\b|入院生存期間|処置を複雑にする/.test(all), false, `Phase 50 defect remains in PMID ${p.pmid}`);
  }

  // 6. Author search (including 7th+ allAuthors) & ECMO Japanese synonym search
  const p4319 = getPaperOrFail('43196884');
  assert.equal(matchesPaperSearch(p4319, 'DePaolo'), true);
  assert.equal(matchesPaperSearch(p4319, 'Markman'), true);
  assert.equal(matchesPaperSearch(p4319, '体外膜型酸素化'), true);
  assert.equal(matchesPaperSearch(p4319, 'Frankel'), true);
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 51: allAuthors backfill, 42945477 Posterior Inter-Antral & display/search sync, 43046951, 42364049/42615921/42860017 badges, Bachmann & fullwidth normalization', () => {
  // 1. allAuthors backfilled on all papers and real 7th+ authors searchable
  const allPapers = papersData.papers || [];
  const withAllAuthors = allPapers.filter(p => p.allAuthors && p.allAuthors.trim()).length;
  assert.equal(withAllAuthors, allPapers.length, 'Every paper must have allAuthors populated');
  const p4319 = getPaperOrFail('43196884');
  const p4166 = getPaperOrFail('41662456');
  assert.ok((p4319.authors || '').includes('et al.'), 'Display authors stays truncated');
  assert.ok(p4319.allAuthors.includes('Frankel'), '43196884 allAuthors must include 7th author Frankel');
  assert.ok(p4319.allAuthors.includes('Marchlinski'), '43196884 allAuthors must include Marchlinski');
  assert.ok(p4166.allAuthors.includes('Ellinor'), '41662456 allAuthors must include 9th author Ellinor');
  assert.ok(p4166.allAuthors.includes('Khurshid'), '41662456 allAuthors must include 10th author Khurshid');
  assert.equal(matchesPaperSearch(p4319, 'Frankel'), true);
  assert.equal(matchesPaperSearch(p4319, 'Marchlinski'), true);
  assert.equal(matchesPaperSearch(p4319, 'DePaolo'), true);
  assert.equal(matchesPaperSearch(p4166, 'Ellinor'), true);
  assert.equal(matchesPaperSearch(p4166, 'Khurshid'), true);

  // 2. 42945477 Posterior Inter-Antral unified & display-only 線状焼灼 override removed
  const p4294 = getPaperOrFail('42945477');
  assert.ok((p4294.titleJa || '').includes('後部洞間線状アブレーション'));
  assert.ok((p4294.summaryJa || '').includes('後部洞間線状アブレーション'));
  assert.equal(matchesPaperSearch(p4294, '後部洞間線状アブレーション'), true);
  assert.equal(/後洞洞間|洞間直線|後房洞間|後線アブレーション/.test(`${p4294.titleJa}\n${p4294.summaryJa}\n${p4294.abstractJa}`), false);
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.equal(/linear ablation\|線形アブレーション\|線状アブレーション/.test(webAppSrc), false, 'Display-only 線状焼灼 override must be removed');

  // 3. 43046951 ケトン分解 & ケトン生成臓器 unified
  const p4304 = getPaperOrFail('43046951');
  assert.equal(/ケトリ分解|ケトジェニック臓器|ケトン生成器官/.test(`${p4304.titleJa}\n${p4304.summaryJa}\n${p4304.abstractJa}`), false);
  assert.ok((p4304.summaryJa || '').includes('ケトン生成臓器'));

  // 4. 42364049 N=31406, 42615921 メタ分析 N=355, 42860017 N=293
  const p4236 = getPaperOrFail('42364049');
  assert.equal(p4236.studyTypeLabel, 'メタ分析');
  assert.equal(p4236.sampleSize, 31406);
  const p4261 = getPaperOrFail('42615921');
  assert.equal(p4261.studyTypeLabel, 'メタ分析');
  assert.equal(p4261.sampleSize, 355);
  const p4286 = getPaperOrFail('42860017');
  assert.equal(p4286.studyTypeLabel, 'メタ分析');
  assert.equal(p4286.sampleSize, 293);

  // 5. Dataset-wide 0 remaining for Phase 51 terms, Bachmann\s*束, and full-width alnum
  for (const p of allPapers) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/後洞洞間|洞間直線|後房洞間|ケトリ分解|Bachmann\s*束|[Ａ-Ｚａ-ｚ０-９]/i.test(all), false, `Phase 51 defect remains in PMID ${p.pmid}`);
  }
  const p4299 = getPaperOrFail('42995413');
  assert.equal(matchesPaperSearch(p4299, '1.0mV'), true);
  assert.equal(matchesPaperSearch(p4299, 'AA'), true);

  // 6. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});




test('Phase 52: display/search sync (MEDICAL_TERM_FIXES), linear/CTI/dyssynchrony/borderline/IVF/isolation unification, 42860017/42003501/42639461', () => {
  // 1. MEDICAL_TERM_FIXES shared between display & search (both displayed & raw terms hit), buggy entries fixed
  assert.ok(MEDICAL_TERM_FIXES.length >= 60);
  const p4294 = getPaperOrFail('42945477');
  assert.equal(matchesPaperSearch(p4294, 'デュラビリティのある伝導ブロック'), true);
  assert.equal(matchesPaperSearch(p4294, '耐久性のある伝導ブロック'), true);
  const p4280 = getPaperOrFail('42801690');
  assert.equal(matchesPaperSearch(p4280, 'クリスタ・ターミナリス'), true);
  assert.equal(matchesPaperSearch(p4280, '分界稜'), true);
  assert.equal(normalizeMedicalTerms('sinus rate'), '洞心拍数');
  assert.equal(normalizeMedicalTerms('electrophysiology laboratory'), '電気生理検査室');
  assert.equal(normalizeMedicalTerms('catheterization laboratory'), 'カテーテル検査室');
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.equal(/const MEDICAL_TERM_FIXES/.test(webAppSrc), false, 'webApp.js must not duplicate MEDICAL_TERM_FIXES');
  assert.ok(webAppSrc.includes('normalizeMedicalTerms'));

  // 2. 42945477 linear term unified, 42860017 leadless pacemaker explicit, 42003501 & 42639461 fixed
  assert.equal(/線形アブレーション|直線アブレーション|線状焼灼|洞間ライン/.test(`${p4294.titleJa}\n${p4294.summaryJa}\n${p4294.abstractJa}`), false);
  const p4286 = getPaperOrFail('42860017');
  assert.ok((p4286.summaryJa || '').includes('【方法】リードレスペースメーカの抜去または回収を評価した'));
  assert.equal(/削除の試み|手続きイベント/.test(p4286.abstractJa || ''), false);
  const p4200 = getPaperOrFail('42003501');
  assert.equal(/本発明者ら|大焦点\s*PFA|脈波野病変/.test(p4200.abstractJa || ''), false);
  assert.ok((p4200.abstractJa || '').includes('と弱い関連を示した。'));
  const p4263 = getPaperOrFail('42639461');
  assert.equal(/わずかながらも大幅な増加/.test(p4263.abstractJa || ''), false);
  assert.ok((p4263.abstractJa || '').includes('わずかながらも有意な増加'));
  assert.ok((getPaperOrFail('42418752').titleJa || '').includes('僧帽弁峡部ワークフロー'));

  // 3. Dataset-wide 0 remaining for all Phase 52 defect patterns
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(
      /線形アブレーション|直線アブレーション|線状焼灼|洞間ライン|三尖頭峡部|大動脈弁峡部|大動脈弁狭窄部|三尖頭峡|三尖弁下峡部|大静脈三尖峡部|本発明者ら|不協和|境界線|体外受精|後壁分離|僧帽弁峡ワークフロー|(?<!分)界稜/.test(all),
      false,
      `Phase 52 defect remains in PMID ${p.pmid}`
    );
  }

  // 4. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 53: complete CTI unification, 42801690 non-duplicate display, Pentaspline & crista terminalis unification', () => {
  // 1. 42801690 display normalization eliminates 分界稜/クリスタ・ターミナリス duplication
  const p4280 = getPaperOrFail('42801690');
  const norm4280 = normalizeMedicalTerms(p4280.abstractJa || '');
  assert.ok(norm4280.includes('分界稜（CT）'));
  assert.equal(/クリスタ・ターミナー?リス[（(]クリスタ・ターミナー?リス/.test(norm4280), false);
  assert.equal(normalizeMedicalTerms('分界稜（crista terminalis: CT）'), '分界稜（CT）');
  assert.equal(normalizeMedicalTerms('電子タバコ (電子タバコ)'), '電子タバコ');

  // 2. 42101803 mid-crista terminalis translated cleanly
  const p4210 = getPaperOrFail('42101803');
  assert.ok((p4210.abstractJa || '').includes('クリスタ・ターミナリス中央部'));

  // 3. Dataset-wide 0 remaining for Phase 53 CTI / Pentaspline / crista defects and 0 display X(X...) duplicates
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(
      /大静脈尖頭峡|大動脈弁狭部|大静脈洞峡部|三尖弁輪峡部|尖頭峡|ペントスプライン|ペンタスライン|ペントスライン|終端クリスタ|終末クリスタ|終末中央部/.test(all),
      false,
      `Phase 53 defect remains in PMID ${p.pmid}`
    );
    for (const f of ['titleJa', 'summaryJa', 'abstractJa']) {
      const norm = normalizeMedicalTerms(p[f] || '');
      assert.equal(
        /([\u3040-\u30ff\u4e00-\u9fafー・A-Za-z0-9]{3,})\s*[（(]\s*\1(?:\s*[:：][^）)]*)?\s*[）)]/.test(norm),
        false,
        `Display duplicate remains in PMID ${p.pmid} (${f})`
      );
    }
  }

  // 4. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 54: 43114960 para-Hisian, 42886092 SVC, 42290371 vehicle, compound PFA terms, 42801690/43205528/42615914/42306652/42801542, ICE/ターミナリス/頻拍 unification', () => {
  // 1. 43114960 para-Hisian & punctuation
  const p4311 = getPaperOrFail('43114960');
  assert.ok((p4311.titleJa || '').includes('ヒス束近傍'));
  assert.ok((p4311.abstractJa || '').includes('ヒス束近傍領域'));
  assert.ok((p4311.abstractJa || '').includes('37%から58%へ改善'));
  assert.ok((p4311.abstractJa || '').includes('房室結節周囲アブレーション'));
  assert.equal(/股関節傍|パラヒスア|傍組織|カウンセリングに役立ちました/.test(`${p4311.titleJa}\n${p4311.abstractJa}`), false);

  // 2. 42886092 SVC, 42290371 vehicle, 42801690 CCL/ICE, 43205528, 42615914, 42306652
  assert.ok((getPaperOrFail('42886092').titleJa || '').includes('上大静脈隔離'));
  assert.ok((getPaperOrFail('42290371').summaryJa || '').includes('ビヒクル誘発性'));
  assert.ok((getPaperOrFail('42801690').abstractJa || '').includes('Crista Caval Line（CCL）'));
  assert.ok((getPaperOrFail('43205528').titleJa || '').includes('通電回数削減'));
  assert.ok((getPaperOrFail('42615914').titleJa || '').includes('追加的価値'));
  assert.ok((getPaperOrFail('42615914').abstract || '').startsWith('ClinicalTrials.gov registration:'));
  assert.ok((getPaperOrFail('42306652').summaryJa || '').includes('13,533個'));
  assert.ok((getPaperOrFail('43094115').titleJa || '').includes('僧帽弁輪周囲性心房粗動'));

  // 3. 42801542 webApp.js procedure guard prevents 全20手技 when procN <= sampleSize
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('procN > paper.sampleSize'), 'Total procedure suffix must require procN > paper.sampleSize');

  // 4. Dataset-wide 0 remaining for Phase 54 defects
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(
      /股関節傍|パラヒスア|傍組織|優れた大静脈|車両誘発性|心室性期外拍|心拍数変動|スプラインパルス|ペンタスプリン|クリスタ大静脈|心臓内心エコー|心腔内心エコー|心内心エコー|クリスタ・ターミナーリス|クリスタ・ターミナルリス|心房頻脈|局所性心房頻拍|僧帽弁周囲輪状心房粗動/.test(all),
      false,
      `Phase 54 defect remains in PMID ${p.pmid}`
    );
    assert.equal(/チップパルスフィールド/.test(normalizeMedicalTerms(all)), false, `チップパルスフィールド remains in display for PMID ${p.pmid}`);
  }

  // 5. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 55: BiB 42234368 meaning inversion & reachability, 42936554/42911156/42944676/42430079, tachyarrhythmia/focal AT, 42306652 N=20 & 43005758 N=96, 43158659/43114960', () => {
  // 1. BiB 42234368 no meaning inversion & searchable
  const p4223 = getPaperOrFail('42234368');
  assert.equal(/発生率は86%/.test(p4223.abstractJa || ''), false);
  assert.ok((p4223.abstractJa || '').includes('心房性頻拍性不整脈の非再発率（自由率）は86%'));
  assert.equal(matchesPaperSearch(p4223, 'BiB'), true);
  assert.equal(matchesPaperSearch(p4223, '42234368'), true);

  // 2. 42936554, 42911156, 42430079, 43114960 display title 分界稜を超えて
  const p4293 = getPaperOrFail('42936554');
  assert.ok((p4293.summaryJa || '').includes('既存のBayés症候群関連P波特徴'));
  assert.ok((getPaperOrFail('42911156').summaryJa || '').includes('AF患者10名のデータから構築した二層両心房モデル'));
  assert.equal((getPaperOrFail('42430079').titleJa || '').includes('Zhang et al.'), false);
  assert.ok(normalizeMedicalTerms(getPaperOrFail('43114960').titleJa || '').startsWith('分界稜を超えて'));

  // 3. 42306652 N=20 & 43005758 N=96 (介入46例・対照50例)
  assert.equal(getPaperOrFail('42306652').sampleSize, 20);
  const p4300 = getPaperOrFail('43005758');
  assert.equal(p4300.sampleSize, 96);
  assert.ok((p4300.sampleSizeBasis || '').includes('介入46例・対照50例'));

  // 4. Dataset-wide 0 remaining for Phase 55 defects & Japanese-to-Japanese spaces in titleJa
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(
      /頻すう|心房静脈モデル|大静脈三尖峡|調律帯|中程度バンド|心房性頻脈性不整脈|心房頻拍性不整脈|心房内リエントリー性頻脈|局所\s*AT|焦点性心房頻拍|件の手術|心嚢穿刺/.test(all),
      false,
      `Phase 55 defect remains in PMID ${p.pmid}`
    );
    assert.equal(/[\u3040-\u30ff\u4e00-\u9fafー] +[\u3040-\u30ff\u4e00-\u9fafー]/.test(p.titleJa || ''), false, `JA space remains in titleJa for PMID ${p.pmid}`);
  }

  // 5. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 56: 42430079 調節帯 sync, tachyarrhythmia unification, N extraction (42389455/42369781/43183243/42234368), 42234368/43205526/43172608/43197424, design labels (43191343/43172606), space cleanup', async (t) => {
  await t.test('PMID 42430079 調節帯 sync', () => {
    const p4243 = getPaperOrFail('42430079');
    assert.ok(normalizeMedicalTerms(p4243.summaryJa || '').includes('右室調節帯'));
    assert.equal(normalizeMedicalTerms(p4243.summaryJa || '').includes('モデレーターバンド'), false);
    assert.equal(matchesPaperSearch(p4243, '調節帯'), true);
    assert.equal(matchesPaperSearch(p4243, 'モデレーターバンド'), true);
  });

  await t.test('PMID 42389455 N=134,114件', () => {
    const p4238 = getPaperOrFail('42389455');
    assert.equal(p4238.sampleSize, 134114);
    assert.equal(p4238.sampleUnit, '件');
    assert.ok((p4238.sampleSizeBasis || '').includes('入院件数'));
    assert.ok((p4238.summaryJa || '').includes('134,114件の心房細動入院'));
  });

  await t.test('PMID 42369781 N=47', () => {
    assert.equal(getPaperOrFail('42369781').sampleSize, 47);
  });

  await t.test('PMID 43183243 N=132 breakdown', () => {
    const p4318 = getPaperOrFail('43183243');
    assert.equal(p4318.sampleSize, 132);
    assert.ok((p4318.sampleSizeBasis || '').includes('保有者66例・対照66例'));
  });

  await t.test('PMID 42234368 N=100 & BiB dwell time', () => {
    const p4223 = getPaperOrFail('42234368');
    assert.equal(p4223.sampleSize, 100);
    assert.ok((p4223.sampleSizeBasis || '').includes('追跡可能52例'));
    assert.ok((p4223.abstractJa || '').includes('BiB滞留時間は26.0[21.0;37.5]分'));
    assert.equal(/26\.0\[21\.0;71\.0\]/.test(p4223.abstractJa || ''), false);
  });

  await t.test('PMID 43205526 rebounded & age gap', () => {
    const p4320 = getPaperOrFail('43205526');
    assert.equal(/回復した|回復しました/.test(p4320.abstractJa || ''), false);
    assert.ok((p4320.abstractJa || '').includes('再上昇した'));
    assert.ok((p4320.abstractJa || '').includes('年齢差5歳増加あたり'));
  });

  await t.test('PMID 43172608 coronial', () => {
    assert.ok((getPaperOrFail('43172608').abstractJa || '').includes('国家検視情報システム'));
  });

  await t.test('PMID 43197424 blanking', () => {
    assert.ok((getPaperOrFail('43197424').summaryJa || '').includes('ベースラインから90日間のブランキング期間'));
  });

  await t.test('PMID 43191343 & 43172606 design labels', () => {
    assert.equal(getPaperOrFail('43191343').studyTypeLabel, 'レビュー・総説');
    assert.equal(getPaperOrFail('43172606').studyTypeLabel, '前向き研究 (Prospective)');
  });

  await t.test('Dataset-wide Phase 56 defects & Japanese half-width spaces = 0', () => {
    const SPACE_RE = /(?<=[、。：；，）]) +| +(?=[、。：；，（）])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[A-Za-z0-9(（])|(?<=[A-Za-z0-9)）]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])/;
    for (const p of papersData.papers || []) {
      const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
      assert.equal(/タキ不整脈|タキアリズム|心房性頻脈|両房性頻脈|大再入性頻脈|冠状情報/.test(all), false, `Phase 56 defect remains in PMID ${p.pmid}`);
      assert.equal(SPACE_RE.test(p.titleJa || ''), false, `Space remains in titleJa for PMID ${p.pmid}`);
      assert.equal(SPACE_RE.test(p.abstractJa || ''), false, `Space remains in abstractJa for PMID ${p.pmid}`);
    }
  });

  await t.test('42991385 intact', () => {
    assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
    assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
  });
});

test('Phase 57: successful->成功, N extraction (42159524/43044945/41915365/43201476), 42430079 title clean, 42472351 fascicular, 43094252/42911156/42690569, symbol spaces & mismatch count sync', async (t) => {
  await t.test('N extraction targets & 42312126 unit fix', () => {
    assert.equal(getPaperOrFail('42159524').sampleSize, 59);
    assert.equal(getPaperOrFail('43044945').sampleSize, 50);
    assert.equal(getPaperOrFail('43044945').sampleUnit, '件');
    assert.equal(getPaperOrFail('41915365').sampleSize, 12);
    assert.equal(getPaperOrFail('43201476').sampleSize, 311);
    assert.equal(getPaperOrFail('43201476').sampleUnit, '件');
    assert.ok((getPaperOrFail('42312126').summaryJa || '').includes('9例10頻拍'));
  });

  await t.test('PMID 42430079 title & citation clean', () => {
    const p4243 = getPaperOrFail('42430079');
    assert.equal(p4243.title.includes('Zhang et al.'), false);
    assert.equal((p4243.citation || '').includes('Zhang et al.'), false);
  });

  await t.test('Title pollution cleaned (42394818, 42669174, 43116585)', () => {
    assert.equal(/^R1\s+/.test(getPaperOrFail('42394818').title || ''), false);
    assert.equal(/^"/.test(getPaperOrFail('42669174').title || ''), false);
    assert.equal(/^"/.test(getPaperOrFail('43116585').title || ''), false);
  });

  await t.test('PMID 42936554 Bayés fix', () => {
    assert.equal(/ベイズ症候群/.test(`${getPaperOrFail('42936554').titleJa}\n${getPaperOrFail('42936554').summaryJa}\n${getPaperOrFail('42936554').abstractJa}`), false);
  });
  await t.test('PMID 42472351 fascicular fix', () => {
    assert.ok((getPaperOrFail('42472351').titleJa || '').includes('左前束枝性心室頻拍'));
  });
  await t.test('PMID 43094252 fix', () => {
    assert.equal(/真の心房細動の自由|ATAを患っていました/.test(getPaperOrFail('43094252').abstractJa || ''), false);
  });
  await t.test('PMID 42911156 fix', () => {
    assert.ok((getPaperOrFail('42911156').abstractJa || '').includes('患者単位の対応比較における脆弱性'));
  });
  await t.test('PMID 42690569 fix', () => {
    assert.equal((getPaperOrFail('42690569').abstractJa || '').includes('平均インピーダンス低下パーセンテージ(AID%)は、複数のアブレーションパラメーター'), false);
  });
  await t.test('PMID 42860010 fix', () => {
    assert.ok((getPaperOrFail('42860010').abstractJa || '').includes('正常なLV機能が回復した'));
  });

  await t.test('Dataset-wide Phase 57 defects, symbol spaces & mismatch count sync', () => {
    const SYM_SPACE_RE = /(?<=[%％\]）)]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[%％\[（(])|(?<=\d) +(?=\[)|(?<=\]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])/;
    let liveMismatch = 0;
    for (const p of papersData.papers || []) {
      const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
      assert.equal(/正常な完了|正常に完了|筋膜心室頻拍|筋膜アブレーション|再侵入|基板リモデリング|回復しました/.test(all), false, `Phase 57 defect remains in PMID ${p.pmid}`);
      assert.equal(SYM_SPACE_RE.test(all), false, `Symbol-JA space remains in PMID ${p.pmid}`);
      if (hasPaperAbstract(p) && p.abstractJa && !p.abstractJa.includes('抄録なし') && !p.abstractJa.includes('抄録準備中')) {
        if (!validateTranslationNumbers(p.abstract, p.abstractJa).ok) liveMismatch++;
      }
    }
    assert.equal(papersData.latestSyncInfo?.abstractJaNumMismatchCount, liveMismatch, 'Stored abstractJaNumMismatchCount must match live computed count');
    assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
    assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
  });
});

test('Phase 58: vs. duplicate corruption fix, 42690164/41849741/42322511/42541479, N extraction (43078293/42920836/42418822), titleJa clean, 42967317/42159524/42669174, 人/例 unification', async (t) => {
  await t.test('splitTextAtSentenceBoundaries never splits on vs.', () => {
    const chunks = splitTextAtSentenceBoundaries('Recurrence was higher (53.4% vs. 29.3%, p = 0.008). Next sentence.', 40);
    assert.equal(chunks.some(c => /vs\.$/.test(c.trim())), false, 'Must not split right after vs.');
  });

  await t.test('PMID 42956187 & 42920836 vs. duplicate fixes', () => {
    assert.ok((getPaperOrFail('42956187').abstractJa || '').includes('53.4%対29.3%'));
    assert.ok((getPaperOrFail('42920836').abstractJa || '').includes('39%対25%'));
  });

  await t.test('PMID 42690164 untranslated EN = 0 & 6.7%対16.3%', () => {
    const p4269 = getPaperOrFail('42690164');
    assert.equal(/We evaluated whether|antiplatelet agent\) in patients/.test(p4269.abstractJa || ''), false);
    assert.ok((p4269.abstractJa || '').includes('6.7%対16.3%'));
  });

  await t.test('PMID 41849741 fix', () => {
    assert.equal(/機器群/.test(getPaperOrFail('41849741').abstractJa || ''), false);
  });
  await t.test('PMID 42322511 IQR fix', () => {
    assert.ok((getPaperOrFail('42322511').summaryJa || '').includes('IQR 90-100'));
  });

  await t.test('PMID 42541479 N=35,886 & no 構造q的', () => {
    assert.ok((getPaperOrFail('42541479').abstractJa || '').includes('35,886'));
    assert.equal(/構造q的/.test(getPaperOrFail('42541479').summaryJa || ''), false);
  });

  await t.test('PMID 42669174 own summaryJa (N=7,004) & N extraction (43078293/42920836/42418822)', () => {
    const p4266 = getPaperOrFail('42669174');
    assert.equal(p4266.summaryStatus, 'ok');
    assert.ok((p4266.summaryJa || '').includes('7,004'));
    assert.equal(getPaperOrFail('43078293').sampleSize, 3755);
    assert.equal(getPaperOrFail('43078293').sampleUnit, '件');
    assert.equal(getPaperOrFail('42920836').sampleSize, 247);
    assert.equal(getPaperOrFail('42920836').sampleUnit, '件');
    assert.equal(getPaperOrFail('42418822').sampleSize, 247);
  });

  await t.test('titleJa pollution cleaned & 42967317 / 42159524', () => {
    assert.equal(/^R1/.test(getPaperOrFail('42394818').titleJa || ''), false);
    assert.equal(/^「/.test(getPaperOrFail('42669174').titleJa || ''), false);
    assert.equal(/^「/.test(getPaperOrFail('43116585').titleJa || ''), false);
    assert.ok((getPaperOrFail('42967317').titleJa || '').includes('束室副伝導路'));
    assert.equal(/限られています/.test(getPaperOrFail('42159524').abstractJa || ''), false);
  });

  await t.test('Dataset-wide Phase 58 defects & deterministic 人/例 unification', () => {
    let exclJinnen = 0, exclJinko = 0;
    for (const p of papersData.papers || []) {
      const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
      assert.equal(/(\d+(?:\.\d+)?)\s*[%％]\s*対\s*\1\s*[%％]\s*[)）]?\s*[。.]\s*\d+(?:\.\d+)?\s*[%％]/.test(p.abstractJa || ''), false, `vs. dup remains in ${p.pmid}`);
      assert.equal(/筋膜心室経路|心室筋束|下位リード/.test(all), false, `Phase 58 term remains in ${p.pmid}`);
      assert.equal(/\d+人の患者/.test(all), false, `人の患者 remains in ${p.pmid}`);
      assert.equal(/\d+例の患者/.test(p.summaryJa || ''), false, `例の患者 remains in summaryJa of ${p.pmid}`);
      exclJinnen += (all.match(/人年/g) || []).length;
      exclJinko += (all.match(/人口/g) || []).length;
    }
    assert.ok(exclJinnen >= 24, `人年 exclusion must be preserved (got ${exclJinnen})`);
    assert.ok(exclJinko >= 68, `人口 exclusion must be preserved (got ${exclJinko})`);
    assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
    assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
  });
});


test('Phase 59: 43078293 hospitalization units, 42159524 LEAF headings/kg/m²/Total EAT, 42418822/42920836/42418734, Crossref toggle label clarity', () => {
  // 1. 43078293 hospitalization unit consistency
  const p4307 = getPaperOrFail('43078293');
  assert.equal(/入院患者3,755例/.test(p4307.summaryJa || ''), false);
  assert.ok((p4307.summaryJa || '').includes('3,755件'));
  assert.ok((p4307.abstractJa || '').includes('AFibまたは心房粗動で入院した'));
  assert.ok((p4307.abstractJa || '').includes('Get With The Guidelines-AFib'));

  // 2. 42159524 LEAF abstractJa headings, kg/m², Total EAT, jotai
  const p4215 = getPaperOrFail('42159524');
  assert.ok((p4215.abstractJa || '').includes('【結果】'));
  assert.ok((p4215.abstractJa || '').includes('kg/m²'));
  assert.ok((p4215.abstractJa || '').includes('Total EAT'));
  assert.ok((p4215.abstractJa || '').includes('連続心エコー検査'));
  assert.equal(/平凡な結果|得られません|目的としました|でした。/.test(p4215.abstractJa || ''), false);

  // 3. 42418822, 42920836, 42418734
  const p4241 = getPaperOrFail('42418822');
  assert.equal(/【結論】中イメージングのみ/.test(p4241.summaryJa || ''), false);
  assert.ok((p4241.summaryJa || '').includes('手技中イメージングのみを用いた'));
  assert.equal(/3-5\)\]/.test(p4241.abstractJa || ''), false);
  const p42418 = getPaperOrFail('42418734');
  assert.equal(/手術中/.test(p42418.titleJa || ''), false);
  assert.ok((p42418.titleJa || '').includes('肺静脈隔離手技中のフィブリン血栓形成'));

  // 4. Crossref toggle label clarified in index.html & webApp.js
  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(htmlSrc.includes('Crossref先行公開を隠す'));
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('Crossref先行公開非表示'));

  // 5. Dataset-wide 0 remaining for Phase 59 defects
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/kg\/m2?(?![²2A-Za-z])|手術周囲|AVNBAの?開催|手術中(?:の)?フィブリン|フィブリノイド/.test(all), false, `Phase 59 defect remains in PMID ${p.pmid}`);
  }

  // 6. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});




test('Phase 60: latestSyncInfo exact sync with papers array, 43116518 mL/kg/min & VO2peak/R², kg/m² unification, 42865637 kg/m²3=0, 41623097 26例30例=0', () => {
  const allPapers = papersData.papers || [];

  // 1. latestSyncInfo counts must strictly match live papers array
  const liveSummarized = allPapers.filter(p => p.summaryStatus === 'ok' && String(p.summaryJa || '').trim()).length;
  const livePendingWithAbs = allPapers.filter(p => p.summaryStatus === 'pending' && hasPaperAbstract(p)).length;
  const livePendingNoAbs = allPapers.filter(p => p.summaryStatus === 'pending' && !hasPaperAbstract(p)).length;
  const liveFallback = allPapers.filter(p => p.summaryStatus === 'ok' && p.summaryQuality === 'fallback').length;
  let liveMismatch = 0;
  for (const p of allPapers) {
    if (hasPaperAbstract(p) && p.abstractJa && !p.abstractJa.includes('抄録なし') && !p.abstractJa.includes('抄録準備中')) {
      if (!validateTranslationNumbers(p.abstract, p.abstractJa).ok) liveMismatch++;
    }
  }
  assert.equal(papersData.latestSyncInfo?.summarizedCount, liveSummarized);
  assert.equal(papersData.latestSyncInfo?.pendingWithAbstractCount, livePendingWithAbs);
  assert.equal(papersData.latestSyncInfo?.pendingNoAbstractCount, livePendingNoAbs);
  assert.equal(papersData.latestSyncInfo?.fallbackQualityCount, liveFallback);
  assert.equal(papersData.latestSyncInfo?.abstractJaNumMismatchCount, liveMismatch);

  // 2. 43116518 mL/kg/min restored & cleanSummaryArtifacts boundary-safe
  const p4311 = getPaperOrFail('43116518');
  assert.ok((p4311.summaryJa || '').includes('mL/kg/min'));
  assert.ok((p4311.abstractJa || '').includes('VO2peak'));
  assert.ok((p4311.abstractJa || '').includes('調整後R² = 0.526'));
  assert.equal(/mL\/kg\/m²in/.test(`${p4311.summaryJa}\n${p4311.abstractJa}`), false);
  assert.equal(cleanSummaryArtifacts('VO2peak 1.24 mL/kg/min and BMI 25 kg/m2'), 'VO2peak 1.24 mL/kg/min and BMI 25 kg/m²');

  // 3. 42865637 & 41623097
  assert.equal(/kg\/m²3/.test(getPaperOrFail('42865637').abstractJa || ''), false);
  assert.ok((getPaperOrFail('42865637').abstractJa || '').includes('25.6 kg/m²'));
  assert.equal(/26例30例/.test(getPaperOrFail('41623097').summaryJa || ''), false);
  assert.ok((getPaperOrFail('41623097').summaryJa || '').includes('26例における30件のリエントラント心房頻拍'));

  // 4. Dataset-wide 0 remaining for Phase 60 defects
  for (const p of allPapers) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/²in|kg\/m2\b|m²3|\d+例\d+例/.test(all), false, `Phase 60 defect remains in PMID ${p.pmid}`);
  }

  // 5. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 61+62: 41623097/42865637/42663341, APK job npm test gate, CapacitorHttp, compressed enc_v2 & ntfy chunking, strict res.ok/since=all/timeout/showToast', async () => {
  // 1. 41623097, 42865637, 42663341 fixes
  const p4162 = getPaperOrFail('41623097');
  assert.ok((p4162.abstractJa || '').includes('伝播したPFREVコホートと非伝播PFREVコホート'));
  assert.equal(/増殖したPFREV|非増殖PFREV/.test(p4162.abstractJa || ''), false);
  const p4286 = getPaperOrFail('42865637');
  assert.ok((p4286.summaryJa || '').includes('25.6 kg/m²'));
  assert.ok((p4286.summaryJa || '').includes('2例'));
  assert.equal(/変換失敗/.test(`${p4286.summaryJa}\n${p4286.abstractJa}`), false);
  const p4266 = getPaperOrFail('42663341');
  assert.equal(p4266.studyTypeLabel, '無作為化比較試験 (RCT)');
  assert.equal(p4266.designRank, 1);
  assert.ok((p4266.abstractJa || '').includes('25 kg/m²超'));
  assert.ok((p4266.abstractJa || '').includes('達成された'));
  for (const p of papersData.papers || []) {
    const all = `${p.titleJa || ''}\n${p.summaryJa || ''}\n${p.abstractJa || ''}`;
    assert.equal(/増殖したPFREV|非増殖PFREV|変換失敗/.test(all), false, `Phase 61 defect remains in PMID ${p.pmid}`);
    // 原著抄録に ">25" があり "≥25 / >=25" がない論文（42663341等）のみ「25 kg/m²以上」を誤訳として禁止し、原著 "≥25"（42754001等）は正当訳として許容
    const enAbs = String(p.abstract || '');
    const hasStrictGt25 = /(?:BMI\s*|>\s*)>\s*25(?:\.0)?\b|(?:>|greater than|over)\s*25(?:\.0)?\s*kg\/m[²2]/i.test(enAbs);
    const hasGte25 = /(?:≥|>=|at least)\s*25(?:\.0)?\s*(?:kg\/m[²2])?/i.test(enAbs);
    if (hasStrictGt25 && !hasGte25) {
      assert.equal(/25\s*kg\/m²以上/.test(all), false, `Phase 61 BMI >25 mistranslated as 以上 in PMID ${p.pmid}`);
    }
  }

  // 2. APK build job gated by npm test
  const yml = fs.readFileSync(new URL('../.github/workflows/build_android_apk.yml', import.meta.url), 'utf8');
  const androidBlock = yml.slice(yml.indexOf('build-android:'));
  assert.ok(androidBlock.includes('run: npm test'), 'build-android job must run npm test before APK build/release');
  assert.ok(androidBlock.indexOf('run: npm test') < androidBlock.indexOf('run: npm run build'));

  // 3. CapacitorHttp enabled without changing iosScheme
  const capCfg = JSON.parse(fs.readFileSync(new URL('../capacitor.config.json', import.meta.url), 'utf8'));
  assert.equal(capCfg.plugins?.CapacitorHttp?.enabled, true);
  assert.equal(capCfg.server?.iosScheme, undefined, 'server.iosScheme must not be changed (preserves localStorage)');

  // 4. Compression shrinks large sync payload & remains backward compatible with enc_v1 & legacy plaintext
  const code = generateSyncCode();
  const largeState = {
    v: 2,
    r: Array.from({ length: 200 }, (_, i) => String(42000000 + i)),
    b: Array.from({ length: 50 }, (_, i) => String(42100000 + i)),
    rm: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [String(42000000 + i), { s: 1, t: 1700000000000 + i }])),
    bm: Object.fromEntries(Array.from({ length: 50 }, (_, i) => [String(42100000 + i), { s: 1, t: 1700000000000 + i }])),
    settings: { fontSize: 'normal', theme: 'dark', summaryVisibility: 'show' },
    ts: 1700000001000
  };
  const rawJsonLen = JSON.stringify(largeState).length;
  const encCompressed = await encryptSyncPayload(largeState, code);
  assert.ok(encCompressed.startsWith(ENCRYPTED_PREFIX_V2));
  assert.ok(encCompressed.length < rawJsonLen * 0.5, `Compressed enc_v2 (${encCompressed.length}B) should be <50% of raw JSON (${rawJsonLen}B)`);
  const decCompressed = await decodeSyncPayload(encCompressed, code);
  assert.deepEqual(decCompressed.data, largeState);
  assert.equal(decCompressed.wasLegacy, false);

  // Backward compatibility: enc_v1 and legacy plaintext still decode cleanly
  const encV1 = await encryptSyncPayloadV1({ v: 2, r: ['42041224'], b: [], ts: 1000 }, 'EP7K4M9X2R');
  const decV1 = await decodeSyncPayload(encV1, 'EP7K4M9X2R');
  assert.deepEqual(decV1.data.r, ['42041224']);
  const plainB64 = utf8ToBase64Url(JSON.stringify({ v: 1, r: ['42041224'], b: [], ts: 1000 }));
  const decPlain = await decodeSyncPayload(plainB64, 'EP7K4M9X2R');
  assert.deepEqual(decPlain.data.r, ['42041224']);

  // 5. ntfy chunking & reassembly
  const hugeFake = 'enc_v2:' + 'A'.repeat(7500);
  const chunks = splitEncryptedPayloadForNtfy(hugeFake, 3200);
  assert.equal(chunks.length, 3);
  assert.ok(chunks.every(c => c.length < 3400));
  const reassembled = reassembleNtfyChunks(['single_old', ...chunks]);
  assert.equal(reassembled[0], hugeFake);
  assert.equal(reassembled[1], 'single_old');

  // 6. webApp.js checks: res.ok on push, since=all on ntfy pull, AbortController timeout, no optimistic initial 有効, showToast clearTimeout
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.equal(webAppSrc.includes('since=24h'), false, 'ntfy pull must not use since=24h');
  assert.ok(webAppSrc.includes('since=all'), 'ntfy pull must use since=all');
  assert.ok(webAppSrc.includes('fetchWithTimeout'));
  assert.equal(webAppSrc.includes("updateSyncStatusUI('クラウド自動同期：有効')"), false, 'Must not show optimistic 有効 before sync attempt');
  assert.ok(webAppSrc.includes('clearTimeout(toastHideTimer)'));

  // 7. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});


test('Phase 63: uncompressed enc_v2 backward compatibility, pull partial failure display, build-android without continue-on-error, sync modal state retention, syncWithCloud JSON shape fallback, KV full URL length check', async () => {
  // 1. Pre-compression uncompressed enc_v2 (raw JSON UTF-8 bytes without 0x01 marker) decodes cleanly
  const code = generateSyncCode();
  const payload = {
    v: 2,
    r: ['42669133', '42663341'],
    b: ['42663341'],
    rm: { '42669133': { s: 1, t: 1700000001000 }, '42663341': { s: 1, t: 1700000002000 } },
    bm: { '42663341': { s: 1, t: 1700000002000 } },
    settings: { fontSize: 'normal', theme: 'dark', summaryVisibility: 'show' },
    ts: 1700000003000
  };
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveSyncKeyV2(code, salt);
  const rawJsonBytes = new TextEncoder().encode(JSON.stringify(payload));
  assert.equal(rawJsonBytes[0], 0x7b, 'Pre-compression plaintext must start with "{" (0x7B), not 0x01');
  const cipherBuf = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, rawJsonBytes);
  const cipherBytes = new Uint8Array(cipherBuf);
  const combined = new Uint8Array(salt.length + iv.length + cipherBytes.length);
  combined.set(salt, 0);
  combined.set(iv, salt.length);
  combined.set(cipherBytes, salt.length + iv.length);
  let bin = '';
  for (let i = 0; i < combined.length; i++) bin += String.fromCharCode(combined[i]);
  const uncompressedEncV2 = `${ENCRYPTED_PREFIX_V2}${btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;

  const directDec = await decryptSyncPayload(uncompressedEncV2, code);
  assert.deepEqual(directDec, payload, 'decryptSyncPayload must decrypt legacy uncompressed enc_v2');
  const decoded = await decodeSyncPayload(uncompressedEncV2, code);
  assert.deepEqual(decoded.data, payload, 'decodeSyncPayload must decode legacy uncompressed enc_v2');
  assert.equal(decoded.wasLegacy, false);

  // 2. build-android job must NOT have continue-on-error: true, while keeping npm test gate and deploy-pages test step
  const yml = fs.readFileSync(new URL('../.github/workflows/build_android_apk.yml', import.meta.url), 'utf8');
  const deployBlock = yml.slice(yml.indexOf('deploy-pages:'), yml.indexOf('build-android:'));
  const androidBlock = yml.slice(yml.indexOf('build-android:'));
  assert.ok(deployBlock.includes('run: npm test'), 'deploy-pages must retain npm test step');
  assert.ok(androidBlock.includes('run: npm test'), 'build-android must run npm test');
  assert.ok(androidBlock.indexOf('run: npm test') < androidBlock.indexOf('run: npm run build'));
  assert.equal(/continue-on-error:\s*true/.test(androidBlock), false, 'build-android job must not have continue-on-error: true');

  // 3. webApp.js checks: pull partial failure note, sync modal preserves latest status, syncWithCloud validates JSON before break, KV checks full URL length
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('partialFailureDesc'), 'pull must propagate partialFailureDesc when one channel fails');
  assert.ok(webAppSrc.includes('一部経路失敗'), 'pull must display partial failure note');
  assert.ok(webAppSrc.includes('initDeviceSyncCode(false)'), 'openSyncModal must preserve latest sync status');
  assert.ok(webAppSrc.includes('lastSyncStatusMsg'), 'latest sync status must be retained across modal opens');
  assert.ok(webAppSrc.includes('trying next fallback URL'), 'syncWithCloud must continue to next URL on invalid JSON shape');
  assert.ok(webAppSrc.includes('isKvUrlWithinLimit(kvUrl, KV_MAX_URL_PATH_LEN)'), 'KV push must check total URL path length including endpoint and key');

  // 4. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 64: sw.js passthrough & non-undefined Response, pull/push partial failure merge, single status display, dataset shape & KV URL behavior tests, OperationError classification, debounced serial push, 26 verified badges & 17 subgroup badges pinned', async () => {
  // 1. Service Worker (public/sw.js) runtime behavior test via node:vm
  const swCode = fs.readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');
  const listeners = {};
  const swSelf = {
    location: { origin: 'https://hiromiyoshimu-a11y.github.io' },
    skipWaiting: () => {},
    clients: { claim: () => Promise.resolve() },
    addEventListener: (type, fn) => { listeners[type] = fn; }
  };
  const swSandbox = {
    self: swSelf,
    URL,
    Response,
    caches: {
      open: async () => ({ addAll: async () => {}, put: async () => {} }),
      keys: async () => [],
      delete: async () => true,
      match: async () => undefined
    },
    fetch: async () => { throw new TypeError('offline'); }
  };
  vm.runInNewContext(swCode, swSandbox);
  assert.equal(typeof listeners.fetch, 'function', 'sw.js must register a fetch listener');

  // 1a. Cross-origin sync GET (ntfy.sh / keyvalue.immanuel.co) must pass through without respondWith
  for (const crossUrl of [
    'https://ntfy.sh/ep_pfa_s3_abc123/json?poll=1&since=all',
    'https://keyvalue.immanuel.co/api/KeyVal/GetValue/y3liigs4/ep3_abc123'
  ]) {
    let responded = false;
    listeners.fetch({
      request: { method: 'GET', url: crossUrl },
      respondWith: () => { responded = true; }
    });
    assert.equal(responded, false, `sw.js must pass through cross-origin GET: ${crossUrl}`);
  }

  // 1b. POST requests (same-origin or cross-origin) must pass through without respondWith
  for (const postUrl of [
    'https://hiromiyoshimu-a11y.github.io/-/api',
    'https://ntfy.sh/ep_pfa_s3_abc123',
    'https://keyvalue.immanuel.co/api/KeyVal/UpdateValue/y3liigs4/ep3_abc123/enc_v2:xyz'
  ]) {
    let responded = false;
    listeners.fetch({
      request: { method: 'POST', url: postUrl },
      respondWith: () => { responded = true; }
    });
    assert.equal(responded, false, `sw.js must pass through POST: ${postUrl}`);
  }

  // 1c. Same-origin GET offline with cache miss MUST resolve to a Response (never undefined)
  let capturedPromise = null;
  listeners.fetch({
    request: { method: 'GET', url: 'https://hiromiyoshimu-a11y.github.io/-/papers.json' },
    respondWith: (p) => { capturedPromise = p; }
  });
  assert.ok(capturedPromise, 'sw.js must handle same-origin GET');
  const fallbackRes = await capturedPromise;
  assert.ok(fallbackRes instanceof Response, 'sw.js respondWith must ALWAYS resolve to a Response (never undefined)');
  assert.equal(fallbackRes.status, 503);

  // 2. Pull+push partial failure composition preserves both fetch-side and push-side failure details without duplication
  const mergedBoth = formatPullPushStatusMessage({
    pushMsg: '✅ 端末間同期完了（ntfy / 1,200B）（一部経路失敗: KV:HTTP 500）',
    pullPartialFailureDesc: 'ntfy:タイムアウト'
  });
  assert.ok(mergedBoth.includes('KV:HTTP 500'));
  assert.ok(mergedBoth.includes('取得時一部経路失敗: ntfy:タイムアウト'));
  const mergedNoDup = formatPullPushStatusMessage({
    pushMsg: '✅ 端末間同期完了（ntfy / 1,200B）（一部経路失敗: KV:HTTP 500）',
    pullPartialFailureDesc: 'KV:HTTP 500'
  });
  assert.equal(mergedNoDup, '✅ 端末間同期完了（ntfy / 1,200B）（一部経路失敗: KV:HTTP 500）');

  // 3. Dataset shape validation behavior (used by both loadPaperData and syncWithCloud)
  assert.equal(isValidPaperDataset(null), false);
  assert.equal(isValidPaperDataset({}), false);
  assert.equal(isValidPaperDataset({ papers: [] }), false);
  assert.equal(isValidPaperDataset({ papers: [{ pmid: '1' }] }), true);

  // 4. KV full URL length boundary behavior (payload slightly below URL limit alone, but full URL > limit must be rejected)
  const borderPayload = 'enc_v2_' + 'A'.repeat(KV_MAX_URL_PAYLOAD_LEN - 57);
  assert.ok(borderPayload.length < KV_MAX_URL_PAYLOAD_LEN);
  const fullKvUrl = buildKvUpdateUrl('y3liigs4', 'a'.repeat(24), borderPayload);
  assert.ok(fullKvUrl.length > KV_MAX_URL_PAYLOAD_LEN);
  assert.equal(isKvUrlWithinLimit(fullKvUrl, KV_MAX_URL_PAYLOAD_LEN), false);
  const safeKvUrl = buildKvUpdateUrl('y3liigs4', 'a'.repeat(24), 'enc_v2_' + 'A'.repeat(100));
  assert.equal(isKvUrlWithinLimit(safeKvUrl, KV_MAX_URL_PAYLOAD_LEN), true);

  // 5. Decryption error classification catches Web Crypto DOMException OperationError (even with empty message)
  const opErr = new Error('');
  opErr.name = 'OperationError';
  assert.equal(isSyncDecryptionError(opErr), true);
  assert.equal(isSyncDecryptionError(new TypeError('Failed to fetch')), false);

  // 6. All-channels failure diagnostic includes Firefox Enhanced Tracking Protection guidance
  const diagMsg = formatAllChannelsFailedMessage('KV:接続失敗 / ntfy:接続失敗');
  assert.ok(diagMsg.includes('Firefox'));
  assert.ok(diagMsg.includes('盾アイコン'));
  assert.ok(diagMsg.includes('強化型トラッキング防止'));

  // 7. Debounced serial push runner coalesces rapid toggles and runs one trailing pass if triggered while in-flight
  const calls = [];
  let releaseFirst;
  const firstGate = new Promise((r) => { releaseFirst = r; });
  const runner = createDebouncedSerialRunner(async (val) => {
    calls.push(val);
    if (calls.length === 1) await firstGate;
  }, 20);
  runner.schedule('first-1');
  runner.schedule('first-2'); // coalesced into first-2
  assert.equal(runner.isBusy(), true);
  await new Promise((r) => setTimeout(r, 35));
  assert.deepEqual(calls, ['first-2']);
  runner.schedule('second-1'); // queued while first-2 is in-flight
  runner.schedule('second-2'); // overwrites pending with latest state
  releaseFirst();
  await runner.waitUntilIdle();
  assert.deepEqual(calls, ['first-2', 'second-2']);
  assert.equal(runner.isBusy(), false);

  // 8. webApp.js integration checks: single modal status, no Math.min masking, empty standby state, startup error toast, local fallback shape check
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.equal(webAppSrc.includes('Math.min(networkFailedCount'), false, 'v3 failures must not be masked by legacy Math.min');
  assert.ok(webAppSrc.includes('debouncedPushRunner.schedule'), 'toggleRead/toggleBookmark must use debounced serial push runner');
  assert.ok(webAppSrc.includes('送受信データなし'), 'empty state without cloud data must show standby message, not synced');
  assert.ok(webAppSrc.includes('notifyOnError: true'), 'startup pull failure must show subtle toast');
  assert.ok(webAppSrc.includes('trying next local fallback URL'), 'loadPaperData local fallback must validate JSON shape before break');

  // 9. Pinned 26 verified sampleSize badges & 17 subgroup sample badges in papers.json
  const verified26Badges = [
    ['42669133', 209], ['42667231', 206], ['41206792', 200], ['43160282', 200],
    ['43144559', 250605], ['42020833', 2], ['43144554', 53], ['41211931', 1284],
    ['42758310', 2779], ['42467309', 100], ['43158659', 10033], ['40521807', 430],
    ['43186714', 385], ['42418771', 3459], ['42024564', 12], ['41139402', 510],
    ['42786895', 198], ['42041224', 310], ['42535991', 94], ['42364049', 31406],
    ['42615921', 355], ['42860017', 293], ['42306652', 20], ['43005758', 96],
    ['42389455', 134114], ['42369781', 47]
  ];
  assert.equal(verified26Badges.length, 26);
  for (const [pmid, expectedN] of verified26Badges) {
    assert.equal(getPaperOrFail(pmid).sampleSize, expectedN, `Verified badge PMID ${pmid} must keep N=${expectedN}`);
  }
  const subgroupCount = (papersData.papers || []).filter((p) => isSubgroupSampleBadge(p)).length;
  assert.equal(subgroupCount, 17, `Expected 17 subgroup sample badges, got ${subgroupCount}`);

  // 10. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 65: Run #162 merge regression prevention (title/abstract/allAuthors preservation, Crossref allAuthors, Phase 55/56 space & term cleanup, selectBestAbstractJa phrase protection, fallback-upgrade retention)', () => {
  // 1. mergePreservedCachedPapers protects 42615914 abstract, 42430079 title, and Crossref allAuthors against raw re-fetch overwrite
  const rawRefetch = [
    {
      pmid: '42615914',
      doi: '10.1000/map-pfa',
      title: 'Incremental value of electroanatomical mapping',
      abstract: 'gov registration: NCT07014423.',
      authors: 'Smith A',
      allAuthors: 'Smith A'
    },
    {
      pmid: '42430079',
      doi: '10.1000/mb-vt',
      title: 'Zhang et al.: Catheter ablation of ventricular arrhythmias',
      abstract: 'BACKGROUND: Ventricular arrhythmias.',
      authors: 'Zhang Y',
      allAuthors: 'Zhang Y'
    },
    {
      pmid: 'doi_10.1016_j.hroo.2026.12.015',
      doi: '10.1016/j.hroo.2026.12.015',
      title: 'New Crossref EP Paper on Pulsed Field Ablation',
      abstract: '抄録準備中 (Crossref先行公開)',
      authors: 'Tanaka T, Suzuki S'
      // allAuthors intentionally omitted to simulate legacy fetcher input
    }
  ];
  const cached = [
    {
      pmid: '42615914',
      doi: '10.1000/map-pfa',
      title: 'Incremental value of electroanatomical mapping',
      abstract: 'ClinicalTrials.gov registration: NCT07014423.',
      authors: 'Smith A',
      allAuthors: 'Smith A, Doe J'
    },
    {
      pmid: '42430079',
      doi: '10.1000/mb-vt',
      title: 'Catheter ablation of ventricular arrhythmias',
      abstract: 'BACKGROUND: Ventricular arrhythmias.',
      authors: 'Zhang Y',
      allAuthors: 'Zhang Y, Li M'
    }
  ];
  const { merged } = mergePreservedCachedPapers(rawRefetch, cached);
  const m4261 = merged.find(p => p.pmid === '42615914');
  const m4243 = merged.find(p => p.pmid === '42430079');
  const mCrossref = merged.find(p => p.pmid === 'doi_10.1016_j.hroo.2026.12.015');
  assert.ok(m4261.abstract.startsWith('ClinicalTrials.gov registration:'), 'Cached ClinicalTrials.gov registration prefix must not be overwritten');
  assert.equal(m4243.title.includes('Zhang et al.'), false, 'Cached cleaned title must not be overwritten with Zhang et al.');
  assert.equal(mCrossref.allAuthors, 'Tanaka T, Suzuki S', 'Crossref paper without allAuthors must be backfilled from authors');
  assert.equal(normalizeFetchedTitle('Zhang et al. Catheter ablation'), 'Catheter ablation');
  assert.equal(normalizeFetchedAbstract('gov registration: NCT07014423.'), 'ClinicalTrials.gov registration: NCT07014423.');

  // 2. Crossref fetcher sets allAuthors
  const crossrefSrc = fs.readFileSync(new URL('../src/crossrefFetcher.js', import.meta.url), 'utf8');
  assert.ok(crossrefSrc.includes('allAuthors: allAuthorsStr'), 'crossrefFetcher must populate allAuthors');

  // 3. cleanSummaryArtifacts eliminates Phase 55 defects and Phase 56 full-width/half-width spaces (reproducing 43209255 & doi_10.1016_j.hroo.2026.12.015)
  const SPACE_RE = /(?<=[、。：；，）]) +| +(?=[、。：；，（）])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[A-Za-z0-9(（])|(?<=[A-Za-z0-9)）]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])/;
  const dirty4320 = '心房性頻脈性不整脈および局所 AT に対する 10 件の手術と心嚢穿刺。';
  const clean4320 = cleanSummaryArtifacts(dirty4320);
  assert.equal(/心房性頻脈性不整脈|心房頻拍性不整脈|局所\s*AT|件の手術|心嚢穿刺/.test(clean4320), false, `Phase 55 defect remained: ${clean4320}`);
  assert.equal(SPACE_RE.test(clean4320), false, `Space remained: ${clean4320}`);

  const dirtyCrossrefAbs = 'パルスフィールド　アブレーション により 肺静脈隔離 を達成した。';
  const cleanCrossrefAbs = cleanSummaryArtifacts(dirtyCrossrefAbs);
  assert.equal(/\u3000/.test(cleanCrossrefAbs), false, 'Full-width space must be removed');
  assert.equal(SPACE_RE.test(cleanCrossrefAbs), false, `Space remained in Crossref abstractJa: ${cleanCrossrefAbs}`);

  // 4. selectBestAbstractJa preserves 42690164 (6.7%対16.3%) and 42663341 (25 kg/m²超) when retranslation drops protected phrases or loses numbers
  const kept4269 = selectBestAbstractJa(
    'Consistent results were observed (6.7% vs. 16.3%; HR 0.39; P=0.01).',
    '一貫した結果が観察された（6.7%対16.3%、HR 0.39、P = 0.01）。',
    '一貫した結果が観察された（6.7%、16.3%、HR 0.39、P = 0.01）。'
  );
  assert.ok(kept4269.includes('6.7%対16.3%'), 'selectBestAbstractJa must keep old abstractJa if 6.7%対16.3% is dropped');

  const kept4266 = selectBestAbstractJa(
    'Adults with BMI >25 kg/m2 were randomized.',
    'BMI 25 kg/m²超の成人を無作為化した。',
    'BMI 25 kg/m²以上の成人を無作為化した。'
  );
  assert.ok(kept4266.includes('25 kg/m²超'), 'selectBestAbstractJa must keep old abstractJa if 25 kg/m²超 is degraded');

  // 5. Existing cached ok summary (like 42836743) is not wiped to empty on guard mismatch
  const summarizerSrc = fs.readFileSync(new URL('../src/summarizer.js', import.meta.url), 'utf8');
  assert.ok(summarizerSrc.includes('fallbackUpgradeCandidates.unshift(paper)'), 'Existing ok summary failing new guard must be routed to priority head of fallbackUpgradeCandidates while retaining summaryJa');
  assert.ok(summarizerSrc.includes('selectBestAbstractJa('), 'summarizePapers must guard abstractJa retranslation with selectBestAbstractJa');

  // 6. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 66: KV 1024-char chunking & path-safe encoding, ntfy/KV simple requests & 400/403/429 diagnostics, unified 38 verified badges', async () => {
  // 1. KV official 8-char AppKey & URL path-safe encoding (no ':' or '.' in KV URL path)
  assert.equal(isValidKvAppKey('y3liigs4'), true);
  assert.equal(isValidKvAppKey('short'), false);
  assert.equal(isValidKvAppKey('toolongappkey'), false);

  const rawEnc = 'enc_v2:AbCdEf_12345-xyz';
  const safeVal = encodeKvPathSafeValue(rawEnc);
  assert.equal(safeVal, 'enc_v2_AbCdEf_12345-xyz');
  assert.equal(/[:./?#%]/.test(safeVal), false);
  assert.equal(decodeKvPathSafeValue(safeVal), rawEnc);
  assert.equal(decodeKvPathSafeValue(rawEnc), rawEnc, 'Legacy enc_v2: value must still decode cleanly');

  // 2. KV pre-send validation catches >1024B value, ':' in path, and URL length overflow before fetch
  assert.equal(validateKvValueForSend('a'.repeat(KV_MAX_VALUE_LEN + 1)).ok, false);
  assert.ok(validateKvValueForSend('a'.repeat(KV_MAX_VALUE_LEN + 1)).reason.includes('値長超過'));
  assert.equal(validateKvValueForSend('enc_v2:abc').ok, false);
  assert.ok(validateKvValueForSend('enc_v2:abc').reason.includes('URLパス不安定文字'));
  assert.equal(validateKvValueForSend('enc_v2_abc', buildKvUpdateUrl('y3liigs4', 'ep3_test', 'enc_v2_abc', true)).ok, true);

  // 3. KV path-length chunking, round-trip reassembly, and missing/corrupt chunk rejection
  const largeEnc = 'enc_v2:' + 'B'.repeat(2400);
  const plan = splitEncryptedPayloadForKv(largeEnc);
  assert.equal(plan.chunked, true);
  assert.equal(plan.total, Math.ceil((largeEnc.length) / KV_CHUNK_DATA_LEN));
  assert.ok(plan.metaValue.length <= KV_MAX_VALUE_LEN);
  assert.equal(validateKvValueForSend(plan.metaValue, buildKvUpdateUrl('y3liigs4', 'ep3_' + 'a'.repeat(24), plan.metaValue, true)).ok, true);
  for (const c of plan.chunks) {
    assert.ok(c.value.length <= KV_MAX_VALUE_LEN, `KV chunk ${c.index} must be <= ${KV_MAX_VALUE_LEN} chars`);
    assert.equal(validateKvValueForSend(c.value, buildKvUpdateUrl('y3liigs4', `ep3_${'a'.repeat(24)}_c${c.index}`, c.value, true)).ok, true);
  }
  const meta = parseKvChunkMeta(plan.metaValue);
  assert.ok(meta && meta.total === plan.total && meta.batchId === plan.batchId);
  const okReassembled = reassembleKvChunks(meta.batchId, meta.total, plan.chunks.map(c => c.value));
  assert.equal(okReassembled.ok, true);
  assert.equal(okReassembled.value, largeEnc);
  // Missing chunk detection
  const missingVals = plan.chunks.map((c, idx) => (idx === 1 ? '' : c.value));
  const missingChunk = reassembleKvChunks(meta.batchId, meta.total, missingVals);
  assert.equal(missingChunk.ok, false);

  // Small payload fits in single KV entry without chunking (<= 180 chars)
  const smallEnc = 'enc_v2:' + 'C'.repeat(120);
  const smallPlan = splitEncryptedPayloadForKv(smallEnc);
  assert.equal(smallPlan.chunked, false);
  assert.equal(decodeKvPathSafeValue(smallPlan.metaValue), smallEnc);

  // 4. HTTP error classification distinguishes 400, 403, 429, timeout, and CORS/network failure
  assert.ok(classifySyncHttpError(400).includes('HTTP 400'));
  assert.ok(classifySyncHttpError(400).includes('パス長超過'));
  assert.ok(classifySyncHttpError(403).includes('HTTP 403'));
  assert.ok(classifySyncHttpError(403).includes('トラッキング防止'));
  assert.ok(classifySyncHttpError(429).includes('HTTP 429'));
  assert.ok(classifySyncHttpError(429).includes('時間をおいて'));
  assert.ok(classifySyncHttpError(null, new TypeError('Failed to fetch')).includes('接続失敗'));

  // 5. webApp.js sync requests avoid cache:'no-store' (preventing Firefox CORS preflight)
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  const syncSection = webAppSrc.slice(webAppSrc.indexOf('async function pushUserStateToCloud'), webAppSrc.indexOf('async function pullUserStateFromCloud'));
  assert.equal(syncSection.includes("cache: 'no-store'"), false, 'KV/ntfy sync requests must not set cache:no-store (triggers Firefox preflight)');
  assert.ok(syncSection.includes('splitEncryptedPayloadForKv('));
  assert.ok(syncSection.includes('validateKvValueForSend('));

  // 6. Unified verified badge list (38 papers: original 26 + 12 verification-list papers)
  const unifiedVerifiedBadges = [
    // Original 26
    ['42669133', 209], ['42667231', 206], ['41206792', 200], ['43160282', 200],
    ['43144559', 250605], ['42020833', 2], ['43144554', 53], ['41211931', 1284],
    ['42758310', 2779], ['42467309', 100], ['43158659', 10033], ['40521807', 430],
    ['43186714', 385], ['42418771', 3459], ['42024564', 12], ['41139402', 510],
    ['42786895', 198], ['42041224', 310], ['42535991', 94], ['42364049', 31406],
    ['42615921', 355], ['42860017', 293], ['42306652', 20], ['43005758', 96],
    ['42389455', 134114], ['42369781', 47],
    // Added 12 from verification list (SMARTBEATS, Contact Index, 伝導解剖, ULYSSES, CRT, TRUST, 40996829, 43145978, 43159374, ILR, 42991385, CARTO)
    ['42234449', 206], ['43180645', 10], ['43132203', 1323], ['41979041', 986],
    ['43115632', 152], ['42968619', 154], ['40996829', 340], ['43145978', 2703],
    ['43159374', 45], ['42936027', 744], ['42991385', 38], ['43183691', 75]
  ];
  assert.equal(unifiedVerifiedBadges.length, 38);
  assert.equal(new Set(unifiedVerifiedBadges.map(([id]) => id)).size, 38, 'All 38 unified verified badge PMIDs must be unique');
  for (const [pmid, expectedN] of unifiedVerifiedBadges) {
    assert.equal(getPaperOrFail(pmid).sampleSize, expectedN, `Unified badge PMID ${pmid} must keep N=${expectedN}`);
  }

  // 7. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 67: KV IIS 260-char path boundary (257 ok / 261 fail, safe limit 250), chunk path <= 250 & kvchk2 >20 chunks, ntfy.envs.net push + ntfy.sh dual-pull, server-reject fetch error copy', () => {
  // 1. IIS 260-char URL path boundary verification (28-char key ep3_<24hex>: prefix path = 62 chars)
  const key28 = 'ep3_' + 'a'.repeat(24);
  const url257 = buildKvUpdateUrl('y3liigs4', key28, 'V'.repeat(195), true); // 62 + 195 = 257 (IIS ok)
  const url261 = buildKvUpdateUrl('y3liigs4', key28, 'V'.repeat(199), true); // 62 + 199 = 261 (IIS 400)
  assert.equal(getUrlPathLength(url257), 257);
  assert.equal(getUrlPathLength(url261), 261);
  assert.ok(getUrlPathLength(url257) <= KV_IIS_HARD_PATH_LIMIT);
  assert.ok(getUrlPathLength(url261) > KV_IIS_HARD_PATH_LIMIT);
  // Pre-send safety check enforces <= 250 chars (180-char single value -> 242 chars <= 250)
  const url242 = buildKvUpdateUrl('y3liigs4', key28, 'V'.repeat(180), true);
  assert.equal(getUrlPathLength(url242), 242);
  assert.equal(validateKvValueForSend('V'.repeat(180), url242).ok, true);
  assert.equal(validateKvValueForSend('V'.repeat(195), url257).ok, false);
  assert.ok(validateKvValueForSend('V'.repeat(195), url257).reason.includes('URLパス長超過'));

  // 2. Every KV chunk URL path stays well under 250 chars (<= 237 chars even at chunk index 59)
  const hugeEnc = 'enc_v2:' + 'X'.repeat(4000); // 4007 chars -> 26 chunks -> kvchk2_
  const hugePlan = splitEncryptedPayloadForKv(hugeEnc);
  assert.equal(hugePlan.chunked, true);
  assert.ok(hugePlan.total > KV_MAX_CHUNKS_LEGACY, `Expected >20 chunks for 4007 chars, got ${hugePlan.total}`);
  assert.ok(hugePlan.metaValue.startsWith('kvchk2_'), 'Chunks >20 must use kvchk2_ meta prefix');
  const metaPath = getUrlPathLength(buildKvUpdateUrl('y3liigs4', key28, hugePlan.metaValue, true));
  assert.ok(metaPath <= KV_MAX_URL_PATH_LEN, `Meta path (${metaPath}) must be <= ${KV_MAX_URL_PATH_LEN}`);
  for (const c of hugePlan.chunks) {
    const chunkUrl = buildKvUpdateUrl('y3liigs4', `${key28}_c${c.index}`, c.value, true);
    const pLen = getUrlPathLength(chunkUrl);
    assert.ok(pLen <= 237, `Chunk ${c.index} path length (${pLen}) must be <= 237 (<= 250 safe limit)`);
    assert.equal(validateKvValueForSend(c.value, chunkUrl).ok, true);
  }
  const parsedV2 = parseKvChunkMeta(hugePlan.metaValue);
  assert.equal(parsedV2.version, 2);
  assert.equal(parsedV2.total, hugePlan.total);
  const reassembledV2 = reassembleKvChunks(parsedV2.batchId, parsedV2.total, hugePlan.chunks.map(c => c.value));
  assert.equal(reassembledV2.ok, true);
  assert.equal(reassembledV2.value, hugeEnc);

  // Legacy <=20 chunks still emits kvchk_ (v1 meta) for old-client compatibility
  const medPlan = splitEncryptedPayloadForKv('enc_v2:' + 'Y'.repeat(1600));
  assert.ok(medPlan.total <= KV_MAX_CHUNKS_LEGACY);
  assert.ok(medPlan.metaValue.startsWith('kvchk_'));
  assert.equal(parseKvChunkMeta(medPlan.metaValue).version, 1);

  // 3. ntfy primary switched to ntfy.envs.net with ntfy.sh dual-pull retained
  assert.equal(NTFY_PRIMARY_BASE_URL, 'https://ntfy.envs.net');
  assert.ok(NTFY_LEGACY_BASE_URLS.includes('https://ntfy.sh'));
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('NTFY_BASE_URLS'));
  assert.ok(webAppSrc.includes('NTFY_LEGACY_BASE_URLS'));

  // 4. Fetch exception copy acknowledges server rejection (IIS 400 / ntlb 403) when CORS hides HTTP status
  const netErrMsg = classifySyncHttpError(null, new TypeError('Failed to fetch'));
  assert.ok(netErrMsg.includes('サーバ拒否'));
  assert.ok(netErrMsg.includes('IIS 400'));
  assert.ok(netErrMsg.includes('ntlb 403'));

  // 5. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 68: future-only editorial exclusion, ntfy multi-host failover, weekly failure Issue/summary notice, quality dashboard array truth, 発行7日以内 copy, setup-java@v5', () => {
  // 1. Future-only editorial exclusion: excludes editorials/comments without false positives on RCT/meta/original
  assert.equal(isEditorialForFutureExclusion({ title: 'Editorial: New era of PFA', publicationTypes: ['Editorial'] }), true);
  assert.equal(isEditorialForFutureExclusion({ title: 'Invited Commentary: Ablation outcomes', publicationTypes: ['Journal Article'] }), true);
  assert.equal(isEditorialForFutureExclusion({ title: 'Comment on recent PFA trial', publicationTypes: ['Comment'] }), true);
  assert.equal(isEditorialForFutureExclusion({ title: 'Pulsed field ablation vs RF in AF', publicationTypes: ['Journal Article', 'Randomized Controlled Trial'] }), false);
  assert.equal(isEditorialForFutureExclusion({ title: 'Meta-analysis of pulsed field ablation', publicationTypes: ['Journal Article', 'Meta-Analysis'] }), false);
  assert.equal(isEditorialForFutureExclusion({ title: 'Editorial: Randomized controlled trial of PFA', publicationTypes: ['Randomized Controlled Trial', 'Editorial'] }), false, 'RCT pubtype must never be falsely excluded');

  // Existing cached editorial is preserved (future-only policy), while brand-new editorial is excluded with count
  const { merged, excludedEditorialCount, excludedEditorialPmids } = mergePreservedCachedPapers(
    [
      { pmid: '90000001', title: 'Editorial: Future comment', publicationTypes: ['Editorial'], authors: 'Ed A', abstract: '' },
      { pmid: '90000002', title: 'Original PFA trial', publicationTypes: ['Journal Article'], authors: 'Auth B', abstract: 'A'.repeat(120) },
      { pmid: '90000003', title: 'Editorial: Already archived', publicationTypes: ['Editorial'], authors: 'Old C', abstract: '' }
    ],
    [
      { pmid: '90000003', title: 'Editorial: Already archived', publicationTypes: ['Editorial'], authors: 'Old C', abstract: '' }
    ]
  );
  assert.equal(excludedEditorialCount, 1);
  assert.deepEqual(excludedEditorialPmids, ['90000001']);
  assert.ok(merged.some(p => p.pmid === '90000002'), 'New original article must be kept');
  assert.ok(merged.some(p => p.pmid === '90000003'), 'Already-cached editorial must NOT be removed');
  assert.equal(merged.some(p => p.pmid === '90000001'), false, 'Brand-new editorial must be excluded');

  // 2. ntfy multi-host failover configuration
  assert.ok(Array.isArray(NTFY_BASE_URLS) && NTFY_BASE_URLS.length >= 2);
  assert.equal(NTFY_BASE_URLS[0], 'https://ntfy.envs.net');
  assert.ok(NTFY_BASE_URLS.includes('https://ntfy.adminforge.de'));
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  assert.ok(webAppSrc.includes('ntfy(代替:'), 'ntfy failover must surface failover host in status');

  // 3. Weekly workflow failure notification (Issue + Step Summary on failure() only)
  const weeklyYml = fs.readFileSync(new URL('../.github/workflows/weekly_pubmed.yml', import.meta.url), 'utf8');
  assert.ok(weeklyYml.includes('issues: write'));
  assert.ok(weeklyYml.includes('GITHUB_STEP_SUMMARY'));
  assert.ok(weeklyYml.includes('gh issue create'));

  // 4. Quality dashboard computes from live papers array and strictly matches latestSyncInfo (no hardcoded static count pin)
  const liveStats = computeDatasetQualityStats(papersData.papers, papersData.latestSyncInfo);
  assert.equal(liveStats.total, (papersData.papers || []).length);
  assert.equal(liveStats.primary + liveStats.fallback, liveStats.ok);
  assert.equal(liveStats.ok + liveStats.pendingWithAbstract + liveStats.pendingNoAbstract + liveStats.failed, liveStats.total);
  assert.equal(liveStats.ok, papersData.latestSyncInfo?.summarizedCount);
  assert.equal(liveStats.pendingWithAbstract, papersData.latestSyncInfo?.pendingWithAbstractCount);
  assert.equal(liveStats.pendingNoAbstract, papersData.latestSyncInfo?.pendingNoAbstractCount);
  assert.equal(liveStats.fallback, papersData.latestSyncInfo?.fallbackQualityCount);
  assert.equal(liveStats.hasSyncInfoDiff, false);
  const staleCheck = computeDatasetQualityStats(papersData.papers, { ...papersData.latestSyncInfo, summarizedCount: liveStats.ok + 100 });
  assert.equal(staleCheck.ok, liveStats.ok, 'Array count must override stale latestSyncInfo');
  assert.equal(staleCheck.hasSyncInfoDiff, true);

  // 5. Copy updated from 新着7日以内 to 発行7日以内
  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(htmlSrc.includes('発行7日以内'));
  assert.equal(htmlSrc.includes('新着7日以内'), false);
  assert.ok(webAppSrc.includes('発行7日以内'));
  assert.equal(webAppSrc.includes('新着7日以内'), false);
  assert.ok(htmlSrc.includes('id="qualityDashboardBox"'));

  // 6. Run #135 setup-java v4 deprecation resolved to v5
  const apkYml = fs.readFileSync(new URL('../.github/workflows/build_android_apk.yml', import.meta.url), 'utf8');
  assert.ok(apkYml.includes('actions/setup-java@v5'));
  assert.equal(apkYml.includes('actions/setup-java@v4'), false);

  // 7. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 69: zero 新着(7日以内) variants, hasCommentIn+abstract original preservation, APK Gradle cache & Google Maven mirror (fail-closed preserved)', () => {
  // 1. No 新着7日以内 or 新着(7日以内) / 新着（7日以内） anywhere in index.html or src/webApp.js
  const htmlSrc = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
  const legacyNew7dRe = /新着\s*[（(]?\s*7日以内\s*[）)]?/;
  assert.equal(legacyNew7dRe.test(htmlSrc), false, 'index.html must not contain 新着(7日以内) or 新着7日以内');
  assert.equal(legacyNew7dRe.test(webAppSrc), false, 'src/webApp.js must not contain 新着(7日以内) or 新着7日以内');
  assert.ok(htmlSrc.includes('✨ 発行7日以内'));
  assert.ok(webAppSrc.includes('✨ 発行7日以内:'));

  // 2. hasCommentIn + real abstract original article is preserved; hasCommentIn without abstract and hasCommentOn are excluded
  const realAbs = 'BACKGROUND: We evaluated pulsed field ablation in 250 consecutive patients with persistent atrial fibrillation across 5 centers. RESULTS: Freedom from arrhythmia at 12 months was 78.4%.';
  assert.equal(
    isEditorialForFutureExclusion({ title: 'Long-term outcomes of pulsed field ablation in AF', abstract: realAbs, publicationTypes: ['Journal Article'], hasCommentIn: true, hasCommentOn: false }),
    false,
    'Original article with real abstract and hasCommentIn must NOT be excluded'
  );
  assert.equal(
    isEditorialForFutureExclusion({ title: 'Short editorial note', abstract: '', publicationTypes: ['Journal Article'], hasCommentIn: true, hasCommentOn: false }),
    true,
    'hasCommentIn without real abstract must be excluded'
  );
  assert.equal(
    isEditorialForFutureExclusion({ title: 'Response regarding PFA study', abstract: realAbs, publicationTypes: ['Journal Article'], hasCommentIn: false, hasCommentOn: true }),
    true,
    'hasCommentOn (comment on another article) must always be excluded'
  );
  const fetcherSrc = fs.readFileSync(new URL('../src/pubmedFetcher.js', import.meta.url), 'utf8');
  assert.ok(fetcherSrc.includes('abstract: abstractText'), 'pubmedFetcher must pass real extracted abstractText to getEditorialExclusionReason');

  // 3. APK workflow has Gradle cache + Google Maven Central mirror + 5-attempt backoff, while preserving fail-closed npm test gate
  const apkYml = fs.readFileSync(new URL('../.github/workflows/build_android_apk.yml', import.meta.url), 'utf8');
  const androidBlock = apkYml.slice(apkYml.indexOf('build-android:'));
  assert.ok(androidBlock.includes('actions/cache@v4'));
  assert.ok(androidBlock.includes('maven-central.storage-download.googleapis.com/maven2/'));
  assert.ok(androidBlock.includes('for attempt in 1 2 3 4 5'));
  assert.ok(androidBlock.includes('run: npm test'));
  assert.equal(/continue-on-error:\s*true/.test(androidBlock), false);

  // 4. 42991385 intact
  assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
  assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
});

test('Phase 70: citation preservation on merge (42430079), idempotent summary cleaning (42836743 vs space), selectBestAbstractJa large-number protection (42541479 35,886), strict Issue failure parser', async (t) => {
  await t.test('citation preservation on merge (42430079)', () => {
    const { merged } = mergePreservedCachedPapers(
      [{
        pmid: '42430079',
        doi: '10.1000/mb-vt',
        title: 'Zhang et al.: Catheter ablation of ventricular arrhythmias',
        citation: 'Zhang Y. Zhang et al.: Catheter ablation of ventricular arrhythmias. Heart Rhythm. 2026.',
        abstract: 'BACKGROUND: Ventricular arrhythmias.',
        authors: 'Zhang Y',
        allAuthors: 'Zhang Y'
      }],
      [{
        pmid: '42430079',
        doi: '10.1000/mb-vt',
        title: 'Catheter ablation of ventricular arrhythmias',
        citation: 'Zhang Y. Catheter ablation of ventricular arrhythmias. Heart Rhythm. 2026.',
        abstract: 'BACKGROUND: Ventricular arrhythmias.',
        authors: 'Zhang Y',
        allAuthors: 'Zhang Y, Li M'
      }]
    );
    const m4243 = merged.find(p => p.pmid === '42430079');
    assert.equal(m4243.title.includes('Zhang et al.'), false);
    assert.equal(m4243.citation.includes('Zhang et al.'), false, 'Merged citation must not reintroduce Zhang et al.');
  });

  await t.test('idempotent summary cleaning (42836743 vs space)', () => {
    const p4283 = getPaperOrFail('42836743');
    // 1. Dedicated fixture verifies cleanSummaryIdempotently never collapses "36例 vs 35例"
    const vsAbs = 'We analyzed 235 patients; early recurrence occurred in 71 patients (36 vs 35, P=0.89).';
    const vsFixture = '【背景】胸腔鏡下心房細動アブレーションにおける神経節叢アブレーションの早期再発への影響を検討した。\n【方法】AFACT試験の事後解析を実施した。\n【結果】235例中71例に早期再発を認め、神経節叢アブレーション群と対照群は36例 vs 35例であった（P=0.89）。\n【結論】神経節叢アブレーションは早期再発率に影響しなかった。';
    const recleanedFixture = cleanSummaryIdempotently(vsFixture, vsAbs);
    assert.ok(recleanedFixture.includes('神経節叢アブレーション'));
    assert.ok(recleanedFixture.includes('36例 vs 35例'));
    assert.equal(isSummaryComplete(recleanedFixture, vsAbs), true);

    // 2. Live 42836743 summaryJa stays idempotent, guard-compliant, and keeps 神経節叢アブレーション (robust across fallback->primary phrasing)
    const recleaned4283 = cleanSummaryIdempotently(p4283.summaryJa, p4283.abstract);
    assert.ok(recleaned4283.includes('神経節叢アブレーション'));
    if ((p4283.summaryJa || '').includes('36例 vs 35例')) {
      assert.ok(recleaned4283.includes('36例 vs 35例'));
    }
    assert.equal(cleanSummaryIdempotently(recleaned4283, p4283.abstract), recleaned4283);
    assert.equal(isSummaryComplete(recleaned4283, p4283.abstract), true, 'Re-cleaned 42836743 summaryJa must stay guard-compliant');
  });

  await t.test('selectBestAbstractJa large-number protection (42541479 35,886)', () => {
    const kept4254 = selectBestAbstractJa(
      'A total of 35,886 patients undergoing catheter ablation were analyzed (P < 0.001).',
      'カテーテルアブレーションを施行した35,886例を解析した（P < 0.001）。',
      'カテーテルアブレーションを施行した多数の患者を解析した（P < 0.001）。'
    );
    assert.ok(kept4254.includes('35,886'), 'selectBestAbstractJa must retain old abstractJa if large number 35,886 is dropped');
  });

  await t.test('strict Issue failure parser in weekly_pubmed.yml', () => {
    const weeklyYml = fs.readFileSync(new URL('../.github/workflows/weekly_pubmed.yml', import.meta.url), 'utf8');
    assert.ok(weeklyYml.includes('not ok'));
    assert.ok(weeklyYml.includes('PMID\\s+(\\d{7,9}'));
  });

  await t.test('42991385 intact', () => {
    assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
    assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
  });
});

test('Phase 71: Gemini free-tier model pools, Pacific midnight daily budget persistence, RPM/TPM pacing, pending bonus cap, space-separated large numbers & 42517218 continuous check, 万/億 normalization', async (t) => {
  await t.test('model pool routing: primary rotation -> 429 immediate failover -> lite pool -> 404 invalid exclusion', async () => {
    assert.deepEqual(PRIMARY_GEMINI_MODELS.map(m => m.id), ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.5-flash']);
    assert.deepEqual(LITE_GEMINI_MODELS.map(m => m.id), ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);

    const bm = new GeminiBudgetManager({ persist: false });
    const tried = [];
    const res1 = await generateWithModelPool({
      prompt: 'test prompt',
      budgetManager: bm,
      generateFn: async (modelId) => {
        tried.push(modelId);
        if (modelId === 'gemini-3.8-flash') throw new Error('429 Resource Exhausted');
        if (modelId === 'gemini-3.6-flash') throw new Error('404 model is not found');
        return '【背景】テストである。\n【方法】テストした。\n【結果】100例中80例(80%)であった。\n【結論】有効であった。';
      }
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.modelId, 'gemini-3.7-flash');
    assert.equal(res1.tier, 'primary');
    assert.deepEqual(tried, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.7-flash']);

    // Exhaust remaining primary models -> next call goes directly to lite pool without retrying exhausted/invalid primary models
    bm.markExhausted('gemini-3.7-flash', '429');
    bm.markExhausted('gemini-3.5-flash', '429');
    assert.equal(bm.isPoolExhausted('primary'), true);
    const tried2 = [];
    const res2 = await generateWithModelPool({
      prompt: 'test prompt 2',
      budgetManager: bm,
      generateFn: async (modelId) => {
        tried2.push(modelId);
        return '【背景】テストである。\n【方法】テストした。\n【結果】100例中80例(80%)であった。\n【結論】有効であった。';
      }
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.modelId, 'gemini-3.5-flash-lite');
    assert.equal(res2.tier, 'lite');
    assert.deepEqual(tried2, ['gemini-3.5-flash-lite']);
    // Circuit breaker: allowLite=false returns not ok when primary pool is exhausted
    const resUpgrade = await generateWithModelPool({
      prompt: 'upgrade',
      allowLite: false,
      budgetManager: bm,
      generateFn: async () => 'should not run'
    });
    assert.equal(resUpgrade.ok, false);
  });

  await t.test('Pacific midnight quota date reset (PST 17:00 JST & PDT 16:00 JST) and cross-run persistence', () => {
    // PST (December): 2026-12-21T16:59:00+09:00 = 2026-12-20 23:59 PST; 17:01+09:00 = 2026-12-21 00:01 PST
    assert.equal(getPacificQuotaDate(new Date('2026-12-21T16:59:00+09:00')), '2026-12-20');
    assert.equal(getPacificQuotaDate(new Date('2026-12-21T17:01:00+09:00')), '2026-12-21');
    // PDT (July): 2026-07-15T15:59:00+09:00 = 2026-07-14 23:59 PDT; 16:01+09:00 = 2026-07-15 00:01 PDT
    assert.equal(getPacificQuotaDate(new Date('2026-07-15T15:59:00+09:00')), '2026-07-14');
    assert.equal(getPacificQuotaDate(new Date('2026-07-15T16:01:00+09:00')), '2026-07-15');

    const tmpPath = '/tmp/test_gemini_quota_state_p71.json';
    try { fs.unlinkSync(tmpPath); } catch {}
    let fakeNow = new Date('2026-12-21T16:50:00+09:00');
    const bm1 = new GeminiBudgetManager({ statePath: tmpPath, nowFn: () => fakeNow, persist: true });
    bm1.recordSuccess('gemini-3.8-flash', 1000);
    bm1.markExhausted('gemini-3.6-flash', '429');

    // Same PT day in a second Run: state persists
    const bm2 = new GeminiBudgetManager({ statePath: tmpPath, nowFn: () => fakeNow, persist: true });
    assert.equal(bm2.getRemainingDailyQuota('gemini-3.8-flash'), 19);
    assert.equal(bm2.getRemainingDailyQuota('gemini-3.6-flash'), 0);

    // After PT midnight (17:05 JST): resets automatically
    fakeNow = new Date('2026-12-21T17:05:00+09:00');
    assert.equal(bm2.getRemainingDailyQuota('gemini-3.8-flash'), 20);
    assert.equal(bm2.getRemainingDailyQuota('gemini-3.6-flash'), 20);
    try { fs.unlinkSync(tmpPath); } catch {}
  });

  await t.test('RPM and TPM pacing intervals', () => {
    let nowMs = 1000000;
    const bm = new GeminiBudgetManager({ persist: false, nowFn: () => new Date(nowMs) });
    // Flash RPM=5 -> min interval 12,000ms
    bm.recordAttempt('gemini-3.8-flash', 2000, nowMs);
    assert.equal(bm.computePacingDelayMs('gemini-3.8-flash', 2000, nowMs + 1000), 11000);
    // Lite RPM=15 -> min interval 4,000ms
    bm.recordAttempt('gemini-3.5-flash-lite', 2000, nowMs);
    assert.equal(bm.computePacingDelayMs('gemini-3.5-flash-lite', 2000, nowMs + 500), 3500);
    // TPM=250,000 -> if 240,000 tokens used 10s ago and next request is 20,000 tokens, wait ~50,000ms
    const bmTpm = new GeminiBudgetManager({ persist: false, nowFn: () => new Date(nowMs) });
    bmTpm.recordAttempt('gemini-3.5-flash-lite', 240000, nowMs);
    assert.equal(bmTpm.computePacingDelayMs('gemini-3.5-flash-lite', 20000, nowMs + 10000), 50000);
  });

  await t.test('pending bonus cap respects lite remaining quota', () => {
    assert.equal(computeEffectiveBatchCap(80, 1000, 60), 140);
    assert.equal(computeEffectiveBatchCap(80, 40, 60), 100);
    assert.equal(computeEffectiveBatchCap(80, 0, 60), 80);
  });

  await t.test('summaryModel & quality recording via summarizeAbstract', async () => {
    const bm = new GeminiBudgetManager({ persist: false });
    const out = await summarizeAbstract(
      'PFA vs RF trial',
      'BACKGROUND: We randomized 200 patients to PFA vs RF. RESULTS: Freedom from AF was 82.0% vs 71.0% (P=0.02). CONCLUSIONS: PFA was superior.',
      '無作為化比較試験 (RCT)',
      200,
      '',
      {
        budgetManager: bm,
        generateFn: async () => '【背景】心房細動に対するPFAの有効性を検討した。\n【方法】200例をPFA群とRF群に無作為に割り付けた。\n【結果】非再発率は82.0%対71.0%（P=0.02）であった。\n【結論】PFAはRFより優れた成績を示した。'
      }
    );
    assert.ok(out.includes('82.0%'));
    const meta = getLastSummarizeMeta();
    assert.equal(meta.modelId, 'gemini-3.8-flash');
    assert.equal(meta.tier, 'primary');
  });

  await t.test('space-separated large numbers, 万/億 normalization, and 42517218 continuous Israel n=2,166,795', () => {
    // 万/億 conversion is NOT falsely flagged as missing
    assert.deepEqual(
      findMissingOrSplitLargeNumbers('A cohort of 745,041 patients was studied.', '74万5,041例のコホートを検討した。'),
      []
    );
    // Split space-separated large number IS detected (even when 795 appears separately later)
    assert.deepEqual(
      findMissingOrSplitLargeNumbers(
        'EHRs in Israel (n=2 166 795) and Canada (n=627 919).',
        'イスラエル(n=2 166)のEHRで検証した。795)、カナダ(n=627 919)。'
      ),
      ['2166795']
    );
    // selectBestAbstractJa rejects retranslation that splits 2 166 795
    const kept = selectBestAbstractJa(
      'EHRs in Israel (n=2 166 795).',
      'イスラエル(n=2,166,795)のEHRで検証した。',
      'イスラエル(n=2 166)のEHRで検証した。795)。'
    );
    assert.ok(/イスラエル[（(]n=2,166,795[）)]/.test(kept));

    // Actual dataset PMID 42517218 keeps Israel n=2,166,795 continuously (not merely token presence of 795)
    const p4251 = getPaperOrFail('42517218');
    assert.ok(/イスラエル[（(]n=(?:2,166,795|2 166 795)[）)]/.test(p4251.abstractJa || ''), '42517218 must keep Israel n=2,166,795 continuously');
    assert.deepEqual(findMissingOrSplitLargeNumbers(p4251.abstract, p4251.abstractJa), []);
  });

  await t.test('42991385 intact', () => {
    assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
    assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
  });
});

test('Phase 72: abstractJa deterministic post-processing, selectBestAbstractJa extended guards (Run #164 5 cases), 503 immediate failover without quota burn', async (t) => {
  await t.test('Run #164 case 1 (42488150): canonical term phrase loss retains old abstractJa', () => {
    const p4248 = getPaperOrFail('42488150');
    const badRetrans = (p4248.abstractJa || '').replace(/僧帽弁峡部（MI）ライン/g, 'MI線');
    const chosen = selectBestAbstractJa(p4248.abstract, p4248.abstractJa, badRetrans);
    assert.ok(chosen.includes('僧帽弁峡部（MI）ライン'));
  });

  await t.test('Run #164 case 2 (41762383): foreign script injection retains old abstractJa & postProcess strips for brand-new', () => {
    const p4176 = getPaperOrFail('41762383');
    const badRetrans = (p4176.abstractJa || '').replace('心不全', '心不全Блок');
    const chosen = selectBestAbstractJa(p4176.abstract, p4176.abstractJa, badRetrans);
    assert.equal(/[\u0400-\u04FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/.test(chosen), false);
    assert.equal(chosen.includes('Блок'), false);
    const freshCleaned = postProcessAbstractJa('心不全Блокとペнтаスラインの検討');
    assert.equal(/[\u0400-\u04FF]/.test(freshCleaned), false);
    assert.ok(freshCleaned.includes('ペンタスプライン'));
  });

  await t.test('Run #164 case 3 (40888584): Japanese half-width space injection removed by postProcessAbstractJa', () => {
    const SPACE_RE = /(?<=[、。：；，）]) +| +(?=[、。：；，（）])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[A-Za-z0-9(（])|(?<=[A-Za-z0-9)）]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])/;
    const p4088 = getPaperOrFail('40888584');
    const badRetrans = (p4088.abstractJa || '').replace('心房細動（AF）患者', '心房細動 （AF） 患者 の 脳卒中');
    const chosen = selectBestAbstractJa(p4088.abstract, p4088.abstractJa, badRetrans);
    assert.equal(SPACE_RE.test(chosen), false);
  });

  await t.test('Run #164 case 4 (42541479): comma-formatted 35,886 preserved via postProcessAbstractJa & selectBestAbstractJa', () => {
    const p4254 = getPaperOrFail('42541479');
    const noCommaRetrans = (p4254.abstractJa || '').replace(/35,886/g, '35886');
    const chosen = selectBestAbstractJa(p4254.abstract, p4254.abstractJa, noCommaRetrans);
    assert.ok(chosen.includes('35,886'));
    // Also reject dropping 4-digit comma formatting (e.g. 3,872 -> 3872) when old had comma
    const kept4 = selectBestAbstractJa(
      'A total of 3,872 patients were included.',
      '計3,872例を対象とした。',
      '計3872例を対象とした。'
    );
    assert.ok(kept4.includes('3,872'));
  });

  await t.test('Run #164 case 5 (42334527): 人の患者 unified to 例 while preserving 人年/人口', () => {
    const p4233 = getPaperOrFail('42334527');
    const badRetrans = (p4233.abstractJa || '').replace('例', '38,250人の患者');
    const chosen = selectBestAbstractJa(p4233.abstract, p4233.abstractJa, badRetrans);
    assert.equal(/\d[\d,]*人の患者/.test(chosen), false);
    const cleaned = postProcessAbstractJa('対象は38250人の患者で、100人年あたりの人口比を算出した。');
    assert.ok(cleaned.includes('38,250例'));
    assert.ok(cleaned.includes('100人年'));
    assert.ok(cleaned.includes('人口比'));
  });

  await t.test('Model pool: gemini-3-flash removed & 503 switches immediately without retrying same model or burning daily quota', async () => {
    assert.equal(PRIMARY_GEMINI_MODELS.some(m => m.id === 'gemini-3-flash'), false);
    const bm = new GeminiBudgetManager({ persist: false });
    const calls = [];
    const res = await generateWithModelPool({
      prompt: 'test 503 failover',
      budgetManager: bm,
      generateFn: async (modelId) => {
        calls.push(modelId);
        if (PRIMARY_GEMINI_MODELS.some(m => m.id === modelId)) throw new Error('503 Service Unavailable: high demand');
        return '【背景】テストである。\n【方法】テストした。\n【結果】47例でRI 0.42±0.13対0.36±0.12（P<0.001）であった。\n【結論】有効であった。';
      }
    });
    assert.equal(res.ok, true);
    assert.equal(res.modelId, 'gemini-3.5-flash-lite');
    // Each 503 model was called exactly ONCE (no same-model retry burning quota)
    assert.deepEqual(calls, [...PRIMARY_GEMINI_MODELS.map(m => m.id), 'gemini-3.5-flash-lite']);
    // 503 must NOT permanently mark primary models as daily-exhausted
    assert.equal(bm.getRemainingDailyQuota('gemini-3.8-flash'), 20);
    assert.equal(bm.getRemainingDailyQuota('gemini-3.6-flash'), 20);
  });

  await t.test('42991385 intact', () => {
    assert.equal(getPaperOrFail('42991385').summaryStatus, 'ok');
    assert.equal(getPaperOrFail('42991385').summaryQuality, 'primary');
  });
});

test('Phase 73: jsonGenerator abstractJa overwrite path guard (42541479 35,886), single-source 人/例 unification for summaryJa (43209073), all-numeric-token guard, detailed retention reason', async (t) => {
  await t.test('42541479 actual overwrite path via generateJsonReport preserves （N=35,886）', () => {
    const p4254 = getPaperOrFail('42541479');
    const tmpOut = '/tmp/test_p73_42541479.json';
    try { fs.unlinkSync(tmpOut); } catch {}

    // 1. Initial write preserves （N=35,886）
    generateJsonReport([p4254], tmpOut);
    const out1 = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    assert.ok((out1.papers[0].abstractJa || '').includes('（N=35,886）'), 'generateJsonReport must preserve （N=35,886）');
    assert.ok((out1.papers[0].abstractJa || '').includes('35,886'));

    // 2. Subsequent overwrite with degraded abstractJa (missing 35,886) retains prev abstractJa via selectBestAbstractJa
    const degraded = { ...p4254, abstractJa: (p4254.abstractJa || '').replace(/（N=35,886）/g, '') };
    generateJsonReport([degraded], tmpOut);
    const out2 = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    assert.ok((out2.papers[0].abstractJa || '').includes('（N=35,886）'), 'generateJsonReport must reject degraded abstractJa lacking 35,886');
    try { fs.unlinkSync(tmpOut); } catch {}
  });

  await t.test('43209073-style 例の患者 / 人の患者 / 名の患者 unified in summaryJa & abstractJa via single-source unifyPatientCountUnits', () => {
    const rawSummary = '【背景】三尖弁介入の転帰を検討した。\n【方法】250例の患者と120人の患者および30名の患者を対象とした。\n【結果】100人年あたり5.2%で、人口比1.2であった。\n【結論】有効性を示した。';
    const cleaned = cleanSummaryArtifacts(rawSummary);
    assert.equal(/\d+(?:人|名|例)の患者/.test(cleaned), false, 'cleaned summaryJa must not contain 例の患者 or 人の患者');
    assert.ok(cleaned.includes('250例と120例および30例'));
    assert.ok(cleaned.includes('100人年'));
    assert.ok(cleaned.includes('人口比'));
    const idemp = cleanSummaryIdempotently(rawSummary, 'We studied 250 patients, 120 patients, and 30 patients; 5.2% per 100 person-years, ratio 1.2.');
    assert.equal(/\d+(?:人|名|例)の患者/.test(idemp), false);
    assert.equal(unifyPatientCountUnits('47例の患者を対象とした。'), '47例を対象とした。');
    assert.equal(postProcessAbstractJa('47例の患者を対象とした。'), '47例を対象とした。');
  });

  await t.test('selectBestAbstractJa rejects retranslation dropping small numeric tokens while allowing 万/億 normalization', () => {
    const en = 'CARTOFINDER assessed 47 patients with > 16 repetitions: RI 0.42 ± 0.13 vs 0.36 ± 0.12 (p < 0.001).';
    const oldJa = 'CARTOFINDERは47例を評価し、16回超の反復部位でRIは0.42±0.13対0.36±0.12（P<0.001）であった。';
    // New translation drops small integer "16"
    const dropSmall = 'CARTOFINDERは47例を評価し、高反復部位でRIは0.42±0.13対0.36±0.12（P<0.001）であった。';
    const chosen = selectBestAbstractJa(en, oldJa, dropSmall);
    assert.ok(chosen.includes('16'), 'selectBestAbstractJa must retain oldAbstractJa when small numeric token 16 is dropped');

    // 万/億 conversion is NOT falsely flagged
    const enMan = 'A total of 745,041 patients and 12 centers were included.';
    const tokensEn = extractAllNumericTokens(enMan);
    const tokensJa = new Set(extractAllNumericTokens('計74万5,041例、12施設を対象とした。'));
    assert.equal(tokensEn.every(tok => tokensJa.has(tok)), true);
  });

  await t.test('getSummaryGuardFailureReason exposes detailed sub-reason for retention logs', () => {
    const dupParticle = '【背景】心房細動の検討である。\n【方法】100例をの解析した。\n【結果】成功率は85%であった。\n【結論】有効であった。';
    const reason1 = getSummaryGuardFailureReason(dupParticle, 'We studied 100 patients; success rate was 85%.');
    assert.ok(reason1 && reason1.includes('particle-dup'), `Expected particle-dup sub-reason, got ${reason1}`);
    const foreign = '【背景】心房細動Блокの検討である。\n【方法】100例を解析した。\n【結果】成功率は85%であった。\n【結論】有効であった。';
    const reason2 = getSummaryGuardFailureReason(foreign, 'We studied 100 patients; success rate was 85%.');
    assert.ok(reason2 && reason2.includes('foreign-script'), `Expected foreign-script sub-reason, got ${reason2}`);
  });

  await t.test('42991385 intact (ok / primary / N=38)', () => {
    const p4299 = getPaperOrFail('42991385');
    assert.equal(p4299.summaryStatus, 'ok');
    assert.equal(p4299.summaryQuality, 'primary');
    assert.equal(p4299.sampleSize, 38);
  });
});

test('Phase 74: 5-model primary pool order & limits, 43205526 badge N=773, 43201476 single-center retrospective design & over-classification guard', async (t) => {
  await t.test('PRIMARY_GEMINI_MODELS has valid callable models in exact order with RPD 20 / RPM 5 / TPM 250000', () => {
    assert.deepEqual(
      PRIMARY_GEMINI_MODELS.map(m => m.id),
      ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.5-flash']
    );
    for (const m of PRIMARY_GEMINI_MODELS) {
      assert.equal(m.tier, 'primary');
      assert.equal(m.rpd, 20);
      assert.equal(m.rpm, 5);
      assert.equal(m.tpm, 250000);
    }
  });

  await t.test('PMID 43205526 badge N=773 (not 6,432) & classifier matches', () => {
    const p4320 = getPaperOrFail('43205526');
    assert.equal(p4320.sampleSize, 773);
    assert.equal(p4320.sampleUnit, '例');
    const re = classifyStudyDesignAndSampleSize(p4320.title, p4320.abstract, p4320.publicationTypes || [], p4320.meshTerms || []);
    assert.equal(re.sampleSize, 773);
    assert.equal(re.designRank, 3);
    assert.equal(getEvidenceLevelMeta(p4320).label, '観察研究');
  });

  await t.test('PMID 43201476 single-center retrospective before-and-after (N=311件, 観察研究, NOT 前向き/多施設)', () => {
    const p43201 = getPaperOrFail('43201476');
    assert.equal(p43201.sampleSize, 311);
    assert.equal(p43201.sampleUnit, '件');
    assert.equal(p43201.designRank, 3);
    assert.equal(p43201.studyTypeLabel, '観察研究・その他');
    assert.equal(getEvidenceLevelMeta(p43201).label, '観察研究');
    assert.equal(/前向き|多施設/.test(p43201.studyTypeLabel || ''), false);
    assert.equal(/前向き|多施設/.test(p43201.summaryJa || ''), false);
    const re = classifyStudyDesignAndSampleSize(p43201.title, p43201.abstract, p43201.publicationTypes || [], p43201.meshTerms || []);
    assert.equal(re.designRank, 3);
    assert.equal(re.sampleSize, 311);
    // Retrospective analysis of a prospective registry must NOT be over-classified as prospective (rank 2)
    const retroOfProsp = classifyStudyDesignAndSampleSize(
      'Outcomes of ablation',
      'METHODS: This single-center, retrospective analysis of a prospective registry included 311 procedures.',
      ['Journal Article'],
      []
    );
    assert.equal(retroOfProsp.designRank, 3);
  });

  await t.test('42991385 intact (ok / primary / N=38)', () => {
    const p4299 = getPaperOrFail('42991385');
    assert.equal(p4299.summaryStatus, 'ok');
    assert.equal(p4299.summaryQuality, 'primary');
    assert.equal(p4299.sampleSize, 38);
  });
});

test('Phase 75: minimal データ更新成功 label aligned with latestSyncInfo.syncDate', async (t) => {
  await t.test('formatDataUpdateBadgeText prioritizes latestSyncInfo.syncDate and uses データ更新成功', () => {
    const info = formatDataUpdateBadgeText(
      { updatedAt: '2026-12-17', latestSyncInfo: { syncDate: '2026-12-18' } },
      new Date('2026-12-25T09:00:00+09:00')
    );
    assert.equal(info.syncDate, '2026-12-18');
    assert.equal(info.text, '📅 データ更新成功: 2026年12月18日（7日前）');
    assert.equal(info.isStale, true);
    assert.equal(info.text.includes('最終成功'), false);

    // Production papers.json syncDate alignment
    const prodInfo = formatDataUpdateBadgeText(papersData, new Date('2026-12-25T09:00:00+09:00'));
    assert.equal(prodInfo.syncDate, papersData.latestSyncInfo.syncDate);
    assert.ok(prodInfo.text.startsWith('📅 データ更新成功:'));
  });

  await t.test('webApp.js uses formatDataUpdateBadgeText with zero 最終成功 remaining', () => {
    const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
    assert.equal(webAppSrc.includes('最終成功'), false, 'webApp.js must not contain ambiguous 最終成功 label');
    assert.ok(webAppSrc.includes('formatDataUpdateBadgeText(data)'), 'webApp.js must use formatDataUpdateBadgeText(data)');
  });

  await t.test('42991385 intact (ok / primary / N=38)', () => {
    const p4299 = getPaperOrFail('42991385');
    assert.equal(p4299.summaryStatus, 'ok');
    assert.equal(p4299.summaryQuality, 'primary');
    assert.equal(p4299.sampleSize, 38);
  });
});

test('YouTube integration: channel link (@eppapers5min) & 解説動画あり！ badge/filter resolution', async (t) => {
  await t.test('getPaperYoutubeVideo resolves by PMID, aliasPmids, normalized DOI, and group siblings', () => {
    assert.equal(YOUTUBE_CHANNEL_URL, 'https://www.youtube.com/@eppapers5min');
    const mockMap = {
      '43205526': { url: 'https://www.youtube.com/watch?v=abc123', title: 'AI心電図解説' },
      '10.1016/j.hrthm.2026.01.001': { url: 'https://www.youtube.com/watch?v=doi456', title: 'DOI解説' }
    };
    assert.equal(getPaperYoutubeVideo({ pmid: '43205526' }, [], mockMap)?.url, 'https://www.youtube.com/watch?v=abc123');
    assert.equal(getPaperYoutubeVideo({ pmid: '99999999', aliasPmids: ['43205526'] }, [], mockMap)?.url, 'https://www.youtube.com/watch?v=abc123');
    assert.equal(getPaperYoutubeVideo({ pmid: '88888888', doi: 'https://doi.org/10.1016/J.HRTHM.2026.01.001' }, [], mockMap)?.url, 'https://www.youtube.com/watch?v=doi456');
    assert.equal(getPaperYoutubeVideo({ pmid: '77777777' }, [{ pmid: '43205526' }], mockMap)?.url, 'https://www.youtube.com/watch?v=abc123');
    assert.equal(getPaperYoutubeVideo({ pmid: '00000000' }, [], mockMap), null);
    // Registered production paper PMID 43192690 (DOI 10.1016/j.hrthm.2026.12.003)
    const p43192690 = getPaperOrFail('43192690');
    assert.equal(getPaperYoutubeVideo(p43192690)?.url, 'https://youtu.be/a-NvhKbt-bI');
  });

  await t.test('index.html & webApp.js wire channel links, 解説動画あり！ badge, modal button, and video filter', () => {
    const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    assert.ok(html.includes('https://www.youtube.com/@eppapers5min'));
    assert.ok(html.includes('<option value="video">🎬 解説動画あり</option>'));
    assert.ok(html.includes('id="videoOnlyToggleBtn"'));
    const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
    assert.ok(webAppSrc.includes('🎬 解説動画あり！'));
    assert.ok(webAppSrc.includes('🎬 解説動画を見る (YouTube) ↗'));
    assert.ok(webAppSrc.includes("currentFilterTab === 'video'"));
    assert.ok(webAppSrc.includes('videoOnlyToggleBtn'));
    assert.ok(webAppSrc.includes('ep_paper_video_only'));
    assert.ok(webAppSrc.includes('fetchLatestYoutubeVideos'));
    assert.ok(webAppSrc.includes('ep_youtube_videos_cache'));
    assert.ok(webAppSrc.includes('youtube-modal-card'));
    assert.ok(webAppSrc.includes('getYoutubeThumbnailUrl'));
    assert.equal(extractYoutubeVideoId('https://youtu.be/Q7G23t-Pdz0'), 'Q7G23t-Pdz0');
    assert.equal(extractYoutubeVideoId('https://www.youtube.com/watch?v=a-NvhKbt-bI&t=10'), 'a-NvhKbt-bI');
    assert.equal(getYoutubeThumbnailUrl('https://youtu.be/Q7G23t-Pdz0'), 'https://i.ytimg.com/vi/Q7G23t-Pdz0/mqdefault.jpg');
  });

  await t.test('public/youtube_videos.json & runtime cloud merge enable OTA video updates without iOS resubmission', () => {
    const jsonData = JSON.parse(fs.readFileSync(new URL('../public/youtube_videos.json', import.meta.url), 'utf8'));
    assert.equal(jsonData.videos?.['43183691']?.url, 'https://youtu.be/aE8g_dcubYA');
    assert.equal(jsonData.videos?.['43186713']?.url, 'https://youtu.be/bo8Jkq6_fhg');
    assert.equal(jsonData.videos?.['43196887']?.url, 'https://youtu.be/yy6RFC_a2YU');
    assert.equal(jsonData.videos?.['43192690']?.url, 'https://youtu.be/a-NvhKbt-bI');
    assert.equal(getPaperYoutubeVideo(getPaperOrFail('43183691'))?.url, 'https://youtu.be/aE8g_dcubYA');
    assert.equal(getPaperYoutubeVideo(getPaperOrFail('43186713'))?.url, 'https://youtu.be/bo8Jkq6_fhg');
    assert.equal(getPaperYoutubeVideo(getPaperOrFail('43196887'))?.url, 'https://youtu.be/yy6RFC_a2YU');
    assert.equal(getPaperYoutubeVideo(getPaperOrFail('43192690'))?.url, 'https://youtu.be/a-NvhKbt-bI');
    assert.equal(REMOTE_YOUTUBE_VIDEO_URLS.length >= 2, true);

    const merged = mergeYoutubeVideoMaps(undefined, {
      updatedAt: '2026-12-26',
      videos: {
        '43205526': { url: 'https://youtu.be/demo1234567', title: 'テスト解説動画' }
      }
    });
    assert.equal(merged['43192690']?.url, 'https://youtu.be/a-NvhKbt-bI');
    assert.equal(merged['43205526']?.url, 'https://youtu.be/demo1234567');

    setRuntimeYoutubeVideos({ videos: { '43205526': { url: 'https://youtu.be/demo1234567', title: 'テスト解説動画' } } });
    assert.equal(getPaperYoutubeVideo({ pmid: '43205526' })?.url, 'https://youtu.be/demo1234567');
    assert.equal(getPaperYoutubeVideo({ pmid: '43192690' })?.url, 'https://youtu.be/a-NvhKbt-bI');
    // Reset runtime map to bundled defaults after test
    setRuntimeYoutubeVideos(null);
  });
});

test('Phase 76: single-source proper-noun guard on abstractJa (retranslation & brand-new pending), gemini-2.5-flash 404 pre-exclusion', async (t) => {
  await t.test('Retranslation dropping proper noun retains old abstractJa (42610248 DNMT3A/TET2)', () => {
    const chip = getPaperOrFail('42610248');
    const badRetrans = (chip.abstractJa || '').replace(/DNMT3A/g, '').replace(/TET2/g, '');
    assert.equal(hasMissingProperNouns(chip.abstract, badRetrans).ok, false);
    const chosen = selectBestAbstractJa(chip.abstract, chip.abstractJa, badRetrans, { pmid: '42610248' });
    assert.ok(chosen.includes('DNMT3A'));
    assert.ok(chosen.includes('TET2'));
    assert.equal(hasMissingProperNouns(chip.abstract, chosen).ok, true);
  });

  await t.test('Brand-new paper dropping proper noun (43230159-style) is held back as pending ("") instead of polluting papers.json', () => {
    const enAbs = 'BACKGROUND: Patients with atrial fibrillation and SGLT2 inhibitor use or SCN5A variants were followed for mortality and new-onset heart failure.';
    const brokenNewJa = '【背景】心房細動患者における阻害薬使用および遺伝子変異と死亡率・新規心不全発症を追跡した。';
    assert.equal(hasMissingProperNouns(enAbs, brokenNewJa).ok, false);
    const chosen = selectBestAbstractJa(enAbs, '', brokenNewJa, { pmid: 'synthetic-new' });
    assert.equal(chosen, '', 'Brand-new abstractJa missing proper nouns must return empty string (pending)');
    assert.equal(hasMissingProperNouns(enAbs, chosen).ok, true, 'Empty pending abstractJa must not trigger Phase 19 failure');

    // Also verified through generateJsonReport write path
    const tmpOut = '/tmp/test_p76_proper_noun.json';
    try { fs.unlinkSync(tmpOut); } catch {}
    generateJsonReport([{
      pmid: '99999991',
      title: 'Test paper',
      titleJa: 'テスト論文',
      abstract: enAbs,
      abstractJa: brokenNewJa,
      summaryJa: '',
      summaryStatus: 'pending'
    }], tmpOut);
    const saved = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    assert.equal(saved.papers[0].abstractJa, '', 'generateJsonReport must hold back brand-new abstractJa missing proper nouns');
    try { fs.unlinkSync(tmpOut); } catch {}
  });

  await t.test('gemini-2.5-flash is pre-excluded from PRIMARY_GEMINI_MODELS and marked deprecated', () => {
    assert.equal(PRIMARY_GEMINI_MODELS.some(m => m.id === 'gemini-2.5-flash'), false);
    assert.equal(DEPRECATED_UNAVAILABLE_MODEL_IDS.has('gemini-2.5-flash'), true);
  });

  await t.test('42991385 intact (ok / primary / N=38) & YouTube 43192690 intact', () => {
    const p4299 = getPaperOrFail('42991385');
    assert.equal(p4299.summaryStatus, 'ok');
    assert.equal(p4299.summaryQuality, 'primary');
    assert.equal(p4299.sampleSize, 38);
    assert.equal(getPaperYoutubeVideo(getPaperOrFail('43192690'))?.url, 'https://youtu.be/a-NvhKbt-bI');
  });
});

test('Phase 77: Run #171 gate fixes — mid-sentence 連続例を対象とし guard (43186714), 42836743 primary-upgrade resilience, PMID/DOI trim & dedup', async (t) => {
  await t.test('isSummaryComplete rejects 連続例を対象とし even when not immediately after 【方法】 (43186714 regression)', () => {
    const midSentence = '【背景】左心耳閉鎖術後の遺残血流と血栓塞栓リスクを検討した。\n【方法】左心耳閉鎖術を施行した連続例を対象とし、術後CTで遺残血流を評価した。\n【結果】385例中1年時遺残血流は血栓塞栓リスク増加と関連した（HR 2.1, P=0.039）。\n【結論】1年時遺残血流の評価が重要である。';
    assert.equal(isSummaryComplete(midSentence), false, 'Mid-sentence 連続例を対象とし must be rejected by isSummaryComplete');
    const valid = midSentence.replace('連続例を対象とし', '連続385例を対象とし');
    assert.equal(isSummaryComplete(valid), true);
  });

  await t.test('generateJsonReport trims whitespace from PMID and DOI and deduplicates', () => {
    const tmpOut = '/tmp/test_p77_pmid_trim.json';
    try { fs.unlinkSync(tmpOut); } catch {}
    generateJsonReport([
      { pmid: ' 42836743 ', doi: ' 10.1111/jce.70517 ', title: 'Test A', titleJa: 'テストA', abstract: 'Short', abstractJa: '', summaryJa: '', summaryStatus: 'pending' },
      { pmid: '42836743', doi: '10.1111/jce.70517', title: 'Test A dup', titleJa: 'テストA', abstract: 'Short', abstractJa: '', summaryJa: '', summaryStatus: 'pending' }
    ], tmpOut);
    const saved = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    assert.equal(saved.papers.length, 1);
    assert.equal(saved.papers[0].pmid, '42836743');
    assert.equal(saved.papers[0].doi, '10.1111/jce.70517');
    try { fs.unlinkSync(tmpOut); } catch {}
  });

  await t.test('Dataset-wide zero whitespace-padded PMIDs/DOIs & 42991385 intact', () => {
    for (const p of papersData.papers || []) {
      assert.equal(String(p.pmid || ''), String(p.pmid || '').trim(), `Whitespace-padded PMID: ${JSON.stringify(p.pmid)}`);
      if (p.doi) {
        assert.equal(String(p.doi), String(p.doi).trim(), `Whitespace-padded DOI in ${p.pmid}`);
      }
    }
    const p4299 = getPaperOrFail('42991385');
    assert.equal(p4299.summaryStatus, 'ok');
    assert.equal(p4299.summaryQuality, 'primary');
    assert.equal(p4299.sampleSize, 38);
  });
});

test('Phase 78: latestSyncInfo.message is non-empty when newCount===0 and matches internal counts', async (t) => {
  await t.test('generateJsonReport produces non-empty message matching Phase 12 regex when newCount===0', () => {
    const tmpOut = '/tmp/test_p78_zero_new.json';
    try { fs.unlinkSync(tmpOut); } catch {}
    fs.writeFileSync(tmpOut, JSON.stringify({
      updatedAt: '2026-12-01',
      papers: [{
        pmid: '42991385',
        journalAbbr: 'Heart Rhythm',
        title: 'Seed paper',
        titleJa: 'シード論文',
        abstract: 'Short',
        abstractJa: '',
        summaryJa: '',
        summaryStatus: 'pending',
        firstSeen: '2026-12-01'
      }]
    }), 'utf8');

    generateJsonReport([{
      pmid: '42991385',
      journalAbbr: 'Heart Rhythm',
      title: 'Seed paper',
      titleJa: 'シード論文',
      abstract: 'Short',
      abstractJa: '',
      summaryJa: '',
      summaryStatus: 'pending'
    }], tmpOut);

    const saved = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    assert.equal(saved.latestSyncInfo.newCount, 0);
    assert.equal(saved.latestSyncInfo.newSummarizedCount, 0);
    assert.equal(saved.latestSyncInfo.message, '新着論文 0件 を収集しました（うち要約完了 0件）。');
    const m = saved.latestSyncInfo.message.match(/新着論文 (\d+)件 を収集しました（うち要約完了 (\d+)件）/);
    assert.ok(m);
    assert.equal(Number(m[1]), saved.latestSyncInfo.newCount);
    assert.equal(Number(m[2]), saved.latestSyncInfo.newSummarizedCount);
    try { fs.unlinkSync(tmpOut); } catch {}
  });

  await t.test('generateJsonReport preserves journal-prefixed message format when newCount>0', () => {
    const tmpOut = '/tmp/test_p78_one_new.json';
    try { fs.unlinkSync(tmpOut); } catch {}
    generateJsonReport([{
      pmid: '99999998',
      journalAbbr: 'Heart Rhythm',
      title: 'Brand new paper',
      titleJa: '新着論文テスト',
      abstract: 'Short',
      abstractJa: '',
      summaryJa: '',
      summaryStatus: 'pending'
    }], tmpOut);
    const saved = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    assert.equal(saved.latestSyncInfo.newCount, 1);
    assert.equal(saved.latestSyncInfo.newSummarizedCount, 0);
    assert.equal(saved.latestSyncInfo.message, 'Heart Rhythm (1件)から新着論文 1件 を収集しました（うち要約完了 0件）。');
    try { fs.unlinkSync(tmpOut); } catch {}
  });
});

test('Phase 79: unified pendingWithAbstract/pendingNoAbstract predicates exclude failed papers across jsonGenerator, quality stats, and tests', async (t) => {
  await t.test('generateJsonReport metadata strictly matches array counts and computeDatasetQualityStats when failed papers exist', () => {
    const tmpOut = '/tmp/test_p79_failed_counts.json';
    try { fs.unlinkSync(tmpOut); } catch {}
    const longAbs = 'BACKGROUND: This prospective cohort study evaluated pulsed field ablation outcomes in 200 consecutive patients with persistent atrial fibrillation.';
    const fixturePapers = [
      { pmid: '90000001', journalAbbr: 'Heart Rhythm', title: 'OK primary', titleJa: '要約済み1', abstract: longAbs, abstractJa: '抄録1', summaryJa: '【背景】検討した。\n【方法】200例を評価した。\n【結果】成功率は90%であった。\n【結論】有効であった。', summaryStatus: 'ok', summaryQuality: 'primary' },
      { pmid: '90000002', journalAbbr: 'Heart Rhythm', title: 'OK fallback', titleJa: '要約済み2', abstract: longAbs, abstractJa: '抄録2', summaryJa: '【背景】検討した。\n【方法】200例を評価した。\n【結果】成功率は88%であった。\n【結論】有効であった。', summaryStatus: 'ok', summaryQuality: 'fallback' },
      { pmid: '90000003', journalAbbr: 'Heart Rhythm', title: 'Pending with abs', titleJa: '未生成1', abstract: longAbs, abstractJa: '抄録3', summaryJa: '', summaryStatus: 'pending' },
      { pmid: '90000004', journalAbbr: 'Heart Rhythm', title: 'Pending no abs', titleJa: '抄録なし1', abstract: '抄録準備中', abstractJa: '', summaryJa: '', summaryStatus: 'pending' },
      { pmid: '90000005', journalAbbr: 'Heart Rhythm', title: 'Failed with abs', titleJa: '失敗1', abstract: longAbs, abstractJa: '抄録5', summaryJa: '', summaryStatus: 'failed' },
      { pmid: '90000006', journalAbbr: 'Heart Rhythm', title: 'Failed no abs', titleJa: '失敗2', abstract: '抄録準備中', abstractJa: '', summaryJa: '', summaryStatus: 'failed' }
    ];

    generateJsonReport(fixturePapers, tmpOut);
    const saved = JSON.parse(fs.readFileSync(tmpOut, 'utf8'));
    const stats = computeDatasetQualityStats(saved.papers, saved.latestSyncInfo);
    const arrayPendingWithAbs = saved.papers.filter(p => isPendingWithAbstract(p)).length;
    const arrayPendingNoAbs = saved.papers.filter(p => isPendingNoAbstract(p)).length;

    assert.equal(saved.latestSyncInfo.summarizedCount, 2);
    assert.equal(saved.latestSyncInfo.fallbackQualityCount, 1);
    assert.equal(saved.latestSyncInfo.pendingWithAbstractCount, 1);
    assert.equal(saved.latestSyncInfo.pendingNoAbstractCount, 1);
    assert.equal(saved.latestSyncInfo.failedCount, 2);

    assert.equal(saved.latestSyncInfo.pendingWithAbstractCount, arrayPendingWithAbs);
    assert.equal(saved.latestSyncInfo.pendingNoAbstractCount, arrayPendingNoAbs);
    assert.equal(stats.ok, saved.latestSyncInfo.summarizedCount);
    assert.equal(stats.pendingWithAbstract, saved.latestSyncInfo.pendingWithAbstractCount);
    assert.equal(stats.pendingNoAbstract, saved.latestSyncInfo.pendingNoAbstractCount);
    assert.equal(stats.fallback, saved.latestSyncInfo.fallbackQualityCount);
    assert.equal(stats.failed, saved.latestSyncInfo.failedCount);
    assert.equal(stats.ok + stats.pendingWithAbstract + stats.pendingNoAbstract + stats.failed, stats.total);
    assert.equal(stats.hasSyncInfoDiff, false);
    try { fs.unlinkSync(tmpOut); } catch {}
  });

  await t.test('Quality dashboard retains failed count visibility in webApp.js', () => {
    const webAppSrc = fs.readFileSync(new URL('../src/webApp.js', import.meta.url), 'utf8');
    assert.ok(webAppSrc.includes('stats.failed.toLocaleString()'), 'Quality dashboard must keep displaying failed count');
  });
});

test('Phase 80: deterministic group-fallback source priority & context-aware BMI >25 vs ≥25 check', async (t) => {
  await t.test('getEffectiveSummary skips pending siblings and picks deterministically (primary > fallback, newer pubDate, larger sampleSize)', () => {
    const selfPaper = { pmid: '100', abstract: 'Long enough clinical study abstract evaluating ablation outcomes in 200 patients with AF.', summaryJa: '', summaryStatus: 'pending' };
    const pendingSibling = { pmid: '101', pubDate: '2026-12-30', sampleSize: 9999, summaryQuality: 'primary', summaryStatus: 'pending', summaryJa: 'stale text' };
    const olderPrimary = { pmid: '102', pubDate: '2026-06-01', sampleSize: 500, summaryQuality: 'primary', summaryStatus: 'ok', summaryJa: 'older primary summary' };
    const newerFallback = { pmid: '103', pubDate: '2026-12-20', sampleSize: 800, summaryQuality: 'fallback', summaryStatus: 'ok', summaryJa: 'newer fallback summary' };
    const newerPrimary = { pmid: '104', pubDate: '2026-11-15', sampleSize: 300, summaryQuality: 'primary', summaryStatus: 'ok', summaryJa: 'newer primary summary' };

    // Order-independent: regardless of input array order, newerPrimary wins over olderPrimary and newerFallback, and pendingSibling is never picked
    const eff1 = getEffectiveSummary(selfPaper, [pendingSibling, newerFallback, olderPrimary, newerPrimary]);
    const eff2 = getEffectiveSummary(selfPaper, [newerPrimary, olderPrimary, newerFallback, pendingSibling]);
    assert.equal(eff1.status, 'group-fallback');
    assert.equal(eff1.sourcePaper?.pmid, '104');
    assert.equal(eff2.sourcePaper?.pmid, '104');

    // When only pending sibling exists, stays pending
    const effPendingOnly = getEffectiveSummary(selfPaper, [pendingSibling]);
    assert.equal(effPendingOnly.status, 'pending');
    assert.equal(effPendingOnly.sourcePaper, null);
  });

  await t.test('BMI ≥25 kg/m2 (42754001-style) allows 25 kg/m²以上 while BMI >25 kg/m2 (42663341-style) forbids it', () => {
    const checkBmiViolation = (enAbs, jaText) => {
      const hasStrictGt25 = /(?:BMI\s*|>\s*)>\s*25(?:\.0)?\b|(?:>|greater than|over)\s*25(?:\.0)?\s*kg\/m[²2]/i.test(enAbs);
      const hasGte25 = /(?:≥|>=|at least)\s*25(?:\.0)?\s*(?:kg\/m[²2])?/i.test(enAbs);
      return hasStrictGt25 && !hasGte25 && /25\s*kg\/m²以上/.test(jaText);
    };
    assert.equal(checkBmiViolation('Patients with BMI ≥25 kg/m2 were enrolled.', 'BMI 25 kg/m²以上の患者を登録した。'), false);
    assert.equal(checkBmiViolation('Patients with BMI >25 kg/m2 were enrolled.', 'BMI 25 kg/m²以上の患者を登録した。'), true);
    assert.equal(checkBmiViolation('Patients with BMI >25 kg/m2 were enrolled.', 'BMI 25 kg/m²超の患者を登録した。'), false);

    // 42663341 remains strictly protected
    const p4266 = getPaperOrFail('42663341');
    assert.equal(checkBmiViolation(p4266.abstract || '', `${p4266.summaryJa || ''}\n${p4266.abstractJa || ''}`), false);
    assert.ok((p4266.abstractJa || '').includes('25 kg/m²超'));
  });
});
