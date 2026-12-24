import axios from 'axios';
import { parseStringPromise } from 'xml2js';
import { fetchCrossrefPreprints } from './crossrefFetcher.js';
import { normalizeDoi, buildVancouverCitation, extractTrialAndGroupMetadata } from './doiUtils.js';
import { EXCLUDED_PUBMED_PUBTYPES, NON_ARTICLE_TITLE_PATTERNS, getNonArticleReason, isNonArticleRecord, getEditorialExclusionReason, isEditorialForFutureExclusion } from './nonArticleFilter.js';

/**
 * カンマ・スペース区切りを含む数値文字列を整数へ変換 (例: "250 605" -> 250605, "7,004" -> 7004)
 */
function parseFlexibleInt(numStr) {
  if (!numStr) return 0;
  const cleaned = String(numStr).replace(/[,\s]/g, '');
  const val = parseInt(cleaned, 10);
  return !isNaN(val) && val > 0 && val < 10000000 ? val : 0;
}

const NUM_TOKEN = '(?:\\d{1,3}(?:[,\\s]\\d{3})+|\\d+)';
const SUBJECT_NOUN = '(?:patients|subjects|cases|participants|individuals|recipients|adults)';
const ANIMAL_NOUN = '(?:mice|mouse|rats|rat|pigs|pig|swine|porcine|dogs|dog|canine|canines|rabbits|rabbit|sheep|animals)';
const ANIMAL_SPECIES_RE = /\b(?:mice|mouse|murine|rats|rat|porcine|swine|pig|pigs|canine|canines|dog|dogs|rabbit|rabbits|sheep|ovine|animal model|large-animal model)\b/i;
const SPECIMEN_NOUN = '(?:hearts|samples|specimens|tissues|cells|preparations|atria|ventricles)';

const EP_CORE_RE = /\b(?:atrial fibrillation|atrial flutter|atrial tachycardia|supraventricular tachycardia|ventricular tachycardia|ventricular fibrillation|premature (?:atrial|ventricular)(?:\s+(?:contractions?|complexes?|beats?))?|arrhythmias?|antiarrhythmics?|catheter ablation|pulsed[- ]field ablation|pulmonary vein isolation|radiofrequency ablation|cryoablation|cryoballoon|cardioversion|heart rhythm|pacemakers?|pacing|defibrillators?|icds?|s-icd|ev-icd|crt-d|crt-p|cardiac resynchronization|conduction system pacing|left bundle branch|his bundle|leadless|lead extraction|left atrial appendage|laao|laac|electroanatomical|electrophysiolog(?:y|ic|ical)|brugada|long qt|cpvt|arvc|sudden cardiac death|cardioneuroablation|wolff-parkinson-white|wpw|avnrt|avrt|atrioventricular block|sick sinus|sinus node|channelopath(?:y|ies)|implantable cardiac monitors?|loop recorders?|syncope|electrocardiogra(?:ms?|phy)|ecg)\b/i;

const OFF_TOPIC_EXCLUSION_RE = /\b(?:breast cancer|giredestrant|her2-negative|er-positive|car-t|chimeric antigen receptor|chemotherapy|immunotherapy|immune checkpoint|oncology|carcinoma|adenocarcinoma|melanoma|leukemia|lymphoma|blood-pressure-lowering|antihypertensive|acute kidney injury|renal replacement|dialysis|lvad|left ventricular assist device|mechanical circulatory support|heart transplantation|osteoarthritis|arthroplasty|psoriasis|rheumatoid|covid-19|sars-cov-2)\b/i;

const ANIMAL_BASIC_TEXT_RE = /\b(?:mice|mouse|murine|rats|rat|porcine|swine|pig|pigs|canine|canines|dog|dogs|rabbit|rabbits|sheep|ovine|in vitro|ex vivo|cell line|cardiomyocyte|cardiomyocytes|ipsc-cm|ipsc|patch clamp|xenograft|knockout|transgenic|preclinical|animal model|large-animal model)\b/i;

const WORD_NUMS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90
};

function parseWordNumber(str) {
  if (!str) return 0;
  const normalized = String(str).toLowerCase().trim().replace(/\bfifty-free\b/g, 'fifty-three');
  const parts = normalized.split(/[\s-]+/).filter(p => p && p !== 'and');
  if (parts.length >= 2 && parts[1] === 'hundred' && WORD_NUMS[parts[0]] && WORD_NUMS[parts[0]] < 10) {
    const hundreds = WORD_NUMS[parts[0]] * 100;
    const rem = parts.slice(2);
    if (rem.length === 0) return hundreds;
    if (rem.length === 1 && WORD_NUMS[rem[0]]) return hundreds + WORD_NUMS[rem[0]];
    if (rem.length === 2 && WORD_NUMS[rem[0]] >= 20 && WORD_NUMS[rem[1]] < 10) return hundreds + WORD_NUMS[rem[0]] + WORD_NUMS[rem[1]];
    return hundreds;
  }
  if (parts.length === 1 && WORD_NUMS[parts[0]]) return WORD_NUMS[parts[0]];
  if (parts.length === 2 && WORD_NUMS[parts[0]] >= 20 && WORD_NUMS[parts[1]] < 10) {
    return WORD_NUMS[parts[0]] + WORD_NUMS[parts[1]];
  }
  return 0;
}
const WORD_NUM_PATTERN = '(?:one|two|three|four|five|six|seven|eight|nine)\\s+hundred(?:(?:\\s+and\\s+|\\s+)(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|one|two|three|four|five|six|seven|eight|nine|ten))?|fifty-free|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|one|two|three|four|five|six|seven|eight|nine|ten';

const DOMAIN_DEVICE_RE = /(ペースメーカ|ペースメーカー|\bICD\b|\bS-ICD\b|\bEV-ICD\b|\bCRT-D\b|\bCRT-P\b|左脚領域ペーシング|左脚ペーシング|ヒス束ペーシング|刺激伝導系ペーシング|\bLBBAP\b|\bLBBP\b|\bHBP\b|\bCSP\b|心臓再同期療法|両心室ペーシング|リードレス|Micra|Aveir|房室ブロック|洞不全症候群|徐脈|植込み型除細動器|植込み型心臓モニタ|\bICM\b|\bILR\b|ループレコーダ|リード抜去|デバイス感染|pacemaker|pacing|leadless|cardiac resynchronization|conduction system pacing|left bundle branch|his bundle|defibrillator|bradycardia|atrioventricular block|sick sinus|lead extraction|loop recorder)/gi;
const DOMAIN_EP_RE = /(アブレーション|パルスフィールド|\bPFA\b|高周波|クライオ|冷凍凝固|電気生理学的検査|電気生理|\bEPS\b|マッピング|頻脈|頻拍|肺静脈隔離|\bPVI\b|心房細動|心房粗動|心房頻拍|上室|PSVT|AVNRT|AVRT|WPW|心室頻拍|心室細動|心室性期外収縮|心室期外収縮|左心耳|\bLAAO\b|\bLAAC\b|\bPVC\b|\bVT\b|\bVF\b|\bAF\b|\bAFL\b|ablation|pulsed[- ]field|electrophysiolog|mapping|pulmonary vein|tachycardia|fibrillation|flutter|arrhythmia|supraventricular|premature ventricular)/gi;
const DOMAIN_SV_RE = /(心房細動|心房粗動|心房頻拍|発作性上室|上室性|上室頻拍|肺静脈隔離|左心耳|\bLAAO\b|\bLAAC\b|\bPVI\b|\bAF\b|\bAFL\b|\bAT\b|\bSVT\b|\bPSVT\b|\bAVNRT\b|\bAVRT\b|\bWPW\b|副伝導路|房室結節|atrial fibrillation|atrial flutter|atrial tachycardia|supraventricular|pulmonary vein|left atrial)/gi;
const DOMAIN_V_RE = /(心室頻拍|心室細動|心室性期外収縮|心室期外収縮|心室性|心室不整脈|流出路|プルキンエ|乳頭筋|\bVT\b|\bVF\b|\bPVC\b|\bPVCs\b|\bRVOT\b|\bLVOT\b|ventricular tachycardia|ventricular fibrillation|premature ventricular|ventricular arrhythmia|outflow tract|brugada|ブルガダ|\bARVC\b)/gi;

/**
 * 不整脈・EP・デバイス領域との関連性スコアを評価する
 * @returns {{ relevanceScore: number, relevanceReason: string, isRelevant: boolean }}
 */
export function evaluateEpRelevance({ title = '', abstract = '', isEpSpecialty = false, meshTerms = [], majorMeshTerms = [] }) {
  const titleStr = String(title || '');
  const absStr = String(abstract || '');
  const hasTitleEp = EP_CORE_RE.test(titleStr);
  const hasAbsEp = EP_CORE_RE.test(absStr);
  const hasMajorMeshEp = (majorMeshTerms || []).some(m => EP_CORE_RE.test(m));
  const hasAnyMeshEp = (meshTerms || []).some(m => EP_CORE_RE.test(m));
  const hasTitleOffTopic = OFF_TOPIC_EXCLUSION_RE.test(titleStr);

  if (hasTitleOffTopic && !hasTitleEp) {
    return {
      relevanceScore: 5,
      relevanceReason: 'excluded:off-topic-title',
      isRelevant: false
    };
  }

  if (isEpSpecialty) {
    let score = 60;
    if (hasTitleEp) score += 25;
    if (hasAbsEp) score += 15;
    return {
      relevanceScore: Math.min(100, score),
      relevanceReason: hasTitleEp ? 'ep-journal+title' : 'ep-journal',
      isRelevant: score >= 40
    };
  }

  // 非EP誌（NEJM/JAMA/EHJ/Circulation等）：タイトルまたはMeSH主要主題での一致を必須とする
  if (hasTitleEp && hasMajorMeshEp) {
    return { relevanceScore: 95, relevanceReason: 'non-ep-journal:title+major-mesh', isRelevant: true };
  }
  if (hasTitleEp) {
    return { relevanceScore: 80, relevanceReason: 'non-ep-journal:title', isRelevant: true };
  }
  if (hasMajorMeshEp) {
    return { relevanceScore: 70, relevanceReason: 'non-ep-journal:major-mesh', isRelevant: true };
  }
  if (hasAnyMeshEp && hasAbsEp) {
    return { relevanceScore: 25, relevanceReason: 'excluded:secondary-mesh-only', isRelevant: false };
  }
  return { relevanceScore: 15, relevanceReason: 'excluded:no-title-or-major-mesh-ep', isRelevant: false };
}

/**
 * 分野分類と根拠キーワードを算出する
 */
export function classifyDomainWithBasis(paper, isBasicStudy = false) {
  const titleTxt = `${paper.title || ''} ${paper.titleJa || ''}`;
  const bodyTxt = `${paper.summaryJa || ''} ${paper.abstractJa || ''} ${paper.abstract || ''}`;

  if (isBasicStudy || ANIMAL_BASIC_TEXT_RE.test(titleTxt)) {
    const basicMatches = titleTxt.match(ANIMAL_BASIC_TEXT_RE) || bodyTxt.match(ANIMAL_BASIC_TEXT_RE) || [];
    return {
      domainCategory: 'basic',
      epRegion: null,
      domainBasis: Array.from(new Set(basicMatches.map(s => s.toLowerCase()))).slice(0, 5)
    };
  }

  const devTitle = titleTxt.match(DOMAIN_DEVICE_RE) || [];
  const devBody = bodyTxt.match(DOMAIN_DEVICE_RE) || [];
  const epTitle = titleTxt.match(DOMAIN_EP_RE) || [];
  const epBody = bodyTxt.match(DOMAIN_EP_RE) || [];

  const devScore = devTitle.length * 3 + devBody.length;
  const epScore = epTitle.length * 3 + epBody.length;

  if (devScore === 0 && epScore === 0) {
    return { domainCategory: 'basic', epRegion: null, domainBasis: ['unclassified'] };
  }

  if (devScore > epScore) {
    return {
      domainCategory: 'device',
      epRegion: null,
      domainBasis: Array.from(new Set([...devTitle, ...devBody].map(s => s.toLowerCase()))).slice(0, 5)
    };
  }

  const svScore = (titleTxt.match(DOMAIN_SV_RE) || []).length * 3 + (bodyTxt.match(DOMAIN_SV_RE) || []).length;
  const vScore = (titleTxt.match(DOMAIN_V_RE) || []).length * 3 + (bodyTxt.match(DOMAIN_V_RE) || []).length;
  const epRegion = vScore > svScore ? 'ventricular' : 'supraventricular';
  return {
    domainCategory: 'ep',
    epRegion,
    domainBasis: Array.from(new Set([...epTitle, ...epBody].map(s => s.toLowerCase()))).slice(0, 5)
  };
}

/**
 * タイトル・抄録から総症例数 (N)、単位 ('例' | '頭' | '検体')、信頼度 ('確定' | '推定' | '不明') を抽出
 */
export function extractSampleSize(title = '', abstract = '', options = {}) {
  const { isCaseReport = false, isCaseSeries = false, isBasicStudy = false } = options;
  const titleStr = String(title || '');
  const absStr = String(abstract || '');
  const combined = `${titleStr}\n${absStr}`;
  const lowerCombined = combined.toLowerCase();
  const lowerAbs = absStr.toLowerCase();

  // 動物・基礎研究の検体数/頭数を優先チェック（英語数詞 "Twenty-four Yorkshire pigs" や群別 n= 合算にも対応）
  if (isBasicStudy) {
    const animalRe = new RegExp(`\\b(${NUM_TOKEN}|${WORD_NUM_PATTERN})\\s+(?:[a-z-]+\\s+){0,2}?${ANIMAL_NOUN}\\b`, 'gi');
    const animalCands = [];
    let am;
    while ((am = animalRe.exec(lowerCombined)) !== null) {
      const val = parseFlexibleInt(am[1]) || parseWordNumber(am[1]);
      if (val > 0 && val < 10000) animalCands.push(val);
    }
    if (animalCands.length > 0) {
      return { sampleSize: Math.max(...animalCands), sampleUnit: '頭', sampleSizeConfidence: '確定', sampleSizeBasis: 'basic:animal-noun' };
    }
    const unitForBasic = ANIMAL_SPECIES_RE.test(lowerCombined) ? '頭' : '検体';
    const specRe = new RegExp(`\\b(${NUM_TOKEN}|${WORD_NUM_PATTERN})\\s+(?:[a-z-]+\\s+){0,2}?${SPECIMEN_NOUN}\\b`, 'gi');
    const specCands = [];
    let sm;
    while ((sm = specRe.exec(lowerCombined)) !== null) {
      const val = parseFlexibleInt(sm[1]) || parseWordNumber(sm[1]);
      if (val > 0 && val < 100000) specCands.push(val);
    }
    if (specCands.length > 0) {
      return { sampleSize: Math.max(...specCands), sampleUnit: unitForBasic, sampleSizeConfidence: '確定', sampleSizeBasis: 'basic:specimen-noun' };
    }
    // 動物・基礎研究で群別 n = X のみ記載されている場合は合算（例: n=8 + n=8 + n=8 + n=7）
    const basicNEq = [];
    const basicNEqRe = new RegExp(`\\bn\\s*=\\s*(${NUM_TOKEN})\\b`, 'gi');
    let bnm;
    while ((bnm = basicNEqRe.exec(lowerAbs)) !== null) {
      const val = parseFlexibleInt(bnm[1]);
      if (val > 0 && val < 10000) basicNEq.push(val);
    }
    if (basicNEq.length >= 2 && basicNEq.length <= 8) {
      const sum = basicNEq.reduce((a, b) => a + b, 0);
      return { sampleSize: sum, sampleUnit: unitForBasic, sampleSizeConfidence: '推定', sampleSizeBasis: 'basic:n-eq-sum' };
    }
    if (basicNEq.length === 1) {
      return { sampleSize: basicNEq[0], sampleUnit: unitForBasic, sampleSizeConfidence: '推定', sampleSizeBasis: 'basic:n-eq-single' };
    }
    return { sampleSize: 0, sampleUnit: unitForBasic, sampleSizeConfidence: '不明', sampleSizeBasis: 'basic:none' };
  }

  // FDA MAUDE 等の報告件数のみで患者数がないデータベース解析は N不明 とする（45 individual patients 等のように患者数が明記されている場合は抽出を続行）
  if (/\b(?:individual-case\s+reports|medical\s+device\s+reports|maude)\b/i.test(lowerCombined) && !/\b\d[\d,]*\s+(?:[a-z-]+\s+)?patients\b/i.test(lowerCombined)) {
    return { sampleSize: 0, sampleUnit: '例', sampleSizeConfidence: '不明', sampleSizeBasis: 'report-only:no-patient-count' };
  }

  const ctaStudiesMatch = lowerCombined.match(new RegExp(`\\b(?:in|on)\\s+(${NUM_TOKEN})\\s+(?:cardiac\\s+)?(?:cta|computed\\s+tomography(?:\\s+angiography)?)\\s+studies\\b`, 'i'));
  if (ctaStudiesMatch && !/\b\d[\d,]*\s+(?:consecutive\s+)?patients\b/i.test(lowerCombined)) {
    const val = parseFlexibleInt(ctaStudiesMatch[1]);
    if (val > 0) {
      return { sampleSize: val, sampleUnit: '件', sampleSizeConfidence: '確定', sampleSizeBasis: `analyzed:${val} CTA studies` };
    }
  }
  const procOnlyMatch = lowerCombined.match(new RegExp(`\\b(?:study\\s+included\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,2}?procedures|(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,2}?procedures\\s+were\\s+included)\\b`, 'i'));
  if (procOnlyMatch && !/\b\d[\d,]*\s+(?:consecutive\s+)?patients\b/i.test(lowerCombined)) {
    const val = parseFlexibleInt(procOnlyMatch[1] || procOnlyMatch[2]);
    if (val > 0) {
      return { sampleSize: val, sampleUnit: '件', sampleSizeConfidence: '確定', sampleSizeBasis: `analyzed:${val} procedures` };
    }
  }
  // 「was/were available in N of M patients」（例: EAST-AFNET 4 がんサブ解析: Cancer history was available in 2779 of 2789 patients）
  // ただし「included the first M consecutive patients ... Follow-up ... was available in N patients」（例: 42234368）はコホート総数 M（追跡可能 N 例）として返す
  const availableInOfMatch = lowerCombined.match(new RegExp(`\\b(?:was|were)\\s+available\\s+(?:in|for)\\s+(${NUM_TOKEN})\\s+(?:of\\s+${NUM_TOKEN}\\s+)?${SUBJECT_NOUN}\\b`, 'i'));
  if (availableInOfMatch) {
    const val = parseFlexibleInt(availableInOfMatch[1]);
    if (val > 0) {
      const cohortFirstM = lowerCombined.match(new RegExp(`\\bincluded\\s+(?:the\\s+)?first\\s+(${NUM_TOKEN})\\s+consecutive\\s+${SUBJECT_NOUN}\\b`, 'i'));
      if (cohortFirstM) {
        const cohortN = parseFlexibleInt(cohortFirstM[1]);
        if (cohortN > val) {
          return { sampleSize: cohortN, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${cohortN} (追跡可能${val}例)` };
        }
      }
      return { sampleSize: val, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `analyzed:${availableInOfMatch[0].slice(0, 60)}` };
    }
  }

  // スクリーニング数・目標症例数・細胞用量（× 10）・有害事象発生文・群内分母・測定/手技/研究件数を除外したテキスト
  const cleanCombined = lowerCombined
    .replace(/[^.;]*\b(?:assessed for eligibility|invited to participate|target sample|planned sample|screened for eligibility)\b[^.;]*[.;]?/gi, ' ')
    .replace(/[^.;]*\b(?:serious\s+)?(?:adverse\s+events?|complications?|safety\s+end-?point\s+events?)\b[^.;]{0,60}\b(?:occurred|observed|reported)\s+in\b[^.;]*[.;]?/gi, ' ')
    .replace(/(?:\d+(?:\.\d+)?\s*[×x]\s*10(?:\^\d+)?)/gi, ' ')
    .replace(new RegExp(`\\b(?:occurred in|resulting in)\\s+${NUM_TOKEN}\\s+${SUBJECT_NOUN}\\b`, 'gi'), ' ')
    .replace(new RegExp(`\\bin\\s+${NUM_TOKEN}\\s*(?:\\([^)]*\\)\\s*)?,\\s*${NUM_TOKEN}\\s*(?:\\([^)]*\\)\\s*)?,\\s*and\\s+${NUM_TOKEN}\\s+${SUBJECT_NOUN}\\s*(?:\\([^)]*\\)\\s*)?,?\\s*respectively\\b`, 'gi'), ' ')
    .replace(new RegExp(`\\b${NUM_TOKEN}\\s+of\\s+${NUM_TOKEN}\\s+${SUBJECT_NOUN}\\b`, 'gi'), ' ')
    .replace(new RegExp(`\\b${NUM_TOKEN}\\s+(?:(?!(?:subjects?|patients?|participants?|individuals?)\\b)[a-z-]+\\s+){0,2}?(?:electrograms?|measurements?|procedures?|studies|recordings?|signals?|lesions?|applications?|impulses?|beats?|segments?|reports?)\\b`, 'gi'), ' ')
    .replace(new RegExp(`\\bwith\\s*(?:≥|>=|at\\s+least|>)\\s*${NUM_TOKEN}\\s+${SUBJECT_NOUN}\\b`, 'gi'), ' ')
    .replace(new RegExp(`\\b(?:among|of)\\s+(?:the\\s+)?${NUM_TOKEN}\\s+(?:screened|eligible)\\s+${SUBJECT_NOUN}\\b`, 'gi'), ' ');

  // 1. 最優先（Tier 1）：解析対象総数・ITT解析数・全体コホート数を明示するパターン
  // 1a. 「Among N consecutive ..., M patients ... were included in the analysis」や「N met inclusion criteria」「N/M completed data transfer」「from N individual patients」「Of N women and M men」「performed on N patients ... Of the M patients without」等の明示的解析コホートを最優先
  const sumAssignedTwoArms = cleanCombined.match(new RegExp(`\\b(${NUM_TOKEN})\\s+(?:${SUBJECT_NOUN}\\s+)?were\\s+(?:assigned|allocated|randomi[sz]ed)\\s+to\\s+[^.;]{1,60}\\band\\s+(${NUM_TOKEN})\\s+(?:${SUBJECT_NOUN}\\s+)?(?:to|were\\s+(?:assigned|allocated))\\b`, 'i'));
  if (sumAssignedTwoArms) {
    const v1 = parseFlexibleInt(sumAssignedTwoArms[1]);
    const v2 = parseFlexibleInt(sumAssignedTwoArms[2]);
    if (v1 > 0 && v2 > 0) {
      return { sampleSize: v1 + v2, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${v1}+${v2} (${sumAssignedTwoArms[0].slice(0, 50)})` };
    }
  }
  const sumCarriersAndRelatives = cleanCombined.match(new RegExp(`\\bwe\\s+examined\\s+(${NUM_TOKEN})\\s+[a-z0-9-]+\\s+carriers\\s+and\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9/-]+\\s+){0,4}?relatives\\b`, 'i'));
  if (sumCarriersAndRelatives) {
    const v1 = parseFlexibleInt(sumCarriersAndRelatives[1]);
    const v2 = parseFlexibleInt(sumCarriersAndRelatives[2]);
    if (v1 > 0 && v2 > 0) {
      return { sampleSize: v1 + v2, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${v1}+${v2} (保有者${v1}例・対照${v2}例)` };
    }
  }
  const hospitalizationsMatch = cleanCombined.match(new RegExp(`\\bamong\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,2}?hospitalizations\\b`, 'i'));
  if (hospitalizationsMatch) {
    const val = parseFlexibleInt(hospitalizationsMatch[1]);
    if (val > 0) {
      return { sampleSize: val, sampleUnit: '件', sampleSizeConfidence: '確定', sampleSizeBasis: `analyzed:${val.toLocaleString()} hospitalizations (入院件数)` };
    }
  }
  const sumStudyAndControl = cleanCombined.match(new RegExp(`\\ba\\s+total\\s+of\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,4}?${SUBJECT_NOUN}[\\s\\S]{0,160}?\\bstudy\\s+group\\b[\\s\\S]{0,360}?\\b(${NUM_TOKEN}|${WORD_NUM_PATTERN})\\s+(?:[a-z0-9-]+\\s+){0,6}?${SUBJECT_NOUN}[\\s\\S]{0,160}?\\b(?:historical\\s+)?control\\s+group\\b`, 'i'));
  if (sumStudyAndControl) {
    const v1 = parseFlexibleInt(sumStudyAndControl[1]);
    const v2 = parseFlexibleInt(sumStudyAndControl[2]) || parseWordNumber(sumStudyAndControl[2]);
    if (v1 > 0 && v2 > 0) {
      return { sampleSize: v1 + v2, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${v1}+${v2} (介入${v1}例・対照${v2}例)` };
    }
  }
  const sumWomenMen = cleanCombined.match(new RegExp(`\\bof\\s+(${NUM_TOKEN})\\s+(?:women|men)\\s+and\\s+(${NUM_TOKEN})\\s+(?:men|women)\\b`, 'i'));
  if (sumWomenMen) {
    const v1 = parseFlexibleInt(sumWomenMen[1]);
    const v2 = parseFlexibleInt(sumWomenMen[2]);
    if (v1 > 0 && v2 > 0) {
      return { sampleSize: v1 + v2, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${v1}+${v2} (${sumWomenMen[0].slice(0, 45)})` };
    }
  }
  const sumBiopsyTwoGroups = cleanCombined.match(new RegExp(`\\bperformed\\s+on\\s+(${NUM_TOKEN})\\s+${SUBJECT_NOUN}[\\s\\S]{0,180}?\\bof\\s+the\\s+(${NUM_TOKEN})\\s+${SUBJECT_NOUN}\\s+without\\b`, 'i'));
  if (sumBiopsyTwoGroups) {
    const v1 = parseFlexibleInt(sumBiopsyTwoGroups[1]);
    const v2 = parseFlexibleInt(sumBiopsyTwoGroups[2]);
    if (v1 > 0 && v2 > 0) {
      return { sampleSize: v1 + v2, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${v1}+${v2} patients` };
    }
  }
  const explicitAnalyzedRegexes = [
    new RegExp(`\\ba\\s+total\\s+of\\s+${NUM_TOKEN}\\s+(?:rcts?|studies|trials)\\s*\\(\\s*n\\s*=\\s*(${NUM_TOKEN})\\s*\\)`, 'gi'),
    new RegExp(`\\b(?:clinical\\s+)?studies\\s+with\\s+(${NUM_TOKEN})\\s+${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\bcontributed\\s+(${NUM_TOKEN})\\s+(?:subjects|patients)\\b`, 'gi'),
    new RegExp(`\\brecordings?\\s+from\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,2}?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\bamong\\s+${NUM_TOKEN}\\s+[^.;]{0,90},\\s*(${NUM_TOKEN})\\s+${SUBJECT_NOUN}\\b(?:[^.]|\\d\\.\\d){0,150}\\bwere\\s+included\\s+in\\s+the\\s+analysis\\b`, 'gi'),
    new RegExp(`\\b(${NUM_TOKEN})\\s+(?:${SUBJECT_NOUN}\\s+)?met\\s+(?:the\\s+)?(?:analysis|inclusion)\\s+criteria\\b`, 'gi'),
    new RegExp(`\\b(${NUM_TOKEN})\\s*\\/\\s*${NUM_TOKEN}\\s*(?:\\([^)]*\\)\\s*)?completed\\s+data\\s+transfer\\b`, 'gi'),
    new RegExp(`\\bfrom\\s+(${NUM_TOKEN})\\s+individual\\s+patients\\b`, 'gi'),
    new RegExp(`\\ball\\s+(${NUM_TOKEN})\\s+${SUBJECT_NOUN}\\s+(?:implanted|undergoing|enrolled|included|treated|followed)\\b`, 'gi'),
    new RegExp(`\\bin\\s+a\\s+cohort\\s+of\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,5}?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\ba\\s+subset\\s+of\\s+${SUBJECT_NOUN}\\s*\\(\\s*n\\s*=\\s*(${NUM_TOKEN})\\s*\\)`, 'gi'),
    new RegExp(`\\bfrom\\s+${NUM_TOKEN}\\s+${SUBJECT_NOUN}[^.;]{0,60},\\s*(${NUM_TOKEN})\\s*(?:\\([^)]*\\)\\s*){0,2}were\\s+(?:included|analyzed|analysed|enrolled)\\b`, 'gi'),
    new RegExp(`\\bof\\s+(?:the\\s+)?${NUM_TOKEN}\\s+(?:[a-z0-9-]+\\s+){0,2}?${SUBJECT_NOUN}[^.;(]{0,120},\\s*(${NUM_TOKEN})(?!\\s*%|\\s*percent)(?:\\s+${SUBJECT_NOUN})?[^.;]{0,160}\\bwere\\s+(?:retrospectively\\s+|prospectively\\s+)?(?:included|analyzed|analysed)\\b`, 'gi')
  ];
  for (const re of explicitAnalyzedRegexes) {
    const m = re.exec(cleanCombined);
    if (m) {
      const val = parseFlexibleInt(m[1]);
      if (val > 0) {
        return { sampleSize: val, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `analyzed:${m[0].slice(0, 60)}` };
      }
    }
  }

  const analyzedPriorityRegexes = [
    new RegExp(`\\boverall,\\s*(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,2}?${SUBJECT_NOUN}\\s+(?:underwent|were\\s+(?:included|analyzed|analysed))\\b`, 'gi'),
    new RegExp(`\\b(?:all\\s+)?(${NUM_TOKEN})\\s+(?:randomi[sz]ed\\s+)?${SUBJECT_NOUN}\\s+(?:took\\s+at\\s+least[^.;]{0,70}\\s+and\\s+)?were\\s+included\\s+in\\s+the\\s+(?:primary|intention-to-treat|final|main)\\s+analysis\\b`, 'gi'),
    new RegExp(`\\b(?:we\\s+analyzed|we\\s+analysed|analyzed|analysed)\\s+(?:all\\s+)?(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,3}?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\bamong\\s+(?:the\\s+)?(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,3}?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\ba\\s+total\\s+of\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,4}?(?:physicians|respondents|clinicians|electrophysiologists)[^.;]{0,40}\\bresponded\\b`, 'gi'),
    new RegExp(`\\ba\\s+total\\s+of\\s+(${NUM_TOKEN})\\s+(?!rcts?\\b|trials?\\b|studies\\b|cohorts?\\b|centers?\\b|centres?\\b|articles?\\b|papers?\\b|reports?\\b)(?:\\((?!\\s*\\d+(?:\\.\\d+)?\\s*%\\s*\\))[^)]{1,80}\\)\\s+)?(?:[a-z-]+\\s+){0,3}?${SUBJECT_NOUN}(?!\\s+(?:\\([^)]*\\)\\s*)?(?:responded|were\\s+responders)\\b|\\s+were\\s+(?:assigned|allocated|randomi[sz]ed)\\s+to\\s+(?:the\\s+)?(?:[a-z0-9-]+\\s+){1,5}?(?:group|arm)\\b)`, 'gi'),
    new RegExp(`\\bcohort\\s+study\\s+of\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,2}?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\bmeta-analysis\\s+of\\s+(${NUM_TOKEN})\\s+${SUBJECT_NOUN}\\b`, 'gi')
  ];

  const analyzedCandidates = [];
  let analyzedBasis = '';
  for (const re of analyzedPriorityRegexes) {
    let m;
    while ((m = re.exec(cleanCombined)) !== null) {
      const val = parseFlexibleInt(m[1]);
      if (val > 0) {
        analyzedCandidates.push({ val, phrase: m[0].slice(0, 60) });
      }
    }
  }
  if (analyzedCandidates.length > 0) {
    analyzedCandidates.sort((a, b) => b.val - a.val);
    return { sampleSize: analyzedCandidates[0].val, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `analyzed:${analyzedCandidates[0].phrase}` };
  }

  // 2. 次優先（Tier 2）：登録数・ランダム化総数（群別「to the X group」を除外、英語数詞にも対応）
  const randomizedPriorityRegexes = [
    new RegExp(`\\bof\\s+(?:the\\s+)?(${NUM_TOKEN})\\s+(?:enrolled\\s+|randomi[sz]ed\\s+|included\\s+)?(?:[a-z0-9-]+\\s+){0,2}?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\b(${NUM_TOKEN}|${WORD_NUM_PATTERN})\\s+were\\s+(?:randomi[sz]ed|randomly\\s+(?:assigned|allocated))(?!\\s+to\\s+(?:the\\s+)?(?:[a-z0-9-]+\\s+){1,5}?(?:group|arm)\\b)`, 'gi'),
    new RegExp(`\\b(?:patients|participants|subjects|individuals)\\s*\\(\\s*n\\s*=\\s*(${NUM_TOKEN})\\s*\\)(?:\\s+were\\s+randomi[sz]ed)?`, 'gi'),
    new RegExp(`\\b(${NUM_TOKEN}|${WORD_NUM_PATTERN})\\s+(?:[a-z0-9-]+\\s+){0,2}?${SUBJECT_NOUN}(?:\\s+(?:[^.;]|\\d\\.\\d){1,160}\\s+|\\s*\\([^)]*\\)\\s+(?:who\\s+)?|\\s+)(?:were\\s+(?:randomized|randomised|assigned|randomly\\s+assigned|randomly\\s+allocated|enrolled)(?!\\s+to\\s+(?:the\\s+)?(?:[a-z0-9-]+\\s+){1,5}?(?:group|arm)\\b)|underwent)\\b`, 'gi'),
    new RegExp(`\\b(${NUM_TOKEN}|${WORD_NUM_PATTERN})\\s+consecutive(?:ly)?\\s+(?:[a-z-]+\\s+){0,2}?(?:${SUBJECT_NOUN}|young\\s+adults)\\b`, 'gi'),
    new RegExp(`\\b(?:total\\s+of|including|involving|comprising|enrolled|randomized|randomised|included)\\s+(${NUM_TOKEN})\\s+(?:[a-z0-9-]+\\s+){0,2}?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\(\\s*n\\s*=\\s*(${NUM_TOKEN})\\s+${SUBJECT_NOUN}\\s*\\)`, 'gi')
  ];

  const highCandidates = [];
  for (const re of randomizedPriorityRegexes) {
    let m;
    while ((m = re.exec(cleanCombined)) !== null) {
      const val = parseFlexibleInt(m[1]) || parseWordNumber(m[1]);
      if (val > 0) highCandidates.push({ val, phrase: m[0].slice(0, 60) });
    }
  }

  if (highCandidates.length > 0) {
    highCandidates.sort((a, b) => b.val - a.val);
    return { sampleSize: highCandidates[0].val, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${highCandidates[0].phrase}` };
  }

  // 2b. 2群の「in X of N1 patients (...) in the A group and in Y of N2 patients (...) in the B group」から総数 N1+N2 を算出（例: AVANT GUARD 207+103=310）
  const twoArmDenomMatch = lowerAbs.match(new RegExp(`\\bin\\s+${NUM_TOKEN}\\s+of\\s+(${NUM_TOKEN})\\s+${SUBJECT_NOUN}[^.]{0,180}?\\b(?:group|arm)\\b\\s+and\\s+(?:in\\s+)?${NUM_TOKEN}\\s+of\\s+(${NUM_TOKEN})\\s+${SUBJECT_NOUN}[^.]{0,180}?\\b(?:group|arm)\\b`, 'i'));
  if (twoArmDenomMatch) {
    const d1 = parseFlexibleInt(twoArmDenomMatch[1]);
    const d2 = parseFlexibleInt(twoArmDenomMatch[2]);
    if (d1 >= 5 && d2 >= 5) {
      return { sampleSize: d1 + d2, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `cohort:${d1}+${d2} patients (two-arm denominator)` };
    }
  }

  // 2. 次点：一般的な「N patients/subjects/cases/participants」表記（イベント発症文を除外）
  const nonEventCombined = cleanCombined.replace(new RegExp(`\\b${NUM_TOKEN}\\s+${SUBJECT_NOUN}\\s+(?:\\([^)]*\\)\\s+)?(?:developed|experienced|died|had\\s+events|met\\s+the)\\b`, 'gi'), ' ');
  const generalRegexes = [
    new RegExp(`\\b(${NUM_TOKEN}|${WORD_NUM_PATTERN})\\s+(?:consecutive\\s+|adult\\s+|af\\s+|peaf\\s+|vt\\s+|pvc\\s+|at\\s+)?${SUBJECT_NOUN}\\b`, 'gi'),
    new RegExp(`\\b(?:enrolled|included|studied|treated|evaluated|followed)\\s+(${NUM_TOKEN})(?!\\s*(?:electrograms?|measurements?|procedures?|studies|recordings?|signals?|lesions?|applications?|impulses?|beats?|segments?|reports?)\\b)`, 'gi')
  ];
  const generalCandidates = [];
  for (const re of generalRegexes) {
    let m;
    while ((m = re.exec(nonEventCombined)) !== null) {
      const val = parseFlexibleInt(m[1]) || parseWordNumber(m[1]);
      if (val > 0) generalCandidates.push({ val, phrase: m[0].slice(0, 60) });
    }
  }

  // 3. 群別の n= 表記を収集（例: (n = 102) ... (n = 107)）
  const nEqValues = [];
  const nEqRe = new RegExp(`\\bn\\s*=\\s*(${NUM_TOKEN})\\b`, 'gi');
  let nm;
  while ((nm = nEqRe.exec(lowerAbs)) !== null) {
    const val = parseFlexibleInt(nm[1]);
    if (val > 0) nEqValues.push(val);
  }

  if (generalCandidates.length > 0) {
    generalCandidates.sort((a, b) => b.val - a.val);
    const maxGeneral = generalCandidates[0].val;
    if (nEqValues.length >= 2) {
      const sumArms = nEqValues.slice(0, 4).reduce((a, b) => a + b, 0);
      if (generalCandidates.some(c => c.val === sumArms)) {
        return { sampleSize: sumArms, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `general+arms:${sumArms}` };
      }
    }
    if (maxGeneral > 2 || isCaseReport || isCaseSeries) {
      return { sampleSize: maxGeneral, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: `general:${generalCandidates[0].phrase}` };
    }
  }

  if (nEqValues.length >= 2) {
    const armCandidates = nEqValues.filter(v => v >= 5);
    if (armCandidates.length >= 2 && armCandidates.length <= 4) {
      const sum = armCandidates.reduce((a, b) => a + b, 0);
      return { sampleSize: sum, sampleUnit: '例', sampleSizeConfidence: '推定', sampleSizeBasis: `n-eq-sum:${armCandidates.join('+')}` };
    }
    const maxNEq = Math.max(...nEqValues);
    if (maxNEq > 2 || isCaseReport || isCaseSeries) {
      return { sampleSize: maxNEq, sampleUnit: '例', sampleSizeConfidence: '推定', sampleSizeBasis: `n-eq-max:${maxNEq}` };
    }
  }
  if (nEqValues.length === 1 && (nEqValues[0] > 2 || isCaseReport || isCaseSeries)) {
    return { sampleSize: nEqValues[0], sampleUnit: '例', sampleSizeConfidence: '推定', sampleSizeBasis: `n-eq-single:${nEqValues[0]}` };
  }

  // 4. 症例報告・ケースシリーズ
  if (isCaseReport && !isCaseSeries) {
    const singleCaseSignals = /\b(?:a\s+case\s+(?:of|report)|we\s+(?:report|present)\s+a\s+case|\d+-year-old\s+(?:man|woman|male|female|patient))\b/i;
    if (singleCaseSignals.test(combined)) {
      return { sampleSize: 1, sampleUnit: '例', sampleSizeConfidence: '確定', sampleSizeBasis: 'case-report:single' };
    }
  }

  return { sampleSize: 0, sampleUnit: '例', sampleSizeConfidence: '不明', sampleSizeBasis: 'none' };
}

/**
 * Publication Type 優先の研究デザイン判定と根拠 (designBasis) + 症例数抽出
 * @param {string} titleOrLower タイトル
 * @param {string} abstractOrLower 抄録
 * @param {string[]} pubTypeNames PubMed PublicationTypeList
 */
export function classifyStudyDesignAndSampleSize(titleOrLower, abstractOrLower, pubTypeNames = [], meshTerms = []) {
  const title = String(titleOrLower || '');
  const abs = String(abstractOrLower || '');
  const lowerTitle = title.toLowerCase();
  const lowerAbs = abs.toLowerCase();
  const pts = (Array.isArray(pubTypeNames) ? pubTypeNames : []).map(pt => String(pt || '').toLowerCase());
  const mesh = (Array.isArray(meshTerms) ? meshTerms : []).map(m => String(m || '').toLowerCase());

  const hasPt = (kw) => pts.some(pt => pt.includes(kw));

  const isMetaOrSysReviewPt = hasPt('meta-analysis') || hasPt('systematic review') || hasPt('network meta-analysis');
  const isMetaOrSysReviewText =
    /\b(?:meta-?analysis|meta-?regression|systematic\s+review|pooled\s+analysis)\b/i.test(lowerTitle) ||
    /\b(?:systematic\s+review\s+and\s+meta-?analysis|network\s+meta-?analysis|aggregate-data\s+meta-?analysis|study-level\s+random-?effects\s+meta-?analysis|(?:we\s+(?:conducted|performed)|was\s+performed\s+as)\s+(?:a|an)\s+(?:[a-z-]+\s+){0,3}?meta-?analysis|inverse-variance\s+random-effects|pooled\s+using\s+a\s+random-effects|prisma\s+guid(?:ance|elines))\b/i.test(lowerAbs);
  const isClinicalMetaOrSysReview = (isMetaOrSysReviewPt || isMetaOrSysReviewText) && /\b\d[\d,]*\s+patients\b/i.test(lowerAbs);

  const hasAnimalsMesh = mesh.some(m => m === 'animals' || /\b(?:mice|rats|swine|dogs|rabbits|sheep)\b/.test(m));
  const hasHumansMesh = mesh.some(m => m === 'humans');
  const hasClinicalPatientEnrollment =
    /\b(?:this\s+study\s+included\s+patients|patients\s+undergoing|a\s+total\s+of\s+\d+\s+patients|\d+\s+patients\s+(?:were\s+enrolled|were\s+randomized|in\s+the\s+experimental\s+group))\b/i.test(lowerAbs) &&
    !ANIMAL_SPECIES_RE.test(lowerTitle + ' ' + lowerAbs) &&
    !/\b(?:in\s+vitro|ex\s+vivo)\b/i.test(lowerTitle);
  const isBasicStudy =
    !isClinicalMetaOrSysReview &&
    !hasClinicalPatientEnrollment && (
      (hasAnimalsMesh && !hasHumansMesh) ||
      ANIMAL_BASIC_TEXT_RE.test(lowerTitle) ||
      (/\b(?:preclinical|animal model|large-animal model|in vitro|ex vivo|cardiomyocyte)\b/i.test(lowerAbs) && !/\b\d+\s+patients\b/i.test(lowerAbs))
    );

  let designRank = 3;
  let studyTypeLabel = '観察研究・その他';
  let designBasis = 'default:observational';

  const isProtocolText =
    hasPt('clinical trial protocol') ||
    /\b(?:protocol\s+for\s+(?:the\s+)?|rationale\s+and\s+(?:study\s+)?design|study\s+protocol|trial\s+protocol|design\s+and\s+rationale)\b/i.test(lowerTitle);

  const isCaseSeries = /\bcase\s+series\b/i.test(lowerTitle) || /\bcase\s+series\b/i.test(lowerAbs);
  const isCaseReport = hasPt('case reports') ||
    /\b(?:case\s+report|a\s+case\s+of)\b/i.test(lowerTitle) ||
    lowerTitle.startsWith('case ') ||
    /\bpresenting\s+a\s+case\b/i.test(lowerAbs) ||
    isCaseSeries;

  // 抄録・タイトルでの「当該試験がランダム化比較試験である」明記チェック（non-randomized・BACKGROUNDの既存RCT言及を除外）
  const sanitizedAbs = lowerAbs.replace(/\bnon[- ]?randomi[sz](?:ed|ation)\b/gi, '');
  const methodsStart = sanitizedAbs.search(/\b(?:methods|design|materials and methods|study design|patients and methods)\s*:/i);
  const absForDesign = methodsStart >= 0 ? sanitizedAbs.slice(methodsStart) : sanitizedAbs;
  const hasExplicitRandomizationInAbstract =
    /\b(?:randomi[sz]ed(?:,\s*|\s+)(?:(?:clinical|controlled|comparative|crossover|open-label|double-blind|single-blind|multicenter|parallel-group)\s*,?\s*){0,3}trial)\b/i.test(absForDesign) ||
    /\b(?:1\s*:\s*1\s+parallel-group\s+randomi[sz]ed|1\s*:\s*1\s+randomi[sz]ation|randomly\s+assigned\s*\(\s*1\s*:\s*1\s*\))\b/i.test(absForDesign) ||
    /\b(?:patients|participants|subjects)\s+were\s+(?:randomi[sz]ed|randomly\s+(?:assigned|allocated|divided))\b/i.test(absForDesign) ||
    /\brandomly\s+(?:assigned|allocated|divided)\s+(?:1\s*:\s*1|in\s+a\s+1\s*:\s*1|to\s+receive)\b/i.test(absForDesign) ||
    /\b(?:this|present)\s+(?:prospective,\s+)?(?:open-label,\s+)?(?:multicenter,\s+)?(?:\d+\s*:\s*\d+\s+(?:parallel-group\s+)?)?randomi[sz]ed\b/i.test(absForDesign);

  const hasExplicitRandomizationInTitle =
    !/\bnon[- ]?randomi[sz]ed\b/i.test(lowerTitle) &&
    /\b(?:randomi[sz]ed\s+(?:clinical\s+|controlled\s+)?trial|randomi[sz]ed\s+comparison)\b/i.test(lowerTitle);

  // 判定順序: 1. 基礎・動物判定 → 2. メタ分析 → 3. プロトコル → 4. RCT → 5. その他
  if (isBasicStudy) {
    designRank = 3.5;
    studyTypeLabel = '基礎研究';
    designBasis = hasAnimalsMesh ? 'mesh:animals' : 'text:animal/basic';
  }
  else if (isMetaOrSysReviewPt || isMetaOrSysReviewText) {
    designRank = 1.5;
    studyTypeLabel = 'メタ分析';
    designBasis = isMetaOrSysReviewPt ? 'pubType:Meta-Analysis/Systematic Review' : 'text:meta-analysis/systematic-review';
  }
  else if (isProtocolText) {
    designRank = 5;
    studyTypeLabel = '試験プロトコル';
    designBasis = hasPt('clinical trial protocol') ? 'pubType:Clinical Trial Protocol' : 'title:study-protocol';
  }
  // 3. Publication Type: Randomized Controlled Trial（複数試験の統合観察解析「across three/multiple clinical trials」で無作為化記載がない場合は除外）
  else if (hasPt('randomized controlled trial') && !(/\bacross\s+(?:three|two|multiple|\d+)\s+(?:clinical\s+)?trials\b/i.test(absForDesign) && !hasExplicitRandomizationInAbstract && !hasExplicitRandomizationInTitle)) {
    designRank = 1;
    studyTypeLabel = '無作為化比較試験 (RCT)';
    designBasis = 'pubType:Randomized Controlled Trial';
  }
  // 4. Publication Type: Clinical Trial (Phase I-IV 含む) → ランダム化明記がある場合のみ RCT、なければ臨床試験（単群等）
  else if (hasPt('clinical trial') || hasPt('equivalence trial') || hasPt('pragmatic clinical trial')) {
    if (hasExplicitRandomizationInTitle || hasExplicitRandomizationInAbstract) {
      designRank = 1;
      studyTypeLabel = '無作為化比較試験 (RCT)';
      designBasis = 'pubType:Clinical Trial+abstract:randomization';
    } else {
      designRank = 2.5;
      studyTypeLabel = '臨床試験（単群等）';
      designBasis = 'pubType:Clinical Trial(non-randomized)';
    }
  }
  // 5. Publication Type: Guideline / Consensus
  else if (hasPt('guideline') || hasPt('practice guideline') || hasPt('consensus development conference')) {
    designRank = 4;
    studyTypeLabel = 'ガイドライン・コンセンサス';
    designBasis = 'pubType:Guideline';
  }
  // 6. Publication Type: Review または抄録中の明示的総説表現
  else if (hasPt('review') || /\bthis\s+(?:state-of-the-art|narrative|clinical|comprehensive|topical|focused|expert)\s+review\b/i.test(lowerAbs)) {
    designRank = 4;
    studyTypeLabel = 'レビュー・総説';
    designBasis = hasPt('review') ? 'pubType:Review' : 'text:review';
  }
  // 7. 症例報告 / ケースシリーズ
  else if (isCaseReport) {
    designRank = 99;
    studyTypeLabel = '症例報告 (Case Report)';
    designBasis = hasPt('case reports') ? 'pubType:Case Reports' : (isCaseSeries ? 'text:case-series' : 'text:case-report');
  }
  // 8. 上記以外（Journal Article 等）→ 抄録・タイトル中のランダム化表現等で判定し根拠を記録
  else if (hasExplicitRandomizationInTitle || hasExplicitRandomizationInAbstract) {
    designRank = 1;
    studyTypeLabel = '無作為化比較試験 (RCT)';
    designBasis = hasExplicitRandomizationInTitle ? 'title:randomized-trial' : 'abstract:randomization';
  } else if (/\b(?:first[- ]in[- ]human|single[- ]arm)\b/i.test(lowerTitle) || /\b(?:first[- ]in[- ]human|single[- ]arm)\b/i.test(lowerAbs)) {
    designRank = 2.5;
    studyTypeLabel = '臨床試験（単群等）';
    designBasis = 'text:single-arm/first-in-human';
  } else if (/\b(?:maude|faers|manufacturer\s+and\s+user\s+facility\s+device\s+experience|fda\s+adverse\s+event\s+reporting)\b/i.test(`${lowerTitle} ${lowerAbs}`)) {
    designRank = 3;
    studyTypeLabel = '観察研究・その他';
    designBasis = 'text:database/pharmacovigilance';
  } else {
    const absBeforeConclusion = lowerAbs.split(/\bconclusions?(?:\s+and\s+relevance)?\s*:/i)[0] || lowerAbs;
    const isExplicitRetrospectiveStudy = /\bthis\s+(?:single[- ]center,?\s+|multi[- ]?center,?\s+)?retrospective\b|\bretrospective(?:,\s*|\s+)(?:single[- ]center|multi[- ]?center|before[- ]and[- ]after|observational|cohort|analysis|study)\b/i.test(absBeforeConclusion);
    if (
      !isExplicitRetrospectiveStudy && (
        lowerTitle.includes('prospective') ||
        /\bprospective(?:,\s*|\s+)(?:(?:multicenter|multi-center|single-center|observational|cohort|international|nationwide|clinical|open-label|non-?randomi[sz]ed)\s+){0,3}(?:study|cohort|registry|analysis|evaluation)\b/i.test(absBeforeConclusion) ||
        absBeforeConclusion.includes('prospectively enrolled')
      )
    ) {
      designRank = 2;
      studyTypeLabel = '前向き研究 (Prospective)';
      designBasis = 'text:prospective';
    }
  }

  const { sampleSize, sampleUnit, sampleSizeConfidence, sampleSizeBasis } = extractSampleSize(title, abs, {
    isCaseReport,
    isCaseSeries,
    isBasicStudy
  });

  return { designRank, studyTypeLabel, designBasis, sampleSize, sampleUnit, sampleSizeConfidence, sampleSizeBasis, isBasicStudy };
}

/**
 * xml2js でパースされたネスト型オブジェクト/配列からプレーンテキストノードを再帰的に抽出
 * タグ (<i>, <sub>, <b> 等) が混ざった ArticleTitle や AbstractText の JSON 化けを完全に防止
 */
function extractTextContent(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (typeof node === 'number') return String(node);

  if (Array.isArray(node)) {
    return node.map(extractTextContent).join('');
  }

  if (typeof node === 'object') {
    let result = '';
    // xml2js のテキストノードキー '_' を最優先
    if (node._) {
      result += extractTextContent(node._);
    }
    // その他の子ノード (i, sub, sup, b など) のテキストを連結
    for (const key of Object.keys(node)) {
      if (key !== '_' && key !== '$' && key !== 'Label') {
        const val = extractTextContent(node[key]);
        if (val) {
          result += (result && !result.endsWith(' ') && !val.startsWith(' ') ? ' ' : '') + val;
        }
      }
    }
    return result;
  }

  return String(node);
}

/**
 * ノードまたは文字列からプレーンテキストを安全に抽出し、
 * 万が一 JSON オブジェクト形式 (例: {"_":"...", "sub":"V"}) が混入していた場合も完全除去する
 */
export function cleanTextContent(node) {
  if (!node) return '';
  let str = typeof node === 'object' ? extractTextContent(node) : String(node);

  // JSON 化け文字列の最終防御
  if (str.includes('{"_":') || str.includes('{ "_":')) {
    try {
      const parsed = JSON.parse(str);
      if (parsed) {
        str = extractTextContent(parsed);
      }
    } catch {
      str = str.replace(/\{\s*"_"\s*:\s*"([^"]+)"[^\}]*\}/g, '$1');
    }
  }

  return str.replace(/<\/?[a-zA-Z][^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

/**
 * xml2js は混在コンテンツ (<i>P</i> = 0.01, <i>SCN5A</i>-Related) の子要素順を崩すため、
 * 生XMLからインラインタグをその場で除去して正確な語順・不等号・遺伝子名位置を保持する。
 */
export function extractInlineTextsFromXml(xmlData) {
  const map = new Map();
  if (!xmlData || typeof xmlData !== 'string') return map;
  const articleBlocks = xmlData.match(/<PubmedArticle>[\s\S]*?<\/PubmedArticle>/g) || [];
  for (const block of articleBlocks) {
    const pmidMatch = block.match(/<PMID[^>]*>(\d+)<\/PMID>/);
    if (!pmidMatch) continue;
    const pmid = pmidMatch[1];

    let rawTitle = '';
    const titleMatch = block.match(/<ArticleTitle>([\s\S]*?)<\/ArticleTitle>/);
    if (titleMatch) {
      rawTitle = decodeXmlEntities(titleMatch[1].replace(/<\/?[a-zA-Z][^>]*>/g, '')).replace(/\s+/g, ' ').trim();
    }

    const absMatches = [...block.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)];
    let rawAbstract = '';
    if (absMatches.length > 0) {
      const parts = absMatches.map((m) => {
        const attrs = m[1] || '';
        const labelMatch = attrs.match(/\bLabel="([^"]+)"/i);
        const body = decodeXmlEntities(m[2].replace(/<\/?[a-zA-Z][^>]*>/g, '')).replace(/\s+/g, ' ').trim();
        if (!body) return '';
        if (labelMatch && labelMatch[1] && labelMatch[1].toUpperCase() !== 'UNASSIGNED') {
          return `${labelMatch[1]}:\n${body}`;
        }
        return body;
      }).filter(Boolean);
      rawAbstract = parts.join('\n\n').trim();
    }

    map.set(pmid, { rawTitle, rawAbstract });
  }
  return map;
}

/**
 * PubMed AbstractText (構造化抄録) から BACKGROUND / OBJECTIVE / METHODS / RESULTS / CONCLUSIONS の各セクションをLabel付きで漏れなく抽出整形
 */
function formatAbstractStructured(absNode) {
  if (!absNode) return '';

  const nodes = Array.isArray(absNode) ? absNode : [absNode];
  const parts = [];

  for (const node of nodes) {
    if (typeof node === 'string') {
      const text = cleanTextContent(node);
      if (text) parts.push(text);
      continue;
    }

    if (typeof node === 'object' && node) {
      const label = node.Label || node.label || node.NlmCategory || node.nlmCategory || '';
      const content = cleanTextContent(node._ || node);

      if (label && content) {
        const cleanLabel = String(label).toUpperCase().trim();
        parts.push(`${cleanLabel}:\n${content}`);
      } else if (content) {
        parts.push(content);
      }
    }
  }

  let fullAbstract = parts.join('\n\n');

  // ラベルが未付与のテキスト抄録の場合、本文内の見出しキーを検出して改行・空行区切り整形
  if (!/BACKGROUND:\n|BACKGROUND AND AIMS:\n|METHODS:\n|METHODS AND RESULTS:\n|RESULTS:\n|CONCLUSIONS:\n/i.test(fullAbstract)) {
    fullAbstract = fullAbstract
      .replace(/\b(BACKGROUND\s+(?:AND|&)\s+(?:AIMS?|OBJECTIVES?))[:\s]+/gi, '\n\nBACKGROUND AND AIMS:\n')
      .replace(/\b(BACKGROUND|INTRODUCTION)[:\s]+/gi, '\n\nBACKGROUND:\n')
      .replace(/\b(AIMS?|OBJECTIVES?|PURPOSE)[:\s]+/gi, '\n\nOBJECTIVES:\n')
      .replace(/\b(METHODS AND RESULTS|METHODS & RESULTS)[:\s]+/gi, '\n\nMETHODS AND RESULTS:\n')
      .replace(/\b(METHODS|METHODS AND MATERIALS|PATIENTS AND METHODS|STUDY DESIGN)[:\s]+/gi, '\n\nMETHODS:\n')
      .replace(/\b(RESULTS|FINDINGS)[:\s]+/gi, '\n\nRESULTS:\n')
      .replace(/\b(CONCLUSIONS?|SUMMARY)[:\s]+/gi, '\n\nCONCLUSIONS:\n')
      .trim();
  }

  return fullAbstract;
}

/**
 * PubMed APIから過去1年間の指定主要雑誌（Heart Rhythm, Europace, JACC EP, Circ EP, JCE, Circulation, Eur Heart J, J Arrhythm, 心電図 等）の論文をバランス良く取得
 */
export async function fetchCatheterAblationPapers(daysPast = 365, maxResults = 1500) {
  const keywordTerm = `("catheter ablation"[Title/Abstract] OR "pulsed field ablation"[Title/Abstract] OR "arrhythmia"[Title/Abstract] OR "arrhythmias"[Title/Abstract] OR "catheter ablation"[MeSH Terms] OR "pulsed field ablation"[MeSH Terms] OR "arrhythmias, cardiac"[MeSH Terms])`;

  // 各主要雑誌グループ (不整脈専門誌はキーワード縛りなし＋Letter/Editorial/Comment除外で全原著を取得)
  const journalGroups = [
    { name: 'European Heart Journal (EHJ)', query: '("European Heart Journal"[Journal] OR "Eur Heart J"[Journal])', isEpSpecialty: false },
    { name: 'Circulation', query: '("Circulation"[Journal])', isEpSpecialty: false },
    { name: 'Journal of Arrhythmia (JoA)', query: '("Journal of Arrhythmia"[Journal] OR "J Arrhythm"[Journal])', isEpSpecialty: true },
    { name: 'Heart Rhythm', query: '("Heart Rhythm"[Journal])', isEpSpecialty: true },
    { name: 'Heart Rhythm O2', query: '("Heart Rhythm O2"[Journal])', isEpSpecialty: true },
    { name: 'EP Europace', query: '("Europace"[Journal])', isEpSpecialty: true },
    { name: 'JACC EP', query: '("JACC Clin Electrophysiol"[Journal])', isEpSpecialty: true },
    { name: 'Circ EP', query: '("Circ Arrhythm Electrophysiol"[Journal])', isEpSpecialty: true },
    { name: 'JCE', query: '("J Cardiovasc Electrophysiol"[Journal])', isEpSpecialty: true },
    { name: 'JICE', query: '("J Interv Card Electrophysiol"[Journal])', isEpSpecialty: true },
    { name: 'Heart Rhythm Case Rep', query: '("Heart Rhythm Case Rep"[Journal])', isEpSpecialty: true },
    { name: 'NEJM / Nat Med', query: '("N Engl J Med"[Journal] OR "Nat Med"[Journal])', isEpSpecialty: false },
    { name: 'JAMA', query: '("JAMA"[Journal] OR "JAMA Cardiol"[Journal])', isEpSpecialty: false },
    { name: '和文誌 心電図', query: '("Shin-denzu"[Journal] OR "Japanese Journal of Electrocardiology"[Journal])', isEpSpecialty: true },
    { name: '和文誌 心臓', query: '("Shinzo"[Journal])', isEpSpecialty: false }
  ];

  console.log(`[PubMed Fetcher] 全${journalGroups.length}の対象主要雑誌から過去${daysPast}日間の論文を網羅的に収集します...`);

  const groupIdLists = [];
  const searchUrl = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi';
  const excludeTypesTerm = 'NOT ("Letter"[Publication Type] OR "Editorial"[Publication Type] OR "Comment"[Publication Type] OR "Published Erratum"[Publication Type] OR "Congress"[Publication Type] OR "Retraction of Publication"[Publication Type] OR "Retracted Publication"[Publication Type] OR "News"[Publication Type] OR "Biography"[Publication Type] OR "Interview"[Publication Type] OR "Personal Narrative"[Publication Type] OR "Overall"[Publication Type])';

  for (const group of journalGroups) {
    try {
      const searchTerm = group.isEpSpecialty
        ? `${group.query} ${excludeTypesTerm}`
        : `${keywordTerm} AND ${group.query}`;
      const searchDays = daysPast;
      const res = await axios.get(searchUrl, {
        params: {
          db: 'pubmed',
          term: searchTerm,
          reldate: searchDays,
          datetype: 'pdat',
          sort: 'pub_date',
          retmax: 150,
          retmode: 'json'
        }
      });
      const ids = res.data?.esearchresult?.idlist || [];
      console.log(`[PubMed Fetcher] ${group.name}: ${ids.length}件ヒット`);
      groupIdLists.push(ids);
    } catch (err) {
      console.warn(`[PubMed Fetcher] ${group.name} 取得エラー:`, err.message);
    }
    // NCBI API レートリミット (429 Error) 回避のため短いウェイトを挿入
    await new Promise(resolve => setTimeout(resolve, 350));
  }

  // 全雑誌から均等に最新論文を取り込めるようラウンドロビンで結合し、重複IDを除去
  const interleavedIds = [];
  const maxGroupLen = Math.max(0, ...groupIdLists.map(l => l.length));
  for (let i = 0; i < maxGroupLen; i++) {
    for (const list of groupIdLists) {
      if (i < list.length) interleavedIds.push(list[i]);
    }
  }
  let idList = Array.from(new Set(interleavedIds));

  // ヒットが少ない場合の全体補完
  if (idList.length < 50) {
    console.log(`[PubMed Fetcher] 各誌個別のヒット合計 (${idList.length}件) のため、全体補完検索を実施...`);
    const allJournalQuery = `("Europace"[Journal] OR "Heart Rhythm"[Journal] OR "Heart Rhythm O2"[Journal] OR "J Interv Card Electrophysiol"[Journal] OR "JACC Clin Electrophysiol"[Journal] OR "Circ Arrhythm Electrophysiol"[Journal] OR "Heart Rhythm Case Rep"[Journal] OR "J Cardiovasc Electrophysiol"[Journal] OR "Nat Med"[Journal] OR "N Engl J Med"[Journal] OR "JAMA"[Journal] OR "JAMA Cardiol"[Journal] OR "Journal of Arrhythmia"[Journal] OR "J Arrhythm"[Journal] OR "Circulation"[Journal] OR "European Heart Journal"[Journal] OR "Eur Heart J"[Journal])`;
    const fallbackRes = await axios.get(searchUrl, {
      params: { db: 'pubmed', term: `${keywordTerm} AND ${allJournalQuery}`, reldate: daysPast, datetype: 'pdat', sort: 'pub_date', retmax: maxResults, retmode: 'json' }
    });
    const fallbackIds = fallbackRes.data?.esearchresult?.idlist || [];
    idList = Array.from(new Set([...idList, ...fallbackIds]));
  }

  const effectiveMaxResults = Math.max(maxResults, 1500);
  idList = idList.slice(0, effectiveMaxResults);
  console.log(`[PubMed Fetcher] 最終収集論文数: ${idList.length}件`);

  if (idList.length === 0) {
    return [];
  }

  // 2. efetch.fcgi (414 Request-URI Too Long 回避のためPOSTメソッド＆150件ずつバッチ分割取得)
  const fetchUrl = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi';
  const BATCH_SIZE = 150;
  const articlesArray = [];
  const rawInlineMap = new Map();

  for (let i = 0; i < idList.length; i += BATCH_SIZE) {
    const chunkIds = idList.slice(i, i + BATCH_SIZE);
    console.log(`[PubMed Fetcher] 論文詳細XML取得中: ${i + 1}〜${Math.min(i + BATCH_SIZE, idList.length)}件 / 全${idList.length}件...`);

    const formData = new URLSearchParams({
      db: 'pubmed',
      id: chunkIds.join(','),
      retmode: 'xml'
    });

    let fetchSuccess = false;
    for (let retry = 0; retry < 3; retry++) {
      try {
        const fetchRes = await axios.post(fetchUrl, formData.toString(), {
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 25000
        });
        const xmlData = fetchRes.data;
        const batchInline = extractInlineTextsFromXml(xmlData);
        for (const [k, v] of batchInline.entries()) rawInlineMap.set(k, v);

        // 3. XMLパース
        const parsedXml = await parseStringPromise(xmlData, { explicitArray: false, mergeAttrs: true });
        const articleListRaw = parsedXml.PubmedArticleSet?.PubmedArticle;
        const batchArticles = Array.isArray(articleListRaw)
          ? articleListRaw
          : (articleListRaw ? [articleListRaw] : []);
        articlesArray.push(...batchArticles);
        fetchSuccess = true;
        break;
      } catch (err) {
        console.warn(`[PubMed Fetcher] バッチ取得試行 ${retry + 1}/3 失敗 (${i + 1}〜${i + chunkIds.length}):`, err.message);
        if (retry < 2) {
          await new Promise(resolve => setTimeout(resolve, 1500 * (retry + 1)));
        }
      }
    }
    if (!fetchSuccess) {
      console.error(`[PubMed Fetcher] バッチ取得完全失敗 (${i + 1}〜${i + chunkIds.length})`);
    }

    // NCBI API レートリミット回避ウェイト
    await new Promise(resolve => setTimeout(resolve, 350));
  }

  const resultPapers = [];

  for (const item of articlesArray) {
    try {
      const medline = item.MedlineCitation;
      const pmid = medline.PMID?._ || medline.PMID;
      const article = medline.Article;

      // 論文タイトルの完全テキスト抽出（生XMLインライン順優先）
      const inlineEntry = rawInlineMap.get(String(pmid));
      let title = inlineEntry?.rawTitle || cleanTextContent(article.ArticleTitle) || 'No title available';

      // 書簡・手紙・コメント・Editorial (Letter, Response, Reply, Comment等) の厳格除外判定
      const pubTypesRaw = article.PublicationTypeList?.PublicationType;
      const pubTypes = Array.isArray(pubTypesRaw) ? pubTypesRaw : (pubTypesRaw ? [pubTypesRaw] : []);
      const pubTypeNames = pubTypes.map(pt => extractTextContent(pt).toLowerCase());
      const lowerTitle = title.toLowerCase();

      const isLetterOrComment = pubTypeNames.some(pt =>
        EXCLUDED_PUBMED_PUBTYPES.some(ex => pt.includes(ex))
      ) ||
        NON_ARTICLE_TITLE_PATTERNS.some(re => re.test(title)) ||
        lowerTitle.startsWith('letter ') || lowerTitle.startsWith('letter:') || lowerTitle.includes('letter by ') || lowerTitle.includes('letter regarding') || lowerTitle.includes('letter to') ||
        lowerTitle.startsWith('response ') || lowerTitle.startsWith('response:') || lowerTitle.includes('response by ') || lowerTitle.includes('response to ') || lowerTitle.includes('in response') ||
        lowerTitle.startsWith('reply ') || lowerTitle.startsWith('reply:') || lowerTitle.includes('reply to ') || lowerTitle.includes('reply by ') || lowerTitle.includes('author reply') || lowerTitle.includes("author's reply") || lowerTitle.includes("authors' reply") ||
        lowerTitle.startsWith('comment ') || lowerTitle.includes('comment on ') || lowerTitle.includes('comments on ') || lowerTitle.startsWith('editorial') || lowerTitle.includes('corrigendum');

      const ccRaw = medline.CommentsCorrectionsList?.CommentsCorrections;
      const ccArr = Array.isArray(ccRaw) ? ccRaw : (ccRaw ? [ccRaw] : []);
      const hasCommentIn = ccArr.some(cc => String(cc?.RefType || '').toLowerCase() === 'commentin');
      const hasCommentOn = ccArr.some(cc => String(cc?.RefType || '').toLowerCase() === 'commenton');

      // 抄録 (Abstract) - 論説除外判定（hasCommentIn＋抄録あり原著の保持）でも実抄録を使うため先に抽出
      let abstractText = inlineEntry?.rawAbstract || '';
      if (!abstractText && article.Abstract?.AbstractText) {
        abstractText = formatAbstractStructured(article.Abstract.AbstractText);
      }

      const editorialReason = getEditorialExclusionReason({
        title,
        abstract: abstractText,
        publicationTypes: pubTypeNames,
        hasCommentIn,
        hasCommentOn
      });

      if (isLetterOrComment || editorialReason) {
        console.log(`[PubMed Fetcher] 🚫 論説/書簡/コメント論文を除外しました (${editorialReason || 'letter-or-comment'}): PMID ${pmid} - ${title.slice(0, 50)}...`);
        continue;
      }

      // 雑誌情報
      const journal = article.Journal;
      const journalTitle = cleanTextContent(journal?.Title || journal?.ISOAbbreviation || 'Unknown Journal');
      const journalAbbr = cleanTextContent(journal?.ISOAbbreviation || journalTitle);
      const journalIssue = journal?.JournalIssue;
      const volume = journalIssue?.Volume || '';
      const issue = journalIssue?.Issue || '';
      const pagination = article.Pagination?.MedlinePgn || '';

      // 掲載日 (Publication Date)
      // ※ PubDate (冊子/号の年月) に Day が無い月刊誌等で ArticleDate (電子公開日) の Day だけを混ぜると
      // 「2026-Dec-07 (実際は 2026-Jul-07)」のような誤った日付になるため、絶対に混在させない。
      const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const toMonthAbbr = (m) => {
        if (!m) return '';
        const s = String(m).trim();
        const num = parseInt(s, 10);
        if (!isNaN(num) && num >= 1 && num <= 12) return MONTH_NAMES[num - 1];
        return s;
      };

      const pubDateObj = journalIssue?.PubDate;
      let pubYear = pubDateObj?.Year ? String(pubDateObj.Year) : '';
      let pubMonth = pubDateObj?.Month ? toMonthAbbr(pubDateObj.Month) : '';
      let pubDay = pubDateObj?.Day ? String(pubDateObj.Day).padStart(2, '0') : '';

      if (!pubYear && pubDateObj?.MedlineDate) {
        const match = pubDateObj.MedlineDate.match(/\d{4}/);
        if (match) pubYear = match[0];
        pubMonth = pubDateObj.MedlineDate;
      }

      const eDateRaw = article.ArticleDate
        ? (Array.isArray(article.ArticleDate) ? article.ArticleDate[0] : article.ArticleDate)
        : null;
      const eYear = eDateRaw?.Year ? String(eDateRaw.Year) : '';
      const eMonth = eDateRaw?.Month ? toMonthAbbr(eDateRaw.Month) : '';
      const eDay = eDateRaw?.Day ? String(eDateRaw.Day).padStart(2, '0') : '';

      // PubDate に日 (Day) が無い場合、または電子公開日 (ArticleDate) が完全な年月日を持つ場合は電子公開日を優先する
      if (eYear && eMonth && eDay && (!pubDay || !pubYear || !pubMonth)) {
        pubYear = eYear;
        pubMonth = eMonth;
        pubDay = eDay;
      }

      const formattedPubDate = [pubYear, pubMonth, pubDay].filter(Boolean).join('-');

      // 著者リスト
      const rawAuthors = article.AuthorList?.Author;
      const authorArray = Array.isArray(rawAuthors) ? rawAuthors : (rawAuthors ? [rawAuthors] : []);
      const allAuthorsFormatted = authorArray.map(a => {
        const lastName = cleanTextContent(a.LastName || '');
        const initials = cleanTextContent(a.Initials || a.ForeName || '');
        return `${lastName} ${initials}`.trim();
      }).filter(Boolean);
      const authorsFormatted = allAuthorsFormatted.slice(0, 6);

      if (allAuthorsFormatted.length > 6) {
        authorsFormatted.push('et al.');
      }
      const authorsStr = authorsFormatted.join(', ');
      const allAuthorsStr = allAuthorsFormatted.join(', ');

      // DOI
      let doi = '';
      const articleIds = item.PubmedData?.ArticleIdList?.ArticleId;
      const idArray = Array.isArray(articleIds) ? articleIds : (articleIds ? [articleIds] : []);
      const doiObj = idArray.find(id => id.IdType === 'doi');
      if (doiObj) {
        doi = normalizeDoi(cleanTextContent(doiObj));
      }

      // 抄録 (abstractText) は論説除外判定前に抽出済み

      // 出典フォーマット (Vancouver)
      const citation = buildVancouverCitation({
        authors: authorsStr,
        allAuthors: allAuthorsStr,
        title,
        journalAbbr,
        pubYear,
        pubMonth,
        pubDay,
        volume,
        issue,
        pagination,
        doi
      });

      const url = `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`;

      // MeSH 用語 & MajorTopic 抽出
      const rawMeshList = medline.MeshHeadingList?.MeshHeading;
      const meshArr = Array.isArray(rawMeshList) ? rawMeshList : (rawMeshList ? [rawMeshList] : []);
      const meshTerms = [];
      const majorMeshTerms = [];
      for (const mh of meshArr) {
        const desc = mh?.DescriptorName;
        const descText = cleanTextContent(desc).toLowerCase();
        if (!descText) continue;
        meshTerms.push(descText);
        const quals = Array.isArray(mh?.QualifierName) ? mh.QualifierName : (mh?.QualifierName ? [mh.QualifierName] : []);
        const isMajor = desc?.$?.MajorTopicYN === 'Y' || quals.some(q => q?.$?.MajorTopicYN === 'Y');
        if (isMajor) majorMeshTerms.push(descText);
      }

      // 指定主要誌 / 不整脈専門誌の判定
      const lowerJournal = journalTitle.toLowerCase();
      const lowerAbbr = journalAbbr.toLowerCase();
      const isEpSpecialty = [
        'europace', 'heart rhythm', 'interventional cardiac electrophysiology',
        'jacc. clinical electrophysiology', 'jacc clin electrophysiol',
        'arrhythmia and electrophysiology', 'circ arrhythm electrophysiol',
        'cardiovascular electrophysiology', 'journal of arrhythmia', 'j arrhythm',
        'shin-denzu', 'electrocardiology', '心電図'
      ].some(jKey => lowerJournal.includes(jKey) || lowerAbbr.includes(jKey));

      const isTargetJournal = isEpSpecialty || [
        'jacc', 'circulation', 'nature medicine', 'nat med',
        'new england journal', 'n engl j med', 'nejm', 'jama',
        'european heart journal', 'eur heart j', 'shinzo'
      ].some(jKey => lowerJournal.includes(jKey) || lowerAbbr.includes(jKey));

      // EP関連性フィルタ（非EP誌はタイトルまたはMeSH主要主題一致のみ採用、除外語に該当する非関連論文は除外）
      const { relevanceScore, relevanceReason, isRelevant } = evaluateEpRelevance({
        title,
        abstract: abstractText,
        isEpSpecialty,
        meshTerms,
        majorMeshTerms
      });
      if (!isRelevant) {
        console.log(`[PubMed Fetcher] 🚫 EP関連性低のため除外 (score=${relevanceScore}, ${relevanceReason}): PMID ${pmid} - ${title.slice(0, 60)}...`);
        continue;
      }

      // 研究デザイン判定 & 症例数 (N) 抽出
      const { designRank, studyTypeLabel, designBasis, sampleSize, sampleUnit, sampleSizeConfidence, sampleSizeBasis, isBasicStudy } = classifyStudyDesignAndSampleSize(title, abstractText, pubTypeNames, meshTerms);

      const volumeIssuePage = `${volume}${issue ? '(' + issue + ')' : ''}${pagination ? ':' + pagination : ''}`;
      const nonArticleReason = getNonArticleReason({
        title,
        authors: authorsStr,
        allAuthors: allAuthorsStr,
        abstract: abstractText,
        volumeIssuePage,
        designRank,
        hasCommentIn,
        hasCommentOn,
        publicationTypes: pubTypeNames
      });
      if (nonArticleReason) {
        console.log(`[PubMed Fetcher] 🚫 非論文レコードを除外しました (${nonArticleReason}): PMID ${pmid} - ${title.slice(0, 60)}...`);
        continue;
      }

      // 分野分類 & 根拠キーワード
      const { domainCategory, epRegion, domainBasis } = classifyDomainWithBasis({ title, abstract: abstractText }, isBasicStudy);
      const groupMeta = extractTrialAndGroupMetadata({ pmid, title, abstract: abstractText, studyTypeLabel });

      resultPapers.push({
        pmid,
        title,
        pubDate: formattedPubDate || pubYear || 'N/A',
        journal: journalTitle,
        journalAbbr,
        volumeIssuePage,
        authors: authorsStr,
        allAuthors: allAuthorsStr,
        citation,
        doi,
        url,
        abstract: abstractText || '抄録なし (Abstract not available)',
        publicationTypes: pubTypeNames,
        hasCommentIn,
        hasCommentOn,
        designRank,
        studyTypeLabel,
        designBasis,
        sampleSize,
        sampleUnit,
        sampleSizeConfidence,
        sampleSizeBasis,
        isBasicStudy,
        relevanceScore,
        relevanceReason,
        domainCategory,
        epRegion,
        domainBasis,
        trialIds: groupMeta.trialIds,
        trialName: groupMeta.trialName,
        metaTopicKey: groupMeta.metaTopicKey,
        groupKey: groupMeta.groupKey,
        isTargetJournal
      });
    } catch (err) {
      console.warn(`[PubMed Fetcher] 論文パースエラー:`, err.message);
    }
  }

  // 3. Crossref API から PubMed 未登録の先行公開 (Ahead of Print) 論文を補完
  try {
    const crossrefSupplements = await fetchCrossrefPreprints(resultPapers, {
      classifyFn: classifyStudyDesignAndSampleSize,
      relevanceFn: evaluateEpRelevance,
      domainFn: classifyDomainWithBasis
    });
    if (crossrefSupplements.length > 0) {
      resultPapers.push(...crossrefSupplements);
    }
  } catch (err) {
    console.warn('[PubMed Fetcher] Crossref補完スキップ:', err.message);
  }

  // 掲載順ソート:
  // 1. 研究デザイン (RCT:1 -> 前向き:2 -> 一般:3 -> 症例報告:99)
  // 2. 指定9主要誌優先
  // 3. 症例数(N)が多い順
  // 4. PMIDの新しい順
  resultPapers.sort((a, b) => {
    if (a.designRank !== b.designRank) {
      return a.designRank - b.designRank;
    }
    if (a.isTargetJournal !== b.isTargetJournal) {
      return b.isTargetJournal ? 1 : -1;
    }
    if (b.sampleSize !== a.sampleSize) {
      return b.sampleSize - a.sampleSize;
    }
    return String(b.pmid || '').localeCompare(String(a.pmid || ''));
  });

  console.log(`[PubMed Fetcher] 抽出・整形完了論文数: ${resultPapers.length}件`);
  return resultPapers.slice(0, effectiveMaxResults);
}

/**
 * 直近90日分の取得済みPMIDについて、PubMed上の最新 PublicationTypeList と CommentsCorrectionsList を再確認し、
 * 後から社説・訂正・CommentIn(抄録なし)等に確定したものを除外する。
 */
/**
 * PubMed/Crossref取得時に一時的なesearch脱落や365日窓スライドで欠落した既存の有効論文を
 * キャッシュから保持・補完する（非論文フィルタに該当するものは除外）
 */
/**
 * 取得タイトルに混入した著者引用（例: "Zhang et al."）等の汚染を除去する
 */
export function normalizeFetchedTitle(title) {
  let s = String(title || '').replace(/\s+/g, ' ').trim();
  if (!s) return s;
  // 先頭・末尾の "Author et al." 引用汚染や余分な区切りを除去
  s = s.replace(/^[A-Z][A-Za-z'-]+\s+et\s+al\.?\s*[:：\-–—]?\s*/i, '');
  s = s.replace(/\s*[:：\-–—(（]?\s*[A-Z][A-Za-z'-]+\s+et\s+al\.?\s*[)）]?\s*$/i, '');
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * 取得抄録の軽微な欠損（"gov registration:" 等）を正規化する
 */
export function normalizeFetchedAbstract(abstract) {
  const s = String(abstract || '').trim();
  if (!s) return s;
  return s.replace(/^gov\s+registration:/i, 'ClinicalTrials.gov registration:');
}

/**
 * PubMed/Crossref取得時に一時的なesearch脱落や365日窓スライドで欠落した既存の有効論文を
 * キャッシュから保持・補完するとともに、再取得された既存論文についても修正済みフィールド
 * （title、abstract、allAuthors、分類・症例数、日本語訳）を生の再取得値で退行させない。
 */
export function mergePreservedCachedPapers(fetchedPapers = [], cachedPapers = []) {
  const cachedByPmid = new Map();
  const cachedByDoi = new Map();
  for (const c of cachedPapers || []) {
    if (!c || !c.pmid) continue;
    cachedByPmid.set(String(c.pmid), c);
    const normDoi = normalizeDoi(c.doi).toLowerCase();
    if (normDoi) cachedByDoi.set(normDoi, c);
  }

  const fetchedPmids = new Set();
  const fetchedDois = new Set();
  const excludedEditorialPmids = [];

  const normalizedFetched = [];
  for (const raw of fetchedPapers || []) {
    if (!raw) continue;
    const pmidStr = String(raw.pmid || '');
    const normDoi = normalizeDoi(raw.doi).toLowerCase();

    const cached = cachedByPmid.get(pmidStr) || (normDoi ? cachedByDoi.get(normDoi) : null);
    const cleanTitle = normalizeFetchedTitle(raw.title);
    const cleanAbstract = normalizeFetchedAbstract(raw.abstract);
    const mergedAllAuthors = (raw.allAuthors && String(raw.allAuthors).trim())
      || (cached?.allAuthors && String(cached.allAuthors).trim())
      || (raw.authors && String(raw.authors).trim())
      || (cached?.authors && String(cached.authors).trim())
      || '';

    if (!cached) {
      // 今後の新規収集分のみ論説・コメントを除外（既存収録済みキャッシュは保持する）
      if (isEditorialForFutureExclusion({ ...raw, title: cleanTitle, abstract: cleanAbstract })) {
        excludedEditorialPmids.push(pmidStr);
        continue;
      }
      fetchedPmids.add(pmidStr);
      if (normDoi) fetchedDois.add(normDoi);
      normalizedFetched.push({
        ...raw,
        title: cleanTitle,
        abstract: cleanAbstract,
        allAuthors: mergedAllAuthors
      });
      continue;
    }

    fetchedPmids.add(pmidStr);
    if (normDoi) fetchedDois.add(normDoi);

    // 既存キャッシュの修正済みタイトルを優先（生の再取得値に "et al." 等の汚染が戻らないよう保護）
    const cachedTitle = normalizeFetchedTitle(cached.title);
    const finalTitle = cachedTitle || cleanTitle;

    // citationも確定タイトルと整合させる（キャッシュ済み浄化citationを優先保持、なければraw.citation内の汚染タイトルを置換）
    const rawCitation = String(raw.citation || '');
    const cachedCitation = String(cached.citation || '');
    const rawTitleStr = String(raw.title || '').trim();
    const cleanedRawCitation = (rawCitation && rawTitleStr && rawTitleStr !== finalTitle && rawCitation.includes(rawTitleStr))
      ? rawCitation.replace(rawTitleStr, finalTitle)
      : rawCitation;
    const finalCitation = (cachedCitation && !/[A-Z][A-Za-z'-]+\s+et\s+al\.?\s*[:：\-–—]/i.test(cachedCitation))
      ? cachedCitation
      : cleanedRawCitation;

    // 既存キャッシュが「抄録準備中」で今回本物の抄録が来た場合のみ新抄録を採用。それ以外は既存修正済み抄録を保護
    const cachedIsPlaceholder = !cached.abstract || /抄録準備中/.test(cached.abstract);
    const freshHasRealAbs = Boolean(cleanAbstract && !/抄録準備中/.test(cleanAbstract) && cleanAbstract.length >= 80);
    const finalAbstract = (cachedIsPlaceholder && freshHasRealAbs)
      ? cleanAbstract
      : (normalizeFetchedAbstract(cached.abstract) || cleanAbstract);
    const abstractChangedToReal = cachedIsPlaceholder && freshHasRealAbs;

    normalizedFetched.push({
      ...raw,
      title: finalTitle,
      citation: finalCitation,
      abstract: finalAbstract,
      allAuthors: mergedAllAuthors,
      // 抄録が新規到着していない既存論文は検証済みの研究デザイン・症例数を保持
      ...(abstractChangedToReal ? {} : {
        designRank: cached.designRank ?? raw.designRank,
        studyTypeLabel: cached.studyTypeLabel || raw.studyTypeLabel,
        designBasis: cached.designBasis || raw.designBasis,
        sampleSize: cached.sampleSize ?? raw.sampleSize,
        sampleUnit: cached.sampleUnit || raw.sampleUnit,
        sampleSizeConfidence: cached.sampleSizeConfidence || raw.sampleSizeConfidence,
        sampleSizeBasis: cached.sampleSizeBasis || raw.sampleSizeBasis,
        isBasicStudy: cached.isBasicStudy ?? raw.isBasicStudy
      }),
      // 日本語訳・ステータスも引き継ぐ（summarizer側でキャッシュ照合に利用）
      titleJa: cached.titleJa || raw.titleJa,
      summaryJa: cached.summaryJa || raw.summaryJa,
      abstractJa: cached.abstractJa || raw.abstractJa,
      summaryStatus: cached.summaryStatus || raw.summaryStatus,
      summaryQuality: cached.summaryQuality || raw.summaryQuality
    });
  }

  const preserved = [];
  for (const cached of cachedPapers || []) {
    if (!cached || !cached.pmid) continue;
    const pmidStr = String(cached.pmid);
    const normDoi = normalizeDoi(cached.doi).toLowerCase();
    if (fetchedPmids.has(pmidStr) || (normDoi && fetchedDois.has(normDoi))) continue;
    if (isNonArticleRecord(cached)) continue;
    preserved.push({
      ...cached,
      title: normalizeFetchedTitle(cached.title),
      abstract: normalizeFetchedAbstract(cached.abstract),
      allAuthors: (cached.allAuthors && String(cached.allAuthors).trim()) || cached.authors || '',
      isNew: false
    });
  }
  return {
    merged: [...normalizedFetched, ...preserved],
    preservedCount: preserved.length,
    preservedPmids: preserved.map(p => String(p.pmid)),
    excludedEditorialCount: excludedEditorialPmids.length,
    excludedEditorialPmids
  };
}

export async function recheckRecentPapersMetadata(papers = [], daysWindow = 90) {
  const cutoffMs = Date.now() - daysWindow * 86400 * 1000;
  const recentPmids = [];
  for (const p of papers) {
    const pmidStr = String(p?.pmid || '');
    if (!/^\d+$/.test(pmidStr)) continue;
    const t = Date.parse(String(p.pubDate || '').replace(/-/g, ' '));
    if (isNaN(t) || t >= cutoffMs) {
      recentPmids.push(pmidStr);
    }
  }
  if (recentPmids.length === 0) {
    console.log('[PubMed Recheck] 直近90日再確認で除外: 0件');
    return papers;
  }

  const fetchUrl = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi';
  const BATCH_SIZE = 200;
  const metaByPmid = new Map();

  for (let i = 0; i < recentPmids.length; i += BATCH_SIZE) {
    const chunk = recentPmids.slice(i, i + BATCH_SIZE);
    try {
      const formData = new URLSearchParams({ db: 'pubmed', id: chunk.join(','), retmode: 'xml' });
      const res = await axios.post(fetchUrl, formData.toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 25000
      });
      const parsedXml = await parseStringPromise(res.data, { explicitArray: false, mergeAttrs: true });
      const rawList = parsedXml.PubmedArticleSet?.PubmedArticle;
      const arr = Array.isArray(rawList) ? rawList : (rawList ? [rawList] : []);
      for (const item of arr) {
        const medline = item?.MedlineCitation;
        if (!medline) continue;
        const pid = String(medline.PMID?._ || medline.PMID || '');
        const ptsRaw = medline.Article?.PublicationTypeList?.PublicationType;
        const ptsArr = Array.isArray(ptsRaw) ? ptsRaw : (ptsRaw ? [ptsRaw] : []);
        const publicationTypes = ptsArr.map(pt => extractTextContent(pt).toLowerCase());
        const ccRaw = medline.CommentsCorrectionsList?.CommentsCorrections;
        const ccArr = Array.isArray(ccRaw) ? ccRaw : (ccRaw ? [ccRaw] : []);
        const hasCommentIn = ccArr.some(cc => String(cc?.RefType || '').toLowerCase() === 'commentin');
        const hasCommentOn = ccArr.some(cc => String(cc?.RefType || '').toLowerCase() === 'commenton');
        metaByPmid.set(pid, { publicationTypes, hasCommentIn, hasCommentOn });
      }
    } catch (err) {
      console.warn('[PubMed Recheck] バッチ再確認スキップ:', err.message);
    }
    await new Promise(r => setTimeout(r, 350));
  }

  let removedCount = 0;
  const kept = [];
  for (const p of papers) {
    const pid = String(p?.pmid || '');
    const latest = metaByPmid.get(pid);
    if (latest) {
      p.publicationTypes = latest.publicationTypes;
      p.hasCommentIn = latest.hasCommentIn;
      p.hasCommentOn = latest.hasCommentOn;
    }
    const reason = getNonArticleReason(p);
    if (reason) {
      removedCount++;
      console.log(`[PubMed Recheck] 🚫 再確認で除外 (${reason}): PMID ${pid} - ${String(p.title || '').slice(0, 60)}`);
      continue;
    }
    kept.push(p);
  }

  console.log(`[PubMed Recheck] 直近${daysWindow}日再確認で除外: ${removedCount}件`);
  if (removedCount > 50) {
    throw new Error(`[PubMed Recheck] 異常な大量除外を検知しました (${removedCount}件)。誤除外防止のため処理を中断します。`);
  }
  return kept;
}
