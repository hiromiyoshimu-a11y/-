import { GoogleGenerativeAI } from '@google/generative-ai';
import axios from 'axios';
import dotenv from 'dotenv';
import { fetchFreeArticleFullText, summarizeFromFullText } from './freeArticleFetcher.js';
import { jhrsPromptInstructions, normalizeJhrsTerms } from './jhrsTermsHelper.js';
import { hasPaperAbstract } from './nonArticleFilter.js';
import { MEDICAL_TERM_FIXES, normalizeMedicalTerms } from './paperDisplayUtils.js';
import {
  PRIMARY_GEMINI_MODELS,
  LITE_GEMINI_MODELS,
  ALL_GEMINI_MODELS,
  DEPRECATED_UNAVAILABLE_MODEL_IDS,
  GeminiBudgetManager,
  estimatePromptTokens,
  computeEffectiveBatchCap
} from './geminiModelPool.js';
dotenv.config();

let genAI = null;
if (process.env.GEMINI_API_KEY) {
  genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
}

/**
 * テキストを文字数固定ではなく文境界（句点・改行・見出し境界）で分割する。
 * 1文が上限を超える場合も単語・語の途中では絶対に切らず、セミコロン・カンマ・空白境界で分割する。
 */
export function splitTextAtSentenceBoundaries(text, maxChunkLen = 1200) {
  const clean = String(text || '')
    .replace(/\[\s*\([^)]*\)\s*\]/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (!clean) return [];
  if (clean.length <= maxChunkLen) return [clean];

  const blocks = clean.split(/\n+/).map(b => b.trim()).filter(Boolean);
  const sentences = [];
  for (const blk of blocks) {
    const parts = blk.split(/(?<!\bvs\.)(?<!\be\.g\.)(?<!\bi\.e\.)(?<!\bet al\.)(?<!\bFig\.)(?<!\bNo\.)(?<=[.!?])\s+(?=[A-Z0-9(\["'])/i).map(s => s.trim()).filter(Boolean);
    sentences.push(...parts);
  }

  const chunks = [];
  let current = '';
  for (const sent of sentences) {
    if (sent.length > maxChunkLen) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      // 非常に長い1文も語割れさせず、セミコロン・カンマ・空白境界のみで分割
      let rem = sent;
      while (rem.length > maxChunkLen) {
        let cut = rem.lastIndexOf('; ', maxChunkLen);
        if (cut < maxChunkLen * 0.4) cut = rem.lastIndexOf(', ', maxChunkLen);
        if (cut < maxChunkLen * 0.4) cut = rem.lastIndexOf(' ', maxChunkLen);
        if (cut <= 0) break;
        chunks.push(rem.slice(0, cut + 1).trim());
        rem = rem.slice(cut + 1).trim();
      }
      if (rem) chunks.push(rem);
      continue;
    }

    if ((current ? current.length + 1 : 0) + sent.length > maxChunkLen) {
      if (current) chunks.push(current);
      current = sent;
    } else {
      current = current ? `${current} ${sent}` : sent;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * 英語テキストを自然な日本語へ翻訳 (文境界分割により語割れ・途中切断を防止)
 */
export async function translateToNaturalJapanese(text) {
  if (!text || text.trim().length === 0) return '';

  const chunks = splitTextAtSentenceBoundaries(text, 1200);
  if (chunks.length === 1) {
    return await _translateSingleChunk(chunks[0]);
  }

  const translatedParts = [];
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const partJa = await _translateSingleChunk(chunk);
    translatedParts.push(partJa);
  }
  return translatedParts.join(' ');
}

async function _translateSingleChunk(cleanText) {
  try {
    const url = 'https://translate.googleapis.com/translate_a/single';
    const res = await axios.get(url, {
      params: { client: 'gtx', sl: 'en', tl: 'ja', dt: 't', q: cleanText },
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      timeout: 8000
    });
    if (res.data && res.data[0]) {
      const trans = res.data[0].map(part => part[0]).filter(Boolean).join('');
      if (trans && /[\u3040-\u30ff\u4e00-\u9faf]/.test(trans)) {
        return normalizeJhrsTerms(trans);
      }
    }
  } catch {}

  try {
    const url = 'https://clients5.google.com/translate_a/t';
    const res = await axios.get(url, {
      params: { client: 'dict-chrome-ex', sl: 'en', tl: 'ja', q: cleanText },
      timeout: 8000
    });
    if (res.data && Array.isArray(res.data)) {
      const trans = res.data.join('');
      if (trans && /[\u3040-\u30ff\u4e00-\u9faf]/.test(trans)) {
        return normalizeJhrsTerms(trans);
      }
    }
  } catch {}

  return cleanText;
}

/**
 * 文中・文末のすべての「です」「ます」を完全排除し、常体（である・であった・を認めた）・体言止めに統一する徹底フィルター
 */
export function removeDesuMasuStrict(text) {
  if (!text) return '';
  let s = String(text).trim();

  // 1. 資金提供文言・治験番号表記の完全削除
  s = s.replace(/\([^\)]*(?:資金提供|助成金|ClinicalTrials|NCT\d+|治験番号)[^\)]*\)/gi, '')
       .replace(/^(?:資金提供|助成金|ClinicalTrials|NCT\d+)[:\s].*/gi, '')
       .trim();

  // 2. 重複ラベルの削除
  s = s.replace(/^(背景|目的|方法|結果|結論|背景・目的|対象|手技|主要成果|臨床要点)[:：\s]*/gi, '');

  // 3. 否定・例外パターンの優先直置換
  s = s.replace(/ではありませんでしたであった/g, 'ではなかった')
       .replace(/ではありませんでした/g, 'ではなかった')
       .replace(/ではありません/g, 'ではない')
       .replace(/ではないであった/g, 'ではなかった')
       .replace(/ではありない/g, 'ではない')
       .replace(/説明されていません/g, '明確にされていない')
       .replace(/処方されませんでした/g, '処方されなかった')
       .replace(/されませんでしたであった/g, 'されなかった')
       .replace(/されませんでした/g, 'されなかった')
       .replace(/できませんでしたであった/g, 'できなかった')
       .replace(/できませんでした/g, 'できなかった')
       .replace(/ありませんでしたであった/g, 'なかった')
       .replace(/ありませんでした/g, 'なかった')
       .replace(/ありないであった/g, 'なかった')
       .replace(/ありません/g, 'ない')
       .replace(/ありない/g, 'ない')
       .replace(/ないであった/g, 'なかった')
       .replace(/ませんでしたであった/g, 'なかった')
       .replace(/ませんでした/g, 'なかった')
       .replace(/ません/g, 'ない');

  // 4. 過去形・受け身の丁寧語（行われました・定義されました等）の完全常体化
  s = s.replace(/行われました/g, 'を行った')
       .replace(/行われ/g, 'を行い')
       .replace(/実施されました/g, 'を実施した')
       .replace(/選択されました/g, 'を選択した')
       .replace(/定義されました/g, 'と定義した')
       .replace(/層別化されました/g, 'に層別化した')
       .replace(/割り当てられました/g, 'に割り付けた')
       .replace(/監視されました/g, 'で監視した')
       .replace(/評価されました/g, 'を評価した')
       .replace(/報告されました/g, 'と報告された')
       .replace(/確認されました/g, 'を確認した')
       .replace(/記録されました/g, 'を記録した');

  // 5. 一般的な丁寧語（です・ます等）の正確な常体・体言止め変換
  s = s.replace(/比較すること/g, 'の比較')
       .replace(/比較するこ/g, 'の比較')
       .replace(/観察されました/g, 'を認めた')
       .replace(/認められました/g, 'を認めた')
       .replace(/示されました/g, 'を示した')
       .replace(/収集しました/g, 'を解析した')
       .replace(/裏付けています/g, 'を裏付けるものである')
       .replace(/サポートする可能性があり/g, 'への寄与を示唆')
       .replace(/することができます/g, 'が可能である')
       .replace(/できます/g, 'できる')
       .replace(/となります/g, 'となる')
       .replace(/になリます|になります/g, 'になる')
       .replace(/を行います/g, 'を行う')
       .replace(/行いました/g, 'を実施した')
       .replace(/されました/g, 'された')
       .replace(/されます/g, 'される')
       .replace(/示されます/g, '示される')
       .replace(/見られます/g, '見られる')
       .replace(/得られます/g, '得られる')
       .replace(/でした/g, 'であった')
       .replace(/です([。.\s]|$)/g, 'である$1')
       .replace(/ております([。.\s]|$)/g, 'ている$1')
       .replace(/します([。.\s]|$)/g, 'する$1')
       .replace(/あります([。.\s]|$)/g, 'ある$1')
       .replace(/なります([。.\s]|$)/g, 'なる$1')
       .replace(/([きぎしじちぢにひびみり])ます([。.\s]|$)/g, (_, ch, end) => {
         const uMap = { 'き': 'く', 'ぎ': 'ぐ', 'し': 'す', 'じ': 'ず', 'ち': 'つ', 'ぢ': 'づ', 'に': 'ぬ', 'ひ': 'ふ', 'び': 'ぶ', 'み': 'む', 'り': 'る' };
         return (uMap[ch] || ch) + end;
       })
       .replace(/ます([。.\s]|$)/g, 'る$1')
       .replace(/[。.\s]+$/g, '')
       .trim();

  // 6. 文頭の不自然な助詞（「を」「が」「で」スタート）や助詞＋動詞スタートの文法異常を100%修正
  s = s.replace(/^(?:を|が(?!ん)|で(?!き)|に|へ|より)(?:認めた|確認した|評価した|示した|解析した)?\s*/g, '');
  s = s.replace(/^観察された/g, '');
  s = s.replace(/^認められた/g, '');

  // 7. 助詞の重複・文節の最終クリーニング
  s = s.replace(/でを認めた/g, 'で認めた')
       .replace(/をを/g, 'を')
       .replace(/がを/g, 'が')
       .replace(/にを/g, 'に')
       .replace(/でを/g, 'で')
       .replace(/であったであった/g, 'であった')
  // 8. 日本不整脈心電学会 (JHRS) 公式用語標準化
  return normalizeJhrsTerms(s);
}

const GEMINI_MODELS = ALL_GEMINI_MODELS.map(m => m.id);
let sharedBudgetManager = new GeminiBudgetManager({ persist: true });
let lastSummarizeMeta = { modelId: '', tier: '' };

export function getLastSummarizeMeta() {
  return { ...lastSummarizeMeta };
}

export function getSharedBudgetManager() {
  return sharedBudgetManager;
}

/**
 * 起動時に Gemini API の /v1beta/models を参照し、候補モデルIDの有効性を確認する。
 * 404等の無効IDは即座にプールから除外してログ出力する。
 */
export async function verifyGeminiModelPoolIds(budgetManager = sharedBudgetManager) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { checked: false, validIds: [], invalidIds: [] };
  try {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
    if (!res.ok) {
      console.warn(`[ModelPool] モデル一覧取得スキップ (HTTP ${res.status}) — 実行時404検出へフォールバック`);
      return { checked: false, validIds: [], invalidIds: [] };
    }
    const json = await res.json();
    const available = new Set(
      (json.models || [])
        .filter(m => !Array.isArray(m.supportedGenerationMethods) || m.supportedGenerationMethods.includes('generateContent'))
        .map(m => String(m.name || '').replace(/^models\//, ''))
        .filter(id => !DEPRECATED_UNAVAILABLE_MODEL_IDS.has(id))
    );
    const validIds = [];
    const invalidIds = [];
    for (const spec of budgetManager.models || ALL_GEMINI_MODELS) {
      if (available.has(spec.id) && !DEPRECATED_UNAVAILABLE_MODEL_IDS.has(spec.id)) {
        validIds.push(spec.id);
      } else {
        invalidIds.push(spec.id);
        budgetManager.markInvalidModel(
          spec.id,
          DEPRECATED_UNAVAILABLE_MODEL_IDS.has(spec.id) ? 'deprecated-404-pre-excluded' : 'model-not-in-api-list'
        );
        console.warn(`[ModelPool] ❌ 無効モデルIDを事前除外: ${spec.id}`);
      }
    }
    const configuredIds = new Set((budgetManager.models || ALL_GEMINI_MODELS).map(m => m.id));
    const candidatePrimaryFlashIds = [...available].filter(id =>
      !configuredIds.has(id) &&
      !DEPRECATED_UNAVAILABLE_MODEL_IDS.has(id) &&
      /^gemini-[\d.]+-flash(?:-\d+)?$/i.test(id) &&
      !/lite|exp|preview|tts|image|audio|live|thinking/i.test(id)
    ).sort();
    console.log(`[ModelPool] 有効モデル確認完了: valid=[${validIds.join(', ')}], invalid=[${invalidIds.join(', ')}]`);
    if (candidatePrimaryFlashIds.length > 0) {
      console.log(`[ModelPool] 代替primary候補(未追加・報告用): [${candidatePrimaryFlashIds.join(', ')}]`);
    }
    return { checked: true, validIds, invalidIds, candidatePrimaryFlashIds };
  } catch (err) {
    console.warn(`[ModelPool] モデル一覧確認失敗 (${err.message}) — 実行時404検出へフォールバック`);
    return { checked: false, validIds: [], invalidIds: [] };
  }
}

/**
 * モデルプール＋日次予算＋RPM/TPMペーシング経由でテキスト生成を実行する共通ヘルパー
 */
export async function generateWithModelPool({
  prompt,
  allowPrimary = true,
  allowLite = true,
  budgetManager = sharedBudgetManager,
  generateFn = null
}) {
  const estTokens = estimatePromptTokens(prompt);
  const triedIds = [];

  while (true) {
    const spec = budgetManager.pickNextAvailableModel({ allowPrimary, allowLite, excludeIds: triedIds });
    if (!spec) {
      return { ok: false, text: '', modelId: '', tier: '', hadApiError: true };
    }
    triedIds.push(spec.id);

    const delayMs = budgetManager.computePacingDelayMs(spec.id, estTokens);
    if (delayMs > 0) {
      await new Promise(r => setTimeout(r, delayMs));
    }

    let transientRetried = false;
    while (true) {
      budgetManager.recordAttempt(spec.id, estTokens);
      try {
        let text = '';
        if (typeof generateFn === 'function') {
          text = String(await generateFn(spec.id, prompt) || '').trim();
        } else if (genAI) {
          const model = genAI.getGenerativeModel({ model: spec.id });
          const result = await model.generateContent(prompt);
          text = result.response.text().trim();
        } else {
          return { ok: false, text: '', modelId: '', tier: '', hadApiError: true };
        }
        if (text) {
          budgetManager.recordSuccess(spec.id, estTokens);
          return { ok: true, text, modelId: spec.id, tier: spec.tier, hadApiError: spec.tier === 'lite' && allowPrimary };
        }
        break;
      } catch (err) {
        const msg = String(err?.message || '');
        if (/404|not\s+found|is\s+not\s+found/i.test(msg)) {
          console.warn(`[ModelPool] ❌ モデルID無効(404): ${spec.id} — プールから除外 (${msg})`);
          budgetManager.markInvalidModel(spec.id, '404-not-found');
          break;
        }
        if (/429|quota|rate\s*limit|resource\s*exhausted/i.test(msg)) {
          console.warn(`[ModelPool] ⚠️ 429/クォータ枯渇: ${spec.id} — 本日枯渇マーク＆即時次モデルへ切替`);
          budgetManager.markExhausted(spec.id, '429-quota-exhausted');
          break;
        }
        if (/503|unavailable|overloaded|timeout/i.test(msg)) {
          console.warn(`[ModelPool] ⚡ 503/高負荷 (${spec.id}): 同一モデル再試行せず即時次モデルへ切替 (枠保護)`);
          break;
        }
        console.warn(`[ModelPool] ⚠️ モデル失敗 (${spec.id}): ${msg}`);
        break;
      }
    }
  }
}

/**
 * 論文タイトルの日本語訳を生成 (です・ます完全排除)
 */
export async function translateTitle(title) {
  if (!title) return '';

  if (genAI) {
    for (const modelName of GEMINI_MODELS) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const prompt = `あなたは医学論文の専門翻訳者です。
${jhrsPromptInstructions}
以下の英語タイトルを、「です・ます」を**1文字も使わず**、必ず**【体言止め（〜の比較、〜の評価、〜の検討など）】**で簡潔かつ自然な日本語タイトルに翻訳してください。日本語タイトルのみを出力してください。\n\n${title}`;
        const result = await model.generateContent(prompt);
        const text = result.response.text().trim();
        if (text && /[\u3040-\u30ff\u4e00-\u9faf]/.test(text)) {
          return cleanSummaryArtifacts(removeDesuMasuStrict(text));
        }
      } catch {}
    }
  }

  const translated = await translateToNaturalJapanese(title);
  if (translated && translated !== title) {
    return removeDesuMasuStrict(translated);
  }

  let jaTitle = title
    .replace(/catheter ablation/gi, 'カテーテルアブレーション')
    .replace(/pulsed field ablation/gi, 'パルスフィールドアブレーション')
    .replace(/atrial fibrillation/gi, '心房細動')
    .replace(/ventricular tachycardia/gi, '心室頻拍')
    .replace(/premature ventricular complex/gi, '心室期外収縮')
    .replace(/efficacy and safety/gi, '有効性と安全性')
    .replace(/randomized controlled trial/gi, '無作為化比較試験')
    .replace(/meta-analysis/gi, 'メタアナリシス')
    .replace(/outcomes/gi, '臨床アウトカム')
    .replace(/versus/gi, '対');

  return removeDesuMasuStrict(jaTitle);
}

/**
 * 論文タイトルから医学的に具体的な要約を動的にAI生成 (抽象的な定型文「本手法の臨床的有用性を示唆」等を完全追放)
 */
export async function summarizeFromTitleOnly(title, studyTypeLabel = '', sampleSize = 0) {
  const nText = sampleSize > 0 ? `N = ${sampleSize.toLocaleString()}例` : '症例数: 不明';
  const titleJa = await translateTitle(title);

  if (genAI) {
    for (const modelName of GEMINI_MODELS) {
      try {
        const model = genAI.getGenerativeModel({ model: modelName });
        const prompt = `あなたは循環器内科・不整脈の専門医です。
以下の論文タイトル（英語および和訳）のみから、論文の具体的な研究目的・比較介入・主要知見・結論を推論・補完し、「です・ます」を1文字も使わずに【体言止め】または常体（〜である/〜であった/〜を目的とした/〜を提示した）で、具体的で説得力のある4行の日本語臨床要約を作成してください。

【絶対遵守ルール】
- 「です・ます」は完全禁止！常体・体言止めのみ。
- 「対象病態に対する本手法の臨床的有用性を示唆」「〜に関する臨床的考察」などの抽象的で中身のない定型文は使用絶対禁止！
- タイトルに含まれる具体名詞（薬剤名、デバイス名、手技名、研究デザイン、書簡の回答など）を【背景】【方法】【結果】【結論】すべての項目に具体的に組み込むこと！
- 例えば「Response by Zhao et al... (書簡への回答)」であれば、【結論】には「討論に対する著者らの見解および臨床的解釈を回答・説明」と具体的に記述すること。
- 例えば「Efficacy and safety of pulsed-field ablation vs thermal ablation...」であれば、【結論】には「ペンタスプラインPFAは熱アブレーションと比較して高い安全性と有効性を達成」と具体的に記述すること。
- 原文がBackground and aimsで統合されている場合は【背景と目的】、Methods and resultsで統合されている場合は【方法と結果】を使用すること。それ以外は【背景】【方法】【結果】【結論】の4項目のみで出力すること。

【出力フォーマット】:
【背景】(タイトルに基づいた具体的研究テーマ・背景)
【方法】(タイトルに含まれる介入手技・比較対象・評価デザイン)
【結果】(タイトルが示すアプローチの成果・比較ポイント)
【結論】(タイトルから明確に導き出される具体的な技術的・臨床的結論)

【英語タイトル】: ${title}
【和訳タイトル】: ${titleJa}`;

        const result = await model.generateContent(prompt);
        let text = result.response.text().trim();
        if (text && /[\u3040-\u30ff\u4e00-\u9faf]/.test(text) && !text.includes('本手法の臨床的有用性を示唆')) {
          return text.split('\n').map(line => {
            const colonIdx = line.indexOf('】');
            if (colonIdx !== -1) {
              const prefix = line.slice(0, colonIdx + 1);
              const content = line.slice(colonIdx + 1);
              return prefix + removeDesuMasuStrict(content);
            }
            return removeDesuMasuStrict(line);
          }).join('\n');
        }
      } catch (err) {
        console.warn(`[Summarizer] Model ${modelName} title summary retry:`, err.message);
      }
    }
  }

  // 定型文フォールバックは廃止：AI要約が生成できない場合は空文字を返す
  return '';
}

/**
 * 論文抄録から「です・ます」を完全排除し、体言止め・常体（である/であった）で要点をまとめた4行要約を生成
 */
// 直近の summarizeAbstract 呼び出しで Gemini 429/503 が発生したかを記録（429劣化フォールバック時に retry 予算を消費しないため）
let lastSummarizeHadApiError = false;
export function didLastSummarizeHaveApiError() {
  return lastSummarizeHadApiError;
}

export async function summarizeAbstract(title, abstract, studyTypeLabel = '', sampleSize = 0, lastFailReason = '', options = {}) {
  lastSummarizeHadApiError = false;
  lastSummarizeMeta = { modelId: '', tier: '' };
  const nText = sampleSize > 0 ? `N = ${sampleSize.toLocaleString()}例` : '症例数: 不明';

  if (!abstract || abstract.includes('抄録なし') || abstract.includes('抄録準備中') || abstract.includes('Abstract not available')) {
    return '';
  }

  const retryHint = lastFailReason
    ? `\n- 【前回却下理由の修正指示】前回生成は「${lastFailReason}」で品質チェック不合格となった。今回はこの欠陥を必ず解消し、原文抄録に明記された数値のみを正確に記載すること。`
    : '';

  // 1. Gemini APIモデルプール（primaryプール→liteプール）による「です・ます」完全禁止プロンプト
  if (genAI || typeof options.generateFn === 'function') {
    const prompt = `あなたは循環器内科・不整脈の専門医です。
以下の英語抄録（Abstract）を熟読し、超多忙な臨床医がパッと見で10秒で内容を理解できるよう、**全体の長さを合計10行以内（およそ250〜350文字程度）にまとめたコンパクトで簡潔な日本語臨床要約（4項目）**を作成してください。

【文字数・長さの厳格ルール】
- 全体で【合計10行以内（約300文字程度）】に必ず凝縮すること！ダラダラとした長文の直訳や、詳細な背景・試験プロトコルの長文列挙は絶対禁止。
- 各項目（【背景】【方法】【結果】【結論】※抄録がBackground and aimsで統合されている場合のみ【背景と目的】可）はそれぞれ【1〜2文（各60〜90文字以内）】の短文ポイントでまとめること。【結果】セクションは絶対に省略せず、【方法と結論】のような統合見出しも使わないこと。
- 「〜です」「〜ます」「〜でした」「〜されます」などの丁寧語表現は1文字も絶対に使用禁止！また、体言止め（名詞・サ変名詞終わり：「〜を実施」「〜の解析」「〜の解明」「〜シリーズ」「〜に登録」等）も禁止し、すべての文を必ず常体の述語（〜である。/〜であった。/〜した。/〜を示した。/〜を認めた。）で完結させること。
- 「および関連性：」「臨床試験登録：」などの見出し断片や、「にに割り付けた」などの助詞重複、空の「」や【】を絶対に出力しないこと。
- 【必須訳語】isolation＝隔離（pulmonary vein isolation＝肺静脈隔離、posterior wall isolation＝後壁隔離、SVC isolation＝SVC隔離、superior vena cava isolation＝上大静脈隔離、決して「摘出」「絶縁」「分離」「後壁分離」にしない）、ablation＝アブレーション（linear ablation＝線状アブレーション、linear lesion＝線状病変、決して「線形アブレーション」「直線アブレーション」「線状焼灼」「アプレーション」「アプリテーション」「アレーション」「アディション」「切除」にしない。※post-ablation＝アブレーション後、non-ablative＝非アブレーション）、cavotricuspid isthmus (CTI)＝三尖弁峡部（大静脈三尖弁峡部）（決して「三尖頭峡部」「大動脈弁峡部」「大動脈弁狭窄部」「大動脈弁狭部」「大静脈尖頭峡」「大静脈洞峡部」「三尖弁輪峡部」「三尖頭峡」「尖頭峡」「三尖弁下峡部」「大静脈三尖峡部」「大静脈三尖峡」にしない）、moderator band＝調節帯（決して「調律帯」「中程度バンド」にしない）、atrial tachyarrhythmia＝心房性頻拍性不整脈（決して「心房性頻脈性不整脈」「心房頻拍性不整脈」「心房性タキ不整脈」「心房性タキアリズム」にしない）、coronial＝検視（National Coronial Information System＝国家検視情報システム、決して「国家冠状情報システム」にしない）、rebounded＝再上昇した（決して「回復した」にしない）、successful＝成功した／達成された（決して「正常な完了」「正常に完了」にしない）、fascicular＝束枝性（決して「筋膜心室頻拍」「筋膜アブレーション」にしない）、fasciculoventricular＝束室副伝導路（決して「筋膜心室経路」「心室筋束」にしない）、inferior leads＝下壁誘導（決して「下位リード」にしない）、longitudinal risk stratification＝縦断的リスク層別化（決して「縦方向のリスク層別化」にしない）、re-entry＝リエントリー（決して「再侵入」にしない）、substrate remodeling＝基質リモデリング（決して「基板リモデリング」にしない）、【症例数単位】症例数は「例」に統一し、「○人の患者」「○例の患者」「○人（○%）」ではなく「○例」「○例（○%）」と表記すること（人年・患者年・人口・人あたり等の率・複合語は除く）。intra-atrial reentrant tachycardia＝心房内リエントリー性頻拍（決して「心房内リエントリー性頻脈」にしない）、pericardiocentesis＝心膜穿刺（決して「心嚢穿刺」にしない）、pentaspline＝ペンタスプライン（決して「ペントスプライン」「ペンタスライン」「ペントスライン」「ペンタスプリン」にしない、パルスフィールドと結合する場合は「ペンタスプライン型パルスフィールド」とする）、crista terminalis＝クリスタ・ターミナリス（決して「クリスタ・ターミナーリス」「クリスタ・ターミナルリス」「終端クリスタ」「終末クリスタ」「終末中央部」にしない）、para-Hisian＝ヒス束近傍（決して「股関節傍」「パラヒスア」「傍組織」にしない）、Superior Vena Cava＝上大静脈（決して「優れた大静脈」にしない）、vehicle＝ビヒクル（決して「車両」にしない）、heart rate variability＝心拍変動（決して「心拍数変動」にしない）、intracardiac echocardiography (ICE)＝心腔内超音波（決して「心臓内心エコー」「心腔内心エコー」「心内心エコー」にしない）、perimitral atrial flutter＝僧帽弁輪周囲性心房粗動（決して「僧帽弁周囲輪状心房粗動」にしない）、focal atrial tachycardia＝限局性心房頻拍（決して「心房頻脈」「局所性心房頻拍」にしない）、idiopathic ventricular fibrillation (IVF)＝特発性心室細動（IVF）（決して「体外受精」にしない）、dyssynchrony＝同期不全（決して「不協和」にしない）、borderline＝境界域（決して「境界線」にしない）、we aimed＝われわれは（決して「本発明者ら」にしない）、Posterior Inter-Antral＝後部洞間線状（決して「後洞洞間」「洞間直線」「後房洞間」「洞間ライン」にしない）、ketolysis＝ケトン分解（決して「ケトリ分解」にしない）、viable myocardium＝生存心筋（決して「可決的心筋」にしない）、hospitalization survival＝退院時生存（決して「入院生存期間」にしない）、complicating procedures＝手技に合併する（決して「処置を複雑にする」にしない）、pectus carinatum＝鳩胸（決して「肺胸部」「カリナタム」にしない）、VA（文脈が心室性不整脈の場合）＝心室性不整脈（決して「退役軍人」と誤訳しない）、Bachmann's bundle / Bachmann bundle＝バッハマン束（決して「バックマン束」「バックマンバンドル」にしない）、trafficking defect＝輸送欠陥（トラフィッキング欠陥）（決して「人身売買欠陥」にしない）、pericardial effusion＝心嚢液貯留（決して「心膜液」「心膜液貯留」にしない）、premature ventricular contraction (PVC)＝心室性期外収縮（決して「期外制限」にしない）、isthmus＝峡部（決して「地峡」にしない）、tetralogy of Fallot＝ファロー四徴症・repaired tetralogy of Fallot＝ファロー四徴症修復後（決して「ファロー四視切除術後」「ファロー四視症修復術後」にしない）、truncating variant＝短縮型バリアント（決して「切断型」にしない）、Bachmann bundle＝バッハマン束（決して「バックマン束」にしない）、femoral venotomy＝大腿静脈切開（決して「大腿静脈切除術」にしない）、sinus rhythm＝洞調律（決して「副鼻腔」「副鼻腔炎」にしない）、sinus node＝洞結節、sinus rate＝洞心拍数（決して「副鼻腔炎率」「副鼻腔拍数」「副鼻腔速度」にしない）、sinus arrest＝洞停止（決して「副鼻腔停止」にしない）、ganglionated plexus ablation＝神経節叢アブレーション（決して「神経節叢アディション」にしない）、catheter ablation vs drug therapy＝カテーテルアブレーションと薬物療法（決して「アプローチと薬物療法」にしない）、cancer＝がん（文頭で「が」が欠落した「ん合併」「ん既往例」にしない）、bicaval＝二大静脈法（bicaval法）（決して「二大動脈」「二頭筋」にしない）、leadless＝リードレス（決して「鉛レス」にしない）、all-cause death＝全死因死亡（決して「全死因死」にしない）、freedom from arrhythmia＝不整脈自由率（決して「不整脈の発生率」と逆転させない）、screen failure＝スクリーン不合格（決して「画面失敗」にしない）、mitral isthmus (MI)＝僧帽弁峡部（アブレーション文脈のMIを「心筋梗塞」と誤訳しない）、pre-excitation＝前興奮（決して「事前興奮」にしない）、ictal asystole＝発作時心静止（決して「発作時収縮」「発作性心停止」にしない）、biatrial maze＝両心房メイズ手術（決して「二房性迷路手術」にしない）、ROC curve＝受信者動作特性曲線（ROC曲線）（決して「受信機動作特性曲線」にしない）、quartile / Q1–Q3＝第1四分位〜第3四分位（決して「第1四半期」「第3四半期」にしない）、Pinteraction＝交互作用P、balloon catheter＝バルーンカテーテル（決して「バルコンカテーテル」にしない）、transmural＝貫壁性（決して「壁外側」にしない）、non-coronary cusp＝無冠尖（決して「非冠状動脈確」にしない）、electrical dyssynchrony (e-DYS)＝電気的不同調（決して「電気的不作為」「電気的同期不全」にしない）、ultra-high-frequency ECG (UHF-ECG)＝超高周波心電図（決して「超短波心電図」にしない）、occluder surveillance＝閉鎖デバイスのフォローアップ（決して「閉塞者の監視」にしない）、at 45-90 days after LAAC＝術後45〜90日（決して「生後45〜90日」にしない）、first-time ablation＝初回アブレーション（決して「初発例」にしない）、cardiac syncope＝心原性失神（決して「心因性失神」にしない）、cardiogenetic＝心臓遺伝学的（決して「心因性」「心臓発生」にしない）、cryptogenic stroke＝潜因性脳卒中（決して「原因性脳卒中」にしない）、positional chest pain＝体位性胸痛（決して「胸部位置痛」にしない）、post-procedural chest pain＝手技後の胸痛（決して「後の胸痛」にしない）、serial cardiac magnetic resonance / serial CMR＝経時的心臓MRI／経時的CMR（決して「連続心臓磁気共鳴」にしない）、direct oral anticoagulant (DOAC)＝直接経口抗凝固薬（決して「直接口内抗凝固薬」にしない）、dual antiplatelet therapy＝2剤併用抗血小板療法（決して「二元抗血小板療法」にしない）、primary AF（vs stressor-associated AF / AF-mediated cardiomyopathy）＝一次性心房細動（決して「原発性心房細動」「原発性」にしない）、femoral approach/group＝大腿静脈アプローチ／大腿静脈群（決して「大腿骨アプローチ／大腿骨群」にしない）、left bundle branch＝左脚（決して「左束」にしない）、extraction（リード）＝抜去（決して「抜歯」にしない）、cardioversion＝カルディオバージョン（電気的除細動）、direct current cardioversion＝直流除細動、recurrence＝再発（決して「再帰」にしない）、redo procedure＝再手技（決して「再手込み」にしない）、stunning＝スタニング、sinus cycle length＝洞周期、vegetation＝疣贅（決して「植生」にしない。※phytobezoarは植物性胃石のまま維持し「植物胃石」「疣贅」にしない）、lead＝リード、aspiration（疣贅）＝吸引、aspiration-related＝吸引関連（決して「誤嚥関連」にしない）。P<0.05等の不等号・記号およびmL/m²・cm²・cm³等の単位は原文どおり保持すること。
- 【数値厳守】【方法】または【結果】に英語抄録で明記された対象症例数（例: 連続385例・385例など）を必ず数値入りで含めること（「連続例を対象とし」のように数値を落とさない）。【結果】には必ず英語抄録に記載された実際の転帰数値（%、P値、HR/OR、症例数など）を含めること。英語抄録に存在しない数値（特にP値や%）を推測・捏造して記載することは絶対禁止！${retryHint}
- 【結論】は最も主要な臨床成果・統計的結論を1文でズバリ提示すること。資金提供情報や治験番号、研究の限界は除外。

【出力フォーマット (合計10行以内・簡潔要約)】:
【背景】研究目的と対象
【方法】アプローチ手技・比較・主要評価プロトコル
【結果】主要な成果数値（成功率・非再発率・PVI率・主要イベント率・HR値など短文で）
【結論】研究から得られた主要結論

【タイトル】: ${title}
【抄録】: ${abstract}`;

    const genRes = await generateWithModelPool({
      prompt,
      allowPrimary: options.allowPrimary !== false,
      allowLite: options.allowLite !== false,
      budgetManager: options.budgetManager || sharedBudgetManager,
      generateFn: options.generateFn || null
    });

    if (genRes.ok && /[\u3040-\u30ff\u4e00-\u9faf]/.test(genRes.text)) {
      lastSummarizeHadApiError = genRes.hadApiError;
      lastSummarizeMeta = { modelId: genRes.modelId, tier: genRes.tier };
      const text = genRes.text.split('\n').map(line => {
        const colonIdx = line.indexOf('】');
        if (colonIdx !== -1) {
          const prefix = line.slice(0, colonIdx + 1);
          const content = line.slice(colonIdx + 1);
          return prefix + removeDesuMasuStrict(content);
        }
        return removeDesuMasuStrict(line);
      }).join('\n');
      return cleanSummaryArtifacts(text);
    }
    lastSummarizeHadApiError = true;
  }

  // Gemini APIが利用不可・全プール枯渇時は低品質なGoogle翻訳フォールバックを返さず空文字を返す（次回再試行）
  return '';
}

/**
 * 英文抄録を解析し、「です・ます」を完全排除した常体・体言止め4行要約を生成
 */
async function buildStrictNoDesuMasuSummary(abstract, studyTypeLabel, sampleSize) {
  // 資金提供情報や治験登録番号のブラケット・括弧文を削除
  let cleanAbs = abstract
    .replace(/\(Funded by[\s\S]*?\)/gi, '')
    .replace(/Funded by[\s\S]*?(\.|$)/gi, '')
    .replace(/ClinicalTrials\.gov\s*(number|identifier)?\s*:?\s*NCT\d+/gi, '')
    .replace(/NCT\d+/gi, '')
    .replace(/\[\s*\([^)]*\)\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  let aimText = '';
  let methodText = '';
  let resultText = '';
  let conclusionText = '';

  // 構造化タグ (BACKGROUND, METHODS, RESULTS, CONCLUSIONS) の判定
  const bgMatch = cleanAbs.match(/(?:BACKGROUND|OBJECTIVES?|PURPOSE)[:\s]+([\s\S]*?)(?=(?:METHODS?|PATIENTS|STUDY DESIGN|RESULTS?|CONCLUSIONS?)|$)/i);
  const methodMatch = cleanAbs.match(/(?:METHODS?|PATIENTS AND METHODS?|STUDY DESIGN)[:\s]+([\s\S]*?)(?=(?:RESULTS?|CONCLUSIONS?)|$)/i);
  const resultMatch = cleanAbs.match(/(?:RESULTS?|FINDINGS)[:\s]+([\s\S]*?)(?=(?:CONCLUSIONS?)|$)/i);
  const conclusionMatch = cleanAbs.match(/(?:CONCLUSIONS?|IMPLICATIONS)[:\s]+([\s\S]*?)$/i);

  if (bgMatch) aimText = bgMatch[1].trim();
  if (methodMatch) methodText = methodMatch[1].trim();
  if (resultMatch) resultText = resultMatch[1].trim();
  if (conclusionMatch) conclusionText = conclusionMatch[1].trim();

  // タグが無かった場合のフォールバック（文分割処理）
  const sentences = cleanAbs.split(/(?<=\. )/).map(s => s.trim()).filter(s => s.length > 15);

  if (!aimText) aimText = sentences[0] || '';
  if (!methodText) methodText = sentences[1] || sentences[0] || '';
  if (!resultText) {
    const resultCandidates = sentences.filter(s => /%|p\s*[=<]|hazard ratio|odds ratio|rate|successful|recurrence|isolation|occurred|incidence/i.test(s));
    resultText = resultCandidates.length > 0 ? resultCandidates.slice(0, 2).join(' ') : (sentences[Math.floor(sentences.length / 2)] || '');
  }
  if (!conclusionText) {
    // 末尾から「主要成果」を指す文をチョイス (資金提供等は除外済み)
    const validSentences = sentences.filter(s => !/funded|clinicaltrials|nct\d+/i.test(s));
    conclusionText = validSentences[validSentences.length - 1] || sentences[sentences.length - 1] || '';
  }

  // 結論セクション内の「第1文」（主要正結論）を最優先抽出
  if (conclusionText) {
    const concSentences = conclusionText.split(/(?<=\. )/).map(s => s.trim()).filter(Boolean);
    if (concSentences.length > 0) {
      conclusionText = concSentences[0];
    }
  }

  const removeBoilerplate = text => text
    .replace(/^the purpose of this study (was|is) to/gi, '')
    .replace(/^we aimed to/gi, '')
    .replace(/^this study evaluated/gi, '')
    .replace(/^in conclusion,/gi, '')
    .replace(/^our findings suggest that/gi, '')
    .replace(/^background[:\s]*/gi, '')
    .replace(/^methods[:\s]*/gi, '')
    .replace(/^results[:\s]*/gi, '')
    .replace(/^conclusions[:\s]*/gi, '')
    .trim();

  const jaAim = removeDesuMasuStrict(await translateToNaturalJapanese(removeBoilerplate(aimText)));
  const jaMethod = removeDesuMasuStrict(await translateToNaturalJapanese(removeBoilerplate(methodText)));
  const jaResult = removeDesuMasuStrict(await translateToNaturalJapanese(removeBoilerplate(resultText)));
  const jaConclusion = removeDesuMasuStrict(await translateToNaturalJapanese(removeBoilerplate(conclusionText)));

  const truncateLine = (str, maxLen = 90) => {
    if (!str) return '';
    const clean = str.trim();
    if (clean.length <= maxLen) return clean;
    const firstSent = clean.split(/(?<=[。．\n])/)[0];
    return (firstSent.length > 15 && firstSent.length <= maxLen) ? firstSent : clean.slice(0, maxLen) + '…';
  };

  const jaAimShort = truncateLine(jaAim, 85);
  const jaMethodShort = truncateLine(jaMethod, 85);
  const jaResultShort = truncateLine(jaResult, 110);
  const jaConclusionShort = truncateLine(jaConclusion, 90);

  if (!jaAimShort && !jaMethodShort && !jaResultShort && !jaConclusionShort) {
    return '';
  }

  const lines = [];
  if (jaAimShort) {
    const isBgAndAims = /Background and aims|Background & aims|背景と目的/i.test(jaAim || '');
    lines.push((isBgAndAims ? `【背景と目的】` : `【背景】`) + jaAimShort);
  }
  if (jaMethodShort) lines.push(`【方法】${jaMethodShort}`);
  if (jaResultShort) lines.push(`【結果】${jaResultShort}`);
  if (jaConclusionShort) lines.push(`【結論】${jaConclusionShort}`);

  return lines.join('\n');
}

/**
 * 英語抄録の見出しを固定の日本語見出しへ変換する（METHODS AND RESULTS -> 方法と結果 など誤訳を防止）
 */
export function mapEnglishHeadingToJa(rawLabel) {
  const label = String(rawLabel || '').trim().toUpperCase().replace(/\s+/g, ' ');
  if (/BACKGROUND\s+(?:AND|&)\s+(?:AIMS?|OBJECTIVES?)/.test(label)) return '背景と目的';
  if (/METHODS?\s+(?:AND|&)\s+RESULTS?/.test(label)) return '方法と結果';
  if (/CONCLUSIONS?\s+(?:AND|&)\s+RELEVANCE/.test(label)) return '結論と関連性';
  if (/DESIGN,\s*SETTING,\s*AND\s+PARTICIPANTS/.test(label)) return '設計・設定・参加者';
  if (/MAIN\s+OUTCOMES?/.test(label)) return '主な結果と測定値';
  if (/IMPORTANCE/.test(label)) return '重要';
  if (/BACKGROUND|INTRODUCTION|CONTEXT/.test(label)) return '背景';
  if (/OBJECTIVES?|AIMS?|PURPOSE/.test(label)) return '目的';
  if (/INTERVENTIONS?/.test(label)) return '介入';
  if (/DESIGN|SETTING|METHODS?|PATIENTS|MATERIALS/.test(label)) return '方法';
  if (/RESULTS?|FINDINGS?/.test(label)) return '結果';
  if (/CONCLUSIONS?|IMPLICATIONS?/.test(label)) return '結論';
  if (/REGISTRATION/.test(label)) return '試験登録';
  return 'その他';
}

/**
 * 翻訳後（abstractJa）に英語抄録の主要数値（P値・%・HR/OR/RR）およびP記号が改変・脱落なく保持されているかを検証する
 */
export function validateTranslationNumbers(originalEn, translatedJa) {
  const en = String(originalEn || '');
  const ja = String(translatedJa || '');
  if (!en || !ja) return { ok: true, missing: [] };

  const jaNums = extractNumbersFromAbstract(ja);
  const jaPNums = [];
  for (const pm of ja.matchAll(/[Pp]\s*[=<>≤≥]\s*(0?\.\d+)/g)) {
    const pv = parseFloat(pm[1]);
    if (!isNaN(pv)) jaPNums.push(pv);
  }
  const missing = [];

  // 1. P値およびP文字の保持チェック（例: P < 0.001 が P < 0.05 へ改変、または「、<0.001」へP脱落していないか）
  const pMatches = en.matchAll(/[Pp]\s*[=<>≤≥]\s*(0?\.\d+)/g);
  for (const m of pMatches) {
    const v = parseFloat(m[1]);
    if (isNaN(v)) continue;
    if (!jaPNums.some(n => Math.abs(n - v) <= 0.0006)) {
      missing.push(`P=${m[1]}`);
    }
  }
  // 2. HR/OR/RR 保持チェック
  const ratioMatches = en.matchAll(/\b(?:HR|OR|RR|aHR|aOR)\s*[,:=]?\s*(\d+\.\d+)/g);
  for (const m of ratioMatches) {
    const v = parseFloat(m[1]);
    if (isNaN(v)) continue;
    if (!jaNums.some(n => Math.abs(n - v) <= 0.011)) {
      missing.push(m[0]);
    }
  }
  // 3. 主要 % の保持チェック（小数含む%が脱落していないか）
  const pctMatches = en.matchAll(/(\d+(?:\.\d+)?)\s*%/g);
  for (const m of pctMatches) {
    const v = parseFloat(m[1]);
    if (isNaN(v)) continue;
    if (!jaNums.some(n => Math.abs(n - v) <= 0.11)) {
      missing.push(`${m[1]}%`);
    }
  }
  return { ok: missing.length === 0, missing: Array.from(new Set(missing)) };
}

/**
 * 英語抄録に P = / P < が明記されているのに翻訳で P 文字が脱落した箇所を自動復元する
 */
export function restoreDroppedPSymbol(jaText, originalAbstract = '') {
  let ja = String(jaText || '');
  if (!ja || !originalAbstract) return ja;
  const enHasP = /[Pp]\s*[=<>≤≥]\s*0?\.\d+/.test(originalAbstract);
  if (!enHasP) return ja;
  return ja.replace(
    /([;,(、，]\s*)([=<]\s*)(0?\.\d+)(?!\s*(?:mm|cm|ms|mV|V|s|%|％|歳|年|か月|ヶ月|日|例|人|倍|kg|mg|mL|L|Hz|kV|W|J|Fr|F|μ|u|m\b|h\b|および|と|and\b|[-〜~]\s*mV))/g,
    '$1P $2$3'
  );
}

/**
 * 抄録（Abstract）テキスト全体の完全日本語全訳を生成 (見出し固定・文境界分割・翻訳後数値照合・P脱落自動復元)
 */
export async function translateAbstractFull(abstract) {
  if (!abstract || abstract.includes('抄録なし') || abstract.includes('抄録準備中')) return 'PubMedに抄録が掲載されていません。リンク先の原文サイトを参照してください。';

  const translateSectioned = async (src, maxChunkLen = 1200) => {
    const sectionBlocks = String(src).split(/\n(?=(?:IMPORTANCE|BACKGROUND|INTRODUCTION|OBJECTIVE|OBJECTIVES|AIMS|DESIGN|SETTING|METHODS|INTERVENTIONS|MAIN OUTCOMES?|RESULTS|FINDINGS|CONCLUSIONS?|IMPLICATIONS|TRIAL REGISTRATION|REGISTRATION)[^a-z\n]{0,45}:)/i);
    if (sectionBlocks.length >= 2) {
      const outBlocks = [];
      for (const blk of sectionBlocks) {
        const m = blk.match(/^([A-Z][A-Z\s,&/-]{2,45}):\s*([\s\S]*)$/);
        if (m) {
          const jaLabel = mapEnglishHeadingToJa(m[1]);
          const chunks = splitTextAtSentenceBoundaries(m[2].trim(), maxChunkLen);
          const parts = [];
          for (const ch of chunks) {
            if (ch.trim()) parts.push(await _translateSingleChunk(ch));
          }
          outBlocks.push(`【${jaLabel}】\n${cleanSummaryArtifacts(parts.join(' '), { preserveInlineSampleParens: true })}`);
        } else {
          outBlocks.push(cleanSummaryArtifacts(await translateToNaturalJapanese(blk.trim()), { preserveInlineSampleParens: true }));
        }
      }
      return outBlocks.join('\n').trim();
    }
    const chunks = splitTextAtSentenceBoundaries(src, maxChunkLen);
    const parts = [];
    for (const ch of chunks) {
      if (ch.trim()) parts.push(await _translateSingleChunk(ch));
    }
    return cleanSummaryArtifacts(
      parts.join(' ')
        .replace(/\n*【(背景|背景と目的|背景・目的|目的|方法|方法と結果|結果|結論|結論と関連性)】\n*/g, '\n【$1】\n')
        .replace(/\n{2,}/g, '\n')
        .replace(/^\n+/, '')
        .trim(),
      { preserveInlineSampleParens: true }
    );
  };

  let result = restoreDroppedPSymbol(await translateSectioned(abstract, 1200), abstract);
  // 翻訳後に数値（P値・%・HR/OR）または遺伝子名/固有名詞が改変・脱落した場合は、短文境界で再翻訳
  let numCheck = validateTranslationNumbers(abstract, result);
  if (!numCheck.ok || hasMissingProperNouns(abstract, result).missing.length > 0) {
    const retried = restoreDroppedPSymbol(await translateSectioned(abstract, 260), abstract);
    if (retried) {
      const retryNumCheck = validateTranslationNumbers(abstract, retried);
      if (retryNumCheck.missing.length <= numCheck.missing.length) {
        result = retried;
        numCheck = retryNumCheck;
      }
    }
    if (!numCheck.ok) {
      console.warn(`[Summarizer] ⚠️ 翻訳後数値欠落 (次回再試行対象): missing=${numCheck.missing.join(', ')}`);
    }
  }
  return postProcessAbstractJa(result);
}

import fs from 'fs';

/**
 * 単一ソースの人/例表記統一関数（summaryJa / abstractJa / titleJa 共通）。
 * 「○人の患者」「○名の患者」「○例の患者」を「○例」へ統一し、
 * 「人年」「人口」「患者年」等の複合語・単独の「患者」は保護する。
 */
export function unifyPatientCountUnits(text) {
  if (!text) return '';
  return String(text).replace(/(\d[\d,]*(?:[〜～~-]\d[\d,]*)?)\s*(?:人|名|例)の患者/g, '$1例');
}

/**
 * 要約文・タイトル中の定型挿入および「〜しる」「〜りる」等の語尾誤りを除去・補正する
 */
export function cleanSummaryArtifacts(text, options = {}) {
  const preserveInlineSampleParens = Boolean(options && options.preserveInlineSampleParens);
  let s = String(text || '');
  // 1. 全角・半角括弧・コロン・単位有無を網羅した定型挿入除去（abstractJaでは原文由来の（N=35,886）等を保護する）
  if (!preserveInlineSampleParens) {
    s = s.replace(/[（(]\s*(?:[^()（）\n]*?(?:[（(][^()（）\n]*[）)][^()（）\n]*)?\/)?\s*(?:症例数\s*[:：]\s*(?:[\d,]+\s*(?:例|頭|検体)?|不明)|N\s*=\s*(?:[\d,]+\s*(?:例|頭|検体)?|不明))\s*[）)]/g, '');
  }
  s = unifyPatientCountUnits(s);
  s = s.replace(/[（(]\s*(?:無作為化比較試験|メタ分析|前向き研究|後ろ向き研究|観察研究|症例報告|臨床試験|基礎研究|試験プロトコル)[^()（）\n]*(?:[（(][^()（）\n]*[）)][^()（）\n]*)?\/[^()（）\n]*[）)]/g, '');
  // 2. 語尾誤り（〜しる / 〜りる / ありる / なりる）・助詞重複・見出し断片・訳語誤りの補正
  s = s.replace(/(【[^】]+】)\s*(?:および|と)関連性[:：]\s*/g, '$1')
       .replace(/(?:および|と)関連性[:：]\s*/g, '')
       .replace(/臨床試験登録\s*[:：]\s*[。.]?$/gm, '')
       .replace(/SVC\s*摘出術?/g, 'SVC隔離')
       .replace(/上大静脈\s*摘出術?/g, '上大静脈隔離')
       .replace(/SVC\s*分離/g, 'SVC隔離')
       .replace(/上大静脈\s*\(?SVC\)?\s*の?\s*分離/g, '上大静脈 (SVC) の隔離')
       .replace(/完全な電気的絶縁/g, '完全な電気的隔離')
       .replace(/電気的絶縁/g, '電気的隔離')
       .replace(/SVC\s*絶縁/g, 'SVC隔離')
       .replace(/耐久性のある絶縁/g, '耐久性のある隔離')
       .replace(/直流電気的(?:電気的)?除細動/g, '直流除細動')
       .replace(/電気的電気的/g, '電気的')
       .replace(/電気的?ディオバージョン/g, 'カルディオバージョン')
       .replace(/副鼻腔周期/g, '洞周期')
       .replace(/経皮的植生吸引/g, '経皮的疣贅吸引')
       .replace(/鉛関連植生/g, 'リード関連疣贅')
       .replace(/植物の吸引/g, '疣贅の吸引')
       .replace(/植生/g, '疣贅')
       .replace(/誤嚥に関連/g, '吸引に関連')
       .replace(/鉛関連腫瘤/g, 'リード関連腫瘤')
       .replace(/完全誤嚥/g, '完全吸引')
       .replace(/再帰(?=[はがをにで、。])/g, '再発')
       .replace(/再手込み/g, '再手技')
       .replace(/をの/g, 'を')
       .replace(/はは/g, 'は')
       .replace(/るる/g, 'ますます')
       .replace(/近づきる/g, '近づける')
       .replace(/横隔神経の気絶/g, '横隔神経スタニング')
       .replace(/気絶(?=[はがをにで、。])/g, 'スタニング')
       .replace(/抜歯(?=(?:戦略|手術|術|後|前|群|例|を|に|が|は|で|から|にお|への|適応|率|の|中))/g, '抜去')
       .replace(/完全な抜歯/g, '完全な抜去')
       .replace(/(リード[^。\n]{0,12})抜歯/g, '$1抜去')
       .replace(/直接口内抗凝固薬/g, '直接経口抗凝固薬')
       .replace(/二元抗血小板療法/g, '2剤併用抗血小板療法')
       .replace(/原発性心房細動/g, '一次性心房細動')
       .replace(/「原発性」/g, '「一次性」')
       .replace(/対原発性/g, '対一次性')
       .replace(/原発性(?=\s*(?:AF|対|と|の|群))/g, '一次性')
       .replace(/連続心臓磁気共鳴/g, '経時的心臓MRI')
       .replace(/連続\s*CMR/g, '経時的CMR')
       .replace(/心因性評価/g, '心臓遺伝学的評価')
       .replace(/心臓発生インフラ/g, '心臓遺伝学インフラ')
       .replace(/原因性脳卒中/g, '潜因性脳卒中')
       .replace(/胸部位置痛/g, '体位性胸痛')
       .replace(/(?<![手技術術])後の胸痛/g, '手技後の胸痛')
       .replace(/エピカードボックス隔離/g, '心外膜ボックス隔離')
       .replace(/同鉗子/g, '同バイポーラ鉗子')
       .replace(/組織ごとの可逆的電場障害/g, '組織選択的な可逆的電場障害')
       .replace(/アプレーション/g, 'アブレーション')
       .replace(/アプリテーション/g, 'アブレーション')
       .replace(/バルコンカテーテル/g, 'バルーンカテーテル')
       .replace(/壁外側/g, '貫壁性')
       .replace(/非冠状動脈確/g, '無冠尖')
       .replace(/少く/g, '少なく')
       .replace(/侵襲的に導出された/g, '侵襲的計測から導出された')
       .replace(/高齢者における心耳の閉鎖/g, '高齢者における左心耳閉鎖')
       .replace(/容積脈波調律監視/g, '光電脈波（PPG）調律監視')
       .replace(/出願番号の効果/g, '通電回数の効果')
       .replace(/リーダレスペースメーカ/g, 'リードレスペースメーカ')
       .replace(/\bavir\s+VR\b/g, 'Aveir VR')
       .replace(/急性胃運動低下から疣贅形成/g, '急性胃運動低下から植物性胃石形成')
       .replace(/電気的不作為/g, '電気的不同調')
       .replace(/超短波心電図検査/g, '超高周波心電図検査')
       .replace(/超短波心電図/g, '超高周波心電図')
       .replace(/電気的同期不全/g, '電気的不同調')
       .replace(/生後45([〜～~-]\s*90日)/g, '術後45$1')
       .replace(/閉塞者の監視/g, '閉鎖デバイスのフォローアップ')
       .replace(/ユリシーズ臨床試験政府番号/g, 'ULYSSES試験（ClinicalTrials.gov登録番号）')
       .replace(/アレーション/g, 'アブレーション')
       .replace(/神経節叢アディション/g, '神経節叢アブレーション')
       .replace(/非アディション群/g, '非アブレーション群')
       .replace(/アディション/g, 'アブレーション')
       .replace(/アプローチと薬物療法/g, 'カテーテルアブレーションと薬物療法')
       .replace(/(【[^】]+】)ん(?=合併|既往|患者|治療|診断|再発|発症|リスク|例)/g, '$1がん')
       .replace(/植物胃石/g, '植物性胃石')
       .replace(/国際非盲検ランダム化盲検転帰評価試験/g, '国際非盲検・評価者盲検ランダム化比較試験')
       .replace(/を実施した。危険因子[）)][。.]/g, 'を実施した。')
       .replace(/95％[）)]\s*CI[、,]/g, '95％CI、')
       .replace(/心臓性失神/g, '心原性失神')
       .replace(/心臓失神/g, '心原性失神')
       .replace(/心膜液貯留/g, '心嚢液貯留')
       .replace(/心膜液/g, '心嚢液貯留')
       .replace(/人身売買欠陥/g, '輸送欠陥')
       .replace(/人身売買/g, '輸送')
       .replace(/期外制限/g, '期外収縮')
       .replace(/もたらする/g, 'もたらす')
       .replace(/引き起こする/g, '引き起こす')
       .replace(/第[ \u3000]*([1-4])[ \u3000]*四半期/g, '第$1四分位')
       .replace(/\bPinteraction\s*([=<>≤≥])/g, '交互作用P$1')
       .replace(/ピンタリング\s*([=<>≤≥＝])/g, '交互作用P$1')
       .replace(/PPM[ \u3000]*移植/g, 'PPM植込み')
       .replace(/ペースメーカ([ー]?)[ \u3000]*移植/g, 'ペースメーカ$1植込み')
       .replace(/((?:永久)?ペースメーカ[ー]?[ \u3000]*[（(]PPM[）)]|ICD|S-ICD|EV-ICD|CRT-D|CRT-P|CRT|CIED|ILR|ICM|LAAO|LAAC|Micra|Aveir|BBP|LBBP|HBP|DES|除細動器|デバイス|補助装置|心臓装置|装置|リード|ステント|大動脈弁|ループレコーダ[ー]?)(の|を|[ \u3000]*)移植(され|した|する|を受け|率|後|前|時|中|は|が|に|へ|と|の|を|、|。|\s|$)/g, (_, dev, p, suf) => {
         if (suf === 'され') return `${dev}${p}植込まれ`;
         if (suf === 'した') return `${dev}${p}植込んだ`;
         if (suf === 'する') return `${dev}${p}植込む`;
         return `${dev}${p}植込み${suf}`;
       })
       .replace(/安定した移植率/g, '安定した植込み率')
       .replace(/(洞結節機能不全のために)移植(され)/g, '$1植込まれ')
       .replace(/(1か月以内に)移植(されました)/g, '$1植込まれました')
       .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
       .replace(/二大動脈心臓移植/g, '二大静脈法による心臓移植')
       .replace(/二頭筋[ \u3000]*HT/g, '二大静脈法HT')
       .replace(/鉛レス/g, 'リードレス')
       .replace(/全死因死(?!亡)/g, '全死因死亡')
       .replace(/画面失敗/g, 'スクリーン不合格')
       .replace(/退院以内/g, '退院まで')
       .replace(/mL\/m(?![²2\w])/g, 'mL/m²')
       .replace(/急性心筋梗塞の再(?:接続|伝導)/g, '急性僧帽弁峡部（MI）再伝導')
       .replace(/(?:急性)?心筋梗塞ライン/g, '僧帽弁峡部（MI）ライン')
       .replace(/(?:急性)?心筋梗塞双方向ブロック/g, '僧帽弁峡部（MI）双方向ブロック')
       .replace(/(?:急性)?心筋梗塞ブロック/g, '僧帽弁峡部（MI）ブロック')
       .replace(/事前興奮/g, '前興奮')
       .replace(/予興奮性心房細動/g, '前興奮を伴う心房細動')
       .replace(/予興奮/g, '前興奮')
       .replace(/受信機動作特性曲線/g, 'ROC曲線')
       .replace(/受信機の動作特性曲線/g, 'ROC曲線')
       .replace(/受信機動作曲線/g, 'ROC曲線')
       .replace(/受信機の?動作/g, '受信者動作')
       .replace(/受信者動作特性曲線[（(]ROC曲線[）)]/g, 'ROC曲線')
       .replace(/僧帽弁後部切除術用/g, '僧帽弁後部ラインアブレーション用')
       .replace(/神経節形成叢/g, '神経節叢')
       .replace(/(?<!節)神経叢([ \u3000]*[（(]GP[）)])/g, '神経節叢$1')
       .replace(/メドトロニック[ \u3000]*マイクロ[ \u3000]*AV/g, 'Medtronic Micra AV')
       .replace(/マイクラ/g, 'Micra')
       .replace(/\bmicRa\s+AV\b/g, 'Micra AV')
       .replace(/プレエキサイト心房細動/g, '前興奮を伴う心房細動')
       .replace(/プレエキサイト/g, '前興奮')
       .replace(/発作時収縮/g, '発作時心静止')
       .replace(/平均心収縮/g, '平均心静止時間')
       .replace(/副鼻腔炎率/g, '洞調律の心拍数')
       .replace(/副鼻腔炎中/g, '洞調律中')
       .replace(/副鼻腔拍数/g, '洞心拍数')
       .replace(/副鼻腔速度/g, '洞心拍数')
       .replace(/副鼻腔停止/g, '洞停止')
       .replace(/副鼻腔活性化部位/g, '洞結節活性化部位')
       .replace(/副鼻腔またはペーシング調律/g, '洞調律またはペーシング調律')
       .replace(/洞速度加速/g, '洞心拍数上昇')
       .replace(/洞速度/g, '洞心拍数')
       .replace(/洞修復後/g, '洞調律回復後')
       .replace(/律速薬/g, 'レートコントロール薬')
       .replace(/大腿静脈切除術/g, '大腿静脈切開')
       .replace(/非切除放射線療法/g, '非アブレーション放射線療法')
       .replace(/切除のやり直し/g, '再アブレーション')
       .replace(/再切除/g, '再アブレーション')
       .replace(/熱切除/g, '熱アブレーション')
       .replace(/房室結節切除/g, '房室結節アブレーション')
       .replace(/心房細動切除/g, '心房細動アブレーション')
       .replace(/上大静脈切除/g, '上大静脈アブレーション')
       .replace(/三尖頭峡部切除/g, '三尖弁輪下大静脈峡部アブレーション')
       .replace(/峡部切除/g, '峡部アブレーション')
       .replace(/切除(後|部位|ライン|病変|戦略|時間|範囲|の成功|された|され|までの時間|に成功|を示して|するため)/g, 'アブレーション$1')
       .replace(/完全大位換位症/g, '完全大血管転位症')
       .replace(/心房スイッチ操作/g, '心房スイッチ手術')
       .replace(/基礎医学療法/g, '基礎的薬物療法')
       .replace(/ファロー四視(?:症修復術後|切除術後)/g, 'ファロー四徴症修復後')
       .replace(/ファロー四視/g, 'ファロー四徴')
       .replace(/切断型(プラコフィリン|バリアント|変異)/g, '短縮型$1')
       .replace(/バックマン束/g, 'バッハマン束')
       .replace(/バックマンバンドル/g, 'バッハマン束')
       .replace(/Bachmann\s*のバンドル/gi, 'バッハマン束')
       .replace(/Bachmann\s*束/gi, 'バッハマン束')
       .replace(/後洞洞間|後房洞間/g, '後部洞間')
       .replace(/洞間直線/g, '洞間線状')
       .replace(/後部洞間線形アブレーション/g, '後部洞間線状アブレーション')
       .replace(/ケトリ分解/g, 'ケトン分解')
       .replace(/ケトジェニック臓器|ケトン生成器官/g, 'ケトン生成臓器')
       .replace(/線形アブレーション|直線アブレーション|線状焼灼/g, '線状アブレーション')
       .replace(/後部洞間ライン/g, '後部洞間線状アブレーション')
       .replace(/大静脈三尖頭峡部?|大静脈三尖峡部?|大静脈尖頭峡部?|大静脈洞峡部|三尖弁輪峡部|三尖頭峡部?|三尖弁下峡部|大動脈弁峡部|大動脈弁狭窄部|大動脈弁狭部|尖頭峡/g, '三尖弁峡部')
       .replace(/頻すう/g, '頻拍')
       .replace(/調律帯/g, '調節帯')
       .replace(/中程度バンド/g, '調節帯')
       .replace(/心房性頻脈性不整脈|心房頻拍性不整脈|心房性タキ不整脈|心房性タキアリズム/g, '心房性頻拍性不整脈')
       .replace(/心房内リエントリー性頻脈/g, '心房内リエントリー性頻拍')
       .replace(/心房性頻脈/g, '心房性頻拍')
       .replace(/両房性頻脈/g, '両房性頻拍')
       .replace(/大再入性頻脈/g, '大再入性頻拍')
       .replace(/頻脈周期の?長さ?/g, '頻拍周期長')
       .replace(/国家冠状情報システム/g, '国家検視情報システム')
       .replace(/正常な完了/g, '成功した完了')
       .replace(/正常に完了/g, '成功裏に完了')
       .replace(/筋膜心室頻拍/g, '束枝性心室頻拍')
       .replace(/筋膜アブレーション/g, '束枝アブレーション')
       .replace(/筋膜心室経路|心室筋束\(FV\)副経路|心室筋束（FV）副経路/g, '束室副伝導路')
       .replace(/下位リード/g, '下壁誘導')
       .replace(/縦方向のリスク層別化/g, '縦断的リスク層別化')
       .replace(/mL\/kg\/m²in/g, 'mL/kg/min')
       .replace(/kg\/m2?(?![²2A-Za-z])/g, 'kg/m²')
       .replace(/手術周囲/g, '周術期')
       .replace(/AVNBAの?開催/g, 'AVNBAの中止')
       .replace(/フィブリノイド血栓/g, 'フィブリン血栓')
       .replace(/増殖したPFREV/g, '伝播したPFREV')
       .replace(/非増殖PFREV/g, '非伝播PFREV')
       .replace(/変換失敗/g, '除細動失敗')
       .replace(/再侵入/g, 'リエントリー')
       .replace(/基板リモデリング/g, '基質リモデリング')
       .replace(/焦点性心房頻拍/g, '限局性心房頻拍')
       .replace(/心嚢穿刺/g, '心膜穿刺')
       .replace(/(?<=[、。：；，）]) +| +(?=[、。：；，（）])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=(?!vs\.?\b)[A-Za-z0-9(（%％\[])|(?<=[A-Za-z0-9)）%％\]]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])|(?<=\d) +(?=\[)|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])/g, '')
       .replace(/終端クリスタ|終末クリスタ|クリスタ・ターミナーリス|クリスタ・ターミナルリス/g, 'クリスタ・ターミナリス')
       .replace(/終末中央部/g, 'クリスタ・ターミナリス中央部')
       .replace(/本発明者ら/g, 'われわれ')
       .replace(/(電気的および機械的|電気的|機械的)?不協和/g, '$1同期不全')
       .replace(/機械的同調不全/g, '機械的同期不全')
       .replace(/境界線の有意性/g, '境界域の有意性')
       .replace(/境界線にある患者/g, '境界域にある患者')
       .replace(/境界線\s*QRS/g, '境界域QRS')
       .replace(/QRS\s*境界線/g, '境界域QRS')
       .replace(/QRSd\s*境界線/g, '境界域QRSd')
       .replace(/境界線の逆相関/g, '境界域の逆相関')
       .replace(/体外受精/g, '特発性心室細動（IVF）')
       .replace(/左心房後壁分離/g, '左房後壁隔離')
       .replace(/後壁分離/g, '後壁隔離')
       .replace(/僧帽弁峡ワークフロー/g, '僧帽弁峡部ワークフロー')
       .replace(/(?<!分)界稜/g, '分界稜')
       .replace(/わずかながらも大幅な増加/g, 'わずかながらも有意な増加')
       .replace(/大焦点\s*PFA\s*カテーテル/g, 'ラージフォーカルPFAカテーテル')
       .replace(/脈波野病変/g, 'パルスフィールド病変')
       .replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
       .replace(/(?<=\d)．(?=\d)/g, '.')
       .replace(/上大静脈を分離/g, '上大静脈を隔離')
       .replace(/肺静脈分離/g, '肺静脈隔離')
       .replace(/肺胸部/g, '鳩胸（pectus carinatum）')
       .replace(/退役軍人治療/g, 'VA（心室性不整脈）治療')
       .replace(/ペнтаスライン|ペントスプライン|ペンタスライン|ペントスライン|ペンタスプリン/g, 'ペンタスプライン')
       .replace(/ペンタスプライン\s*パルス\s*フィールド/g, 'ペンタスプライン型パルスフィールド')
       .replace(/(?:ラティスチップ|格子先端|格子チップ)\s*パルス\s*フィールド/g, 'ラティスチップ型パルスフィールド')
       .replace(/股関節傍|パラヒスア|傍組織/g, 'ヒス束近傍')
       .replace(/優れた大静脈/g, '上大静脈')
       .replace(/車両誘発性/g, 'ビヒクル誘発性')
       .replace(/心室性期外拍性不整脈|心室性期外拍動/g, '心室性期外収縮')
       .replace(/心拍数変動/g, '心拍変動')
       .replace(/クリスタ大静脈ライン/g, 'Crista Caval Line')
       .replace(/心臓内心エコー(?:検査)?|心腔内心エコー(?:検査)?|心内心エコー(?:検査)?/g, '心腔内超音波')
       .replace(/僧帽弁周囲輪状心房粗動/g, '僧帽弁輪周囲性心房粗動')
       .replace(/心房性頻脈性不整脈|心房頻拍性不整脈/g, '心房性頻拍性不整脈')
       .replace(/心房内リエントリー性頻脈/g, '心房内リエントリー性頻拍')
       .replace(/タキ不整脈|タキアリズム/g, '頻拍性不整脈')
       .replace(/心房性頻脈/g, '心房性頻拍')
       .replace(/両房性頻脈/g, '両房性頻拍')
       .replace(/大再入性頻脈/g, 'マクロリエントリー性頻拍')
       .replace(/冠状情報/g, '冠静脈洞')
       .replace(/局所\s*AT/g, '限局性心房頻拍')
       .replace(/頻すう/g, '頻拍')
       .replace(/心房静脈モデル/g, '両心房モデル')
       .replace(/大静脈三尖峡/g, '下大静脈三尖弁輪間峡部')
       .replace(/調律帯|中程度バンド/g, '調節帯')
       .replace(/件の手術/g, '件の手技')
       .replace(/心房頻脈/g, '心房頻拍')
       .replace(/心房頻拍性不整脈/g, '心房性頻拍性不整脈')
       .replace(/局所性心房頻拍/g, '限局性心房頻拍')
       .replace(/可決的心筋/g, '生存心筋')
       .replace(/可決的/g, '生存可能な')
       .replace(/\bCardiac\s+Hmgcs2\b/g, '心筋Hmgcs2')
       .replace(/入院生存期間/g, '退院時生存')
       .replace(/電気生理学的処置を複雑にする/g, '電気生理学的手技に合併する')
       .replace(/処置を複雑にする/g, '手技に合併する')
       .replace(/境界線のオッズ/g, '境界域のオッズ')
       .replace(/地峡/g, '峡部')
       .replace(/ペーペング/g, 'ペーシング')
       .replace(/コハト/g, 'コホート')
       .replace(/静かに失敗する/g, '気づかれぬまま破綻する')
       .replace(/等角予測カバレッジ保証/g, 'コンフォーマル予測の網羅率保証')
       .replace(/二房性迷路手術/g, '両心房メイズ手術')
       .replace(/左房迷路手術/g, '左房メイズ手術')
       .replace(/M型インプラント/g, 'Micra AV')
       .replace(/受動的弾性チャンバーの?剛性定数/g, '左房受動剛性定数')
       .replace(/生じ得り/g, '生じ得る')
       .replace(/([ぁ-んァ-ヶ一-龥])得り(?=[。、.,\s\n]|$)/g, '$1得る')
       .replace(/超音波ガイド下下腿静脈穿刺/g, '超音波ガイド下大腿静脈穿刺')
       .replace(/対象とした。含まれています。/g, '対象とした。')
       .replace(/([ぁ-んァ-ヶ一-龥])[ \u3000]+(\d)/g, '$1$2')
       .replace(/(\d)[ \u3000]+([ぁ-んァ-ヶ一-龥])/g, '$1$2')
       .replace(/(\d)[ \u3000]*([～〜])[ \u3000]*(\d)/g, '$1$2$3')
       .replace(/(?<![0-9.,A-Za-z-])(\d{4,7})(?=(?:人|例|名|件|手技|施設|症例|頭|検体))/g, (_, num) => Number(num).toLocaleString('en-US'))
       .replace(/心房祖動/g, '心房粗動')
       .replace(/低左心駆出率/g, '左室駆出率低下')
       .replace(/無不整脈生存率/g, '不整脈非再発率')
       .replace(/実例[。.]\s*TM\b/g, '実例')
       .replace(/\s+TM$/g, '')
       .replace(/\]\)[。.]\s*([Pp]\s*[=<>≤≥]\s*0?\.\d+)\)/g, ']; $1)')
       .replace(/(CHA₂DS₂-VASc[^）)]*?)74\s*歳以上/g, '$175歳以上')
       .replace(/(性別カテゴリー)、脳卒中(?=[）)])/g, '$1')
       .replace(/大腿骨アプローチ/g, '大腿静脈アプローチ')
       .replace(/大腿骨群/g, '大腿静脈群')
       .replace(/大腿骨アクセス/g, '大腿静脈アクセス')
       .replace(/大腿骨グループ/g, '大腿静脈群')
       .replace(/遠位左束束/g, '遠位左脚')
       .replace(/左束束/g, '左脚')
       .replace(/左束/g, '左脚')
       .replace(/当社は/g, '本研究では')
       .replace(/\(\s*=\s*(0\.\d+)\s*\)/g, '(P = $1)')
       .replace(/\bP\s*(0\.\d+)\b/g, 'P < $1')
       .replace(/にに/g, 'に')
       .replace(/ておりる/g, 'ている')
       .replace(/てありる/g, 'てある')
       .replace(/([ぁ-んァ-ヶ一-龥A-Za-z0-9])しる(?=[。、.,\s\n]|$)/g, '$1する')
       .replace(/ありる(?=[。、.,\s\n]|$)/g, 'ある')
       .replace(/なりる(?=[。、.,\s\n]|$)/g, 'なる')
       .replace(/つながりる(?=[。、.,\s\n]|$)/g, 'つながる')
       .replace(/上回りる(?=[。、.,\s\n]|$)/g, '上回る')
       .replace(/戻りる(?=[。、.,\s\n]|$)/g, '戻る')
       .replace(/決まりる(?=[。、.,\s\n]|$)/g, '決まる')
       .replace(/([ぁ-んァ-ヶ一-龥])りる(?=[。、.,\s\n]|$)/g, '$1る');
  // 全角スペースを半角へ正規化したうえで、日本語と句読点・括弧・英数字・日本語間の不要スペースを最終除去（Phase 55/56、vs直前スペースは保護）
  s = s.replace(/\u3000/g, ' ');
  s = s.replace(/(?<=[、。：；，）]) +| +(?=[、。：；，（）])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=(?!vs\.?\b)[A-Za-z0-9(（%％\[])|(?<=[A-Za-z0-9)）%％\]]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])|(?<=\d) +(?=\[)|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])/g, '');
  s = s.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return ensureSummaryEndingPeriod(s);
}

/**
 * 要約文の末尾に「。」が抜けている場合に補完する
 */
export function ensureSummaryEndingPeriod(text) {
  const s = String(text || '').trim();
  if (!s) return s;
  if (s.includes('【結論】') && /[るたないす]$/.test(s)) {
    return `${s}。`;
  }
  return s;
}

/**
 * タイトル翻訳に混入した検討メモ（「※…」「厳密には…」）や改行二重化を除去し、最終的な1行タイトルを抽出する
 */
export function sanitizeTranslatedTitle(titleJa) {
  const raw = String(titleJa || '').trim();
  if (!raw) return '';
  // 複数行かつ検討メモ（※・厳密には・指定用語）が含まれる場合はメモのない最終行を採用
  const lines = raw.split(/\n+/).map(l => l.trim()).filter(Boolean);
  let chosen = lines.length > 1
    ? ([...lines].reverse().find(l => !/[※]|厳密には|指定用語|注[:：]/.test(l)) || lines[lines.length - 1])
    : lines[0];
  chosen = chosen.replace(/[（(]\s*※[^）)]*[）)]/g, '').replace(/\s*※.*$/, '').trim();
  chosen = chosen
    .replace(/([A-Z0-9-]{2,}) ([ぁ-んァ-ヶ一-龥])/g, '$1$2')
    .replace(/([ぁ-んァ-ヶ一-龥]) ([A-Z0-9-]{2,})/g, '$1$2')
    .replace(/(?<!https?)(?<!doi)\s*:\s+/gi, '：')
    .replace(/[:：]\s*$/g, '')
    .replace(/優れています(?=[：:?？。\s]|$)/g, '優れる')
    .replace(/反映しています(?=[：:?？。\s]|$)/g, '反映する')
    .replace(/満たしていますか(?=[：:?？。\s]|$)/g, '満たすか')
    .replace(/予測します(?=[：:?？。\s]|$)/g, '予測する')
    .replace(/依存します(?=[：:?？。\s]|$)/g, '依存する')
    .replace(/焦点を当てます(?=[：:?？。\s]|$)/g, '焦点を当てる')
    .replace(/促進しますか(?=[：:?？。\s]|$)/g, '促進するか')
    .replace(/必要があります(?=[：:?？。\s]|$)/g, '必要がある')
    .replace(/サイズは重要ですか(?=[：:?？。\s]|$)/g, 'サイズは重要か')
    .replace(/いつですか(?=[：:?？。\s]|$)/g, 'いつか')
    .replace(/何人ですか(?=[：:?？。\s]|$)/g, '何人か')
    .replace(/何ですか(?=[：:?？。\s]|$)/g, '何か')
    .replace(/手順です(?=[：:?？。\s]|$)/g, '手技である')
    .replace(/明らかになりました[。.]?$/, '明らかになった')
    .replace(/関連していました[。.]?$/, '関連していた')
    .replace(/来ました[。.]?$/, '来た')
    .replace(/発表しました[。.]?$/, '発表')
    .replace(/抑えました[。.]?$/, '抑えた')
    .replace(/指令しました[。.]?$/, '規定した')
    .replace(/しました[。.]?$/, 'した')
    .replace(/でした[。.]?$/, 'だった');
  return cleanSummaryArtifacts(chosen);
}

/**
 * 日本語タイトルが日英混在・語尾誤り・途切れ・検討メモ混入のない完全な訳文かを判定
 */
export function isTitleComplete(titleJa) {
  const s = String(titleJa || '').trim();
  if (!s) return false;
  if (!/[\u3040-\u30ff\u4e00-\u9faf]/.test(s)) return false;
  if (/\n|[※]|厳密には|指定用語/.test(s)) return false;
  if (/(?:…|\.\.\.|[:：])$/.test(s)) return false;
  if (/[。.]\s*[0-9]+[+-]?$/.test(s)) return false;
  if (/[\u0400-\u04FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/.test(s)) return false;
  if (/^(?:伴う|による|に対する|における|ための|からの|への)/.test(s)) return false;
  if (/(?:ています|します|れます|せます|なります|あります|できます|います|ました|ます|です)(?:か)?(?=[：:?？。\s]|$)/.test(s)) return false;
  if (/(?<!https?)(?<!doi):\s+/i.test(s)) return false;
  if (/(?:しる|りる|ありる|なりる|得り)(?=[。、.,\s\n]|$)/.test(s)) return false;
  if (/原発性心房細動|直接口内抗凝固薬|二元抗血小板療法|大腿骨アプローチ|大腿骨群|左束|連続心臓磁気共鳴|心因性失神|心因性評価|心臓発生インフラ|原因性脳卒中|胸部位置痛|壁外側|非冠状動脈確|アプリテーション|アプレーション|バルコンカテーテル|リーダレスペースメーカ|\bavir\s+VR\b|高齢者における心耳の閉鎖|実例[。.]\s*TM|二大動脈心臓移植|二頭筋[ \u3000]*HT|鉛レス|僧帽弁後部切除術用|神経節形成叢|大腿静脈切除術|非切除放射線療法|心房スイッチ操作|ファロー四視|切断型(?:プラコフィリン|バリアント|変異)|バックマン束|上大静脈を分離|地峡|ペーペング|コハト|人身売買|期外制限|受賞した|範囲可能|心膜液|肺胸部|肺静脈分離|退役軍人治療|バックマンバンドル|可決的|入院生存期間|処置を複雑にする|後洞洞間|洞間直線|後房洞間|[Bb]achmann\s*束|ケトリ分解|[Ａ-Ｚａ-ｚ０-９]|線形アブレーション|直線アブレーション|線状焼灼|三尖頭峡部|大動脈弁峡部|大動脈弁狭窄部|三尖頭峡|本発明者ら|不協和|境界線|体外受精|後壁分離|僧帽弁峡ワークフロー|(?<!分)界稜|大静脈尖頭峡|大動脈弁狭部|大静脈洞峡部|三尖弁輪峡部|尖頭峡|ペントスプライン|ペンタスライン|ペントスライン|終端クリスタ|終末クリスタ|終末中央部|股関節傍|パラヒスア|傍組織|優れた大静脈|車両誘発性|心室性期外拍|心拍数変動|スプラインパルス|チップパルスフィールド|ペンタスプリン|クリスタ大静脈|心臓内心エコー|心腔内心エコー|心内心エコー|クリスタ・ターミナーリス|クリスタ・ターミナルリス|僧帽弁周囲輪状心房粗動|頻すう|心房静脈モデル|大静脈三尖峡|調律帯|中程度バンド|心房性頻脈性不整脈|心房頻拍性不整脈|心房内リエントリー性頻脈|心嚢穿刺|タキ不整脈|タキアリズム|心房性頻脈|両房性頻脈|大再入性頻脈|冠状情報|正常な完了|正常に完了|筋膜心室頻拍|筋膜アブレーション|再侵入|基板リモデリング|筋膜心室経路|心室筋束|下位リード|kg\/m2?(?![²2A-Za-z])|²in|m²3|手術周囲|AVNBAの?開催|フィブリノイド血栓|増殖したPFREV|非増殖PFREV|変換失敗/.test(s)) return false;
  // 4語以上の小文字英単語連続（英語断片混入）
  if (/\b[a-z]{2,}(?:\s+[a-z]{2,}){3,}\b/.test(s)) return false;
  return true;
}

/**
 * 上付き数字（⁻⁰¹²³⁴⁵⁶⁷⁸⁹）を通常の ASCII 数字・マイナスへ変換する
 */
function parseSuperscriptInt(str) {
  const map = { '⁻': '-', '−': '-', '–': '-', '—': '-', '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9' };
  const ascii = String(str || '').replace(/[⁻−–—⁰¹²³⁴⁵⁶⁷⁸⁹]/g, ch => map[ch] ?? ch);
  const v = parseInt(ascii, 10);
  return isNaN(v) ? null : v;
}

/**
 * 英語抄録の数値集合を抽出する（カンマ除去・先頭ドット正規化・×10科学表記対応）
 */
function extractNumbersFromAbstract(abstract) {
  const nums = [];
  const str = String(abstract || '')
    .replace(/(\d),(\d{3})/g, '$1$2')
    .replace(/([A-Za-z])\.(\d)/g, '$1. $2');
  // 科学表記（例: 2.3×10^-4, 1.5 x 10⁻³, 2.3e-4）の実数値を追加
  for (const m of str.matchAll(/(\d+(?:\.\d+)?)\s*(?:[×xX]\s*10(?:\s*\^?\s*([−–—-]?\d+)|([⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+))|[eE]([−–—+-]?\d+))/g)) {
    const mantissa = parseFloat(m[1]);
    const exp = m[2] !== undefined ? parseInt(m[2].replace(/[−–—]/g, '-'), 10)
      : m[3] !== undefined ? parseSuperscriptInt(m[3])
      : m[4] !== undefined ? parseInt(m[4].replace(/[−–—]/g, '-'), 10) : null;
    if (!isNaN(mantissa) && exp !== null && exp >= -20 && exp <= 20) {
      nums.push(mantissa * Math.pow(10, exp));
    }
  }
  for (const m of str.matchAll(/(?<!\d)(\d+(?:\.\d+)?|\.\d+)(?!\d)/g)) {
    const v = parseFloat(m[1]);
    if (!isNaN(v)) nums.push(v);
  }
  return nums;
}

/**
 * 要約中の主要数値（P値・HR/OR/RR・%・Δ/ギリシャ文字付き数値・負の小数・×10科学表記）が英語抄録に存在するかを照合する
 * 許容誤差:
 * - P値: ±0.0051（小数第3位の四捨五入・不等号丸めを許容、P=.047 等の先行ゼロなしにも対応）
 * - HR/OR/RR: ±0.011（小数第2位の四捨五入を許容）
 * - %: 整数表記は ±0.55、小数表記は ±0.11（および比率 0.xx → xx% 換算を許容）
 * - Δ/ギリシャ文字付き数値・負の小数: 絶対値で ±0.011（整数は ±0.55）
 * - ×10 科学表記: 相対誤差 ±5% または仮数部一致かつ指数部一致
 */
export function validateSummaryNumbersAgainstAbstract(summaryJa, abstract) {
  const s = String(summaryJa || '');
  const abs = String(abstract || '');
  if (!s || !abs || abs.length < 80) return { ok: true, mismatches: [] };
  const absNums = extractNumbersFromAbstract(abs);
  if (absNums.length === 0) return { ok: true, mismatches: [] };

  const mismatches = [];
  // 1. P値（P=0.047, P=.047, P＜0.001 等）
  for (const m of s.matchAll(/[Pp]\s*[=<>≤≥＝＜＞]\s*(0?\.\d+)/g)) {
    const v = parseFloat(m[1]);
    if (isNaN(v)) continue;
    const found = absNums.some(n => Math.abs(n - v) <= 0.0051);
    if (!found) mismatches.push(`P=${m[1]}`);
  }
  // 2. HR/OR/RR
  for (const m of s.matchAll(/(?:HR|OR|RR|aHR|aOR)\s*[:：=＝]?\s*(\d+\.\d+)/g)) {
    const v = parseFloat(m[1]);
    if (isNaN(v)) continue;
    const found = absNums.some(n => Math.abs(n - v) <= 0.011);
    if (!found) mismatches.push(m[0]);
  }
  // 3. パーセント
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*[%％]/g)) {
    const v = parseFloat(m[1]);
    if (isNaN(v)) continue;
    const isInt = !m[1].includes('.');
    const tol = isInt ? 0.55 : 0.11;
    const found = absNums.some(n => Math.abs(n - v) <= tol || Math.abs(n * 100 - v) <= tol);
    if (!found) mismatches.push(`${m[1]}%`);
  }
  // 4. ×10 科学表記（例: 2.3×10^-4, 1.5×10⁻³, 3.2×10^3）
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*[×xX]\s*10(?:\s*\^?\s*([−–—-]?\d+)|([⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+))/g)) {
    const mantissa = parseFloat(m[1]);
    const exp = m[2] !== undefined ? parseInt(m[2].replace(/[−–—]/g, '-'), 10)
      : m[3] !== undefined ? parseSuperscriptInt(m[3]) : null;
    if (isNaN(mantissa) || exp === null) continue;
    const val = mantissa * Math.pow(10, exp);
    const tol = Math.max(Math.abs(val) * 0.05, 1e-12);
    const found = absNums.some(n => Math.abs(n - val) <= tol)
      || (absNums.some(n => Math.abs(n - mantissa) <= 0.05) && absNums.some(n => Math.abs(n - Math.abs(exp)) <= 0.01));
    if (!found) mismatches.push(m[0]);
  }
  // 5. Δ・ギリシャ文字付き数値（例: Δα = −0.34, Δb -1.2, β = 0.45）
  for (const m of s.matchAll(/(?:Δ[A-Za-zα-ωΑ-Ω]{0,6}|[αβγλμσ])\s*(?:[:：=＝はが]\s*|\s+)([−–—-]?\s*(?:\d+\.\d+|\.\d+|\d+))/g)) {
    const rawNum = m[1].replace(/\s+/g, '').replace(/[−–—]/g, '-');
    const v = Math.abs(parseFloat(rawNum));
    if (isNaN(v)) continue;
    const isInt = !rawNum.includes('.');
    const tol = isInt ? 0.55 : 0.011;
    const found = absNums.some(n => Math.abs(n - v) <= tol);
    if (!found) mismatches.push(m[0].trim());
  }
  // 6. 負の小数（例: −0.34, -1.25 ※ハイフン範囲 0.5-1.5 や -mm 等の複合語は除外）
  for (const m of s.matchAll(/(?<![0-9A-Za-z.])([−-])(\d+\.\d+|\.\d+)(?!\s*(?:mm|cm|ms|mV|V|Hz|Fr|day|year|month|week))/g)) {
    const v = parseFloat(m[2]);
    if (isNaN(v)) continue;
    const found = absNums.some(n => Math.abs(n - v) <= 0.011);
    if (!found) mismatches.push(`${m[1]}${m[2]}`);
  }
  // 7. 95%CI 下限・上限の照合（例: 95%CI:0.26-0.8 のような桁切り捨てを検出）
  for (const m of s.matchAll(/95\s*[%％]?\s*CI\s*[:：=]?\s*(\d+\.\d+)\s*[-–—〜～,、]\s*(\d+\.\d+)/gi)) {
    for (const rawBound of [m[1], m[2]]) {
      const v = parseFloat(rawBound);
      if (isNaN(v)) continue;
      const found = absNums.some(n => Math.abs(n - v) <= 0.011);
      if (!found) mismatches.push(`CI:${rawBound}`);
    }
  }
  return { ok: mismatches.length === 0, mismatches: Array.from(new Set(mismatches)) };
}

/**
 * P文字が脱落した不等号・等号表記（例: 「; =0.02」「、<0.001」「( = .01)」）を検出する
 * 電圧閾値（例: "(< 0.5 および < 1.5 mV)", "(< 0.5-mV)"）や物理単位付き表記は除外する
 */
export const P_DROP_RE = /(?:[;,(、，]\s*=\s*\.?\d|[;,(、，]\s*<\s*0?\.\d+(?!\s*(?:mm|cm|ms|mV|V|s|%|％|歳|年|か月|ヶ月|日|例|人|倍|kg|mg|mL|L|Hz|kV|W|J|Fr|F|μ|u|m\b|h\b|および|と|and\b|[-〜~]\s*mV)))/;

/**
 * 原文の英字遺伝子名・固有名詞トークン（例: DNMT3A, TET2, CACNA2D2, ASXL1, SCN5A 等）が
 * 訳文（abstractJa）に保持されているかを照合する
 */
export function hasMissingProperNouns(originalEn, translatedJa) {
  const en = String(originalEn || '');
  const ja = String(translatedJa || '');
  if (!en || !ja) return { ok: true, missing: [] };
  const jaUpper = ja.toUpperCase();
  const IGNORE = new Set([
    'COVID19', 'SARS2', 'NCT', 'ICD10', 'ICD9', 'CHA2DS2', 'HASBLED', 'CHADS2',
    'PHASE1', 'PHASE2', 'PHASE3', 'TYPE1', 'TYPE2', 'CLASS1', 'CLASS2', 'CLASS3',
    'HR', 'OR', 'RR', 'CI', 'SD', 'IQR', 'BMI', 'LVEF', 'AF', 'VT', 'VF', 'PVI', 'PFA', 'RF', 'RFA'
  ]);
  // 大文字英字2文字以上＋数字を含む遺伝子名・チャネル名・試験記号（例: DNMT3A, TET2, CACNA2D2, ASXL1, SCN5A）
  const tokens = new Set();
  for (const m of en.matchAll(/\b([A-Z]{2,}[0-9][A-Z0-9]{0,8})\b/g)) {
    const tok = m[1];
    if (tok.length < 4 || /^NCT\d+$/i.test(tok) || IGNORE.has(tok)) continue;
    tokens.add(tok);
  }
  const missing = [];
  for (const tok of tokens) {
    if (!jaUpper.includes(tok)) {
      missing.push(tok);
    }
  }
  return { ok: missing.length === 0, missing };
}

/**
 * 抄録全訳 (abstractJa) に文字脱落・空括弧・遺伝子名/固有名詞脱落・PMC書誌情報混入・未訳英文チャンク・語割れ・見出し誤訳・数値改変がないかを判定する
 */
export function isAbstractJaValid(abstractJa, originalAbstract = '') {
  const s = String(abstractJa || '').trim();
  if (!s || s.includes('抄録なし') || s.includes('Abstract not available')) return false;
  if (/[\u0400-\u04FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/.test(s)) return false;
  if (P_DROP_RE.test(s)) return false;
  if (/[（(]\s*[）)]/.test(s)) return false;
  if (/(\d+(?:\.\d+)?)\s*[%％]\s*対\s*\1\s*[%％]\s*[)）]?\s*[。.]\s*\d+(?:\.\d+)?\s*[%％]/.test(s)) return false;
  if (/方法と結論|直接口内抗凝固薬|原発性心房細動|大腿骨アプローチ|大腿骨群|左束|心因性評価|心臓発生インフラ|原因性脳卒中|胸部位置痛|アプレーション|アレーション|アディション|植物胃石|国際非盲検ランダム化盲検転帰評価試験|を実施した。危険因子[）)]|心臓失神|心臓性失神|心膜液貯留|第[ \u3000]*[1-4][ \u3000]*四半期|ピンタリング|PPM[ \u3000]*移植|ペースメーカ[ー]?[ \u3000]*移植|生じ得り|二大動脈心臓移植|二頭筋[ \u3000]*HT|鉛レス|全死因死(?!亡)|画面失敗|急性心筋梗塞の再(?:接続|伝導)|(?:急性)?心筋梗塞(?:ライン|双方向ブロック|ブロック)|事前興奮|予興奮|プレエキサイト|発作時収縮|副鼻腔(?:炎率|炎中|拍数|速度|停止|活性化|またはペーシング)|洞修復後|律速薬|大腿静脈切除術|非切除放射線療法|房室結節切除|心房細動切除|熱切除|再切除|切除(?:後|部位|ライン|病変|戦略|時間|範囲)|完全大位換位症|心房スイッチ操作|ファロー四視|切断型(?:プラコフィリン|バリアント|変異)|バックマン束|上大静脈を分離|地峡|ペーペング|コハト|人身売買|期外制限|受賞した|範囲可能|もたらする|引き起こする|心膜液|肺胸部|肺静脈分離|退役軍人治療|バックマンバンドル|可決的|入院生存期間|処置を複雑にする|境界線のオッズ|受信機の?動作|僧帽弁後部切除術用|神経節形成叢|マイクラ|二房性迷路手術|M型インプラント|\bmicRa\s+AV\b|超音波ガイド下下腿静脈穿刺|対象とした。含まれています。|心房祖動|低左心駆出率|無不整脈生存率|電気的不作為|超短波心電図|電気的同期不全|生後45[〜～~-]\s*90日|閉塞者の監視|ユリシーズ臨床試験政府番号|後洞洞間|洞間直線|後房洞間|[Bb]achmann\s*束|ケトリ分解|[Ａ-Ｚａ-ｚ０-９]|線形アブレーション|直線アブレーション|線状焼灼|三尖頭峡部|大動脈弁峡部|大動脈弁狭窄部|三尖頭峡|本発明者ら|不協和|境界線|体外受精|後壁分離|僧帽弁峡ワークフロー|(?<!分)界稜|大静脈尖頭峡|大動脈弁狭部|大静脈洞峡部|三尖弁輪峡部|尖頭峡|ペントスプライン|ペンタスライン|ペントスライン|終端クリスタ|終末クリスタ|終末中央部|股関節傍|パラヒスア|傍組織|優れた大静脈|車両誘発性|心室性期外拍|心拍数変動|スプラインパルス|チップパルスフィールド|ペンタスプリン|クリスタ大静脈|心臓内心エコー|心腔内心エコー|心内心エコー|クリスタ・ターミナーリス|クリスタ・ターミナルリス|僧帽弁周囲輪状心房粗動|頻すう|心房静脈モデル|大静脈三尖峡|調律帯|中程度バンド|心房性頻脈性不整脈|心房頻拍性不整脈|心房内リエントリー性頻脈|心嚢穿刺|タキ不整脈|タキアリズム|心房性頻脈|両房性頻脈|大再入性頻脈|冠状情報|正常な完了|正常に完了|筋膜心室頻拍|筋膜アブレーション|再侵入|基板リモデリング|筋膜心室経路|心室筋束|下位リード|kg\/m2?(?![²2A-Za-z])|²in|m²3|手術周囲|AVNBAの?開催|フィブリノイド血栓|増殖したPFREV|非増殖PFREV|変換失敗/.test(s)) return false;
  if (/(?:を使用してを|を対象にを|におけるをの|を評価するを|に割り付けを|\b[A-Z]\s+[A-Z]{2,}-[A-Z0-9]+\b)/.test(s)) return false;
  if (/(?:pmc-status|orcid\.org|AcademicSubjects|Published by Oxford University Press|All rights reserved\. For commercial re-use|Electronic address:|Correspondence:|Author contributions:)/i.test(s)) return false;
  if (/[\u3040-\u9faf]/.test(s) && /[A-Za-z]{4,}(?:\s+[A-Za-z]{2,}){6,}/.test(s)) return false;
  if (originalAbstract && originalAbstract.length >= 80) {
    const numCheck = validateTranslationNumbers(originalAbstract, s);
    if (!numCheck.ok) return false;
    const nounCheck = hasMissingProperNouns(originalAbstract, s);
    if (!nounCheck.ok) return false;
  }
  return true;
}

/**
 * 英語抄録の結果部分にある主要数値（P値・HR/OR・%）が要約の【結果】から欠落していないかを判定する
 */
export function hasMissingResultNumbers(summaryJa, abstract = '') {
  const s = String(summaryJa || '');
  const abs = String(abstract || '');
  if (!s || !abs || abs.length < 80) return false;
  const resMatch = s.match(/【結果】([\s\S]*?)(?=【|$)/);
  if (!resMatch) return false;
  const resJa = resMatch[1].trim();

  const enResMatch = abs.match(/\b(?:RESULTS|METHODS AND RESULTS|FINDINGS)\s*:\s*([\s\S]*?)(?=\n(?:CONCLUSIONS?|IMPLICATIONS|TRIAL REGISTRATION|REGISTRATION)\s*:|$)/i);
  const enRes = enResMatch ? enResMatch[1] : abs;

  // 【結果】が患者数・性別・年齢・施行事実のみ（例: 250人(56%男性)がSVC隔離を受けた、80.4%がPFのみでPMLを実施した）で転帰語が一切ない場合
  const isPureEnrollment = /(?:対象とな|割り付け|登録され|含まれ|属して|構成され|分類され|平均年齢|年齢中央値|男性|女性|を受けました|を受けた|を実施した)/.test(resJa) &&
    !/(?:発生率|再発|無再発|成功率|達成|死亡|出血|脳卒中|合併症|改善|低下|減少|増加|延長|短縮|有意|HR|OR|RR|[Pp]\s*[=<>≤≥]|隔離率|ブロック|完遂|有害事象|生存|有効|不整脈|洞調律|反応|異常|感度|特異度|AUC|一致|相関|予測)/.test(resJa);
  if (isPureEnrollment) return true;

  const enHasStat = /[Pp]\s*[=<>≤≥]\s*0?\.\d+|\b(?:HR|OR|RR|aHR|aOR|hazard ratio|odds ratio)\b/i.test(enRes);
  if (!enHasStat) return false;

  if (/[Pp]\s*[=<>≤≥]\s*0?\.\d+|\b(?:HR|OR|RR|aHR|aOR)\b|ハザード比|オッズ比|有意差/.test(resJa)) {
    const hasStatOrTwoNums = /[Pp]\s*[=<>≤≥]\s*0?\.\d+|\b(?:HR|OR|RR|aHR|aOR)\b|ハザード比|オッズ比/.test(resJa) || (resJa.match(/\d+(?:\.\d+)?\s*[%％]/g) || []).length >= 2;
    if (hasStatOrTwoNums) return false;
  }

  const enPctCount = (enRes.match(/\d+(?:\.\d+)?\s*%/g) || []).length;
  const jaHasKeyStat = /[Pp]\s*[=<>≤≥]\s*0?\.\d+|\b(?:HR|OR|RR|aHR|aOR)\b|\d+(?:\.\d+)?\s*[%％]/.test(resJa);
  if (enPctCount >= 2 && !jaHasKeyStat) return true;

  return false;
}

/**
 * 要約文が途中で切れておらず、語尾崩れ・英語断片・定型挿入・結果欠落・数値捏造がないかを判定
 */
export function isSummaryComplete(text, abstract = '') {
  const s = String(text || '').trim();
  if (!s || s.length < 15) return false;
  // ボイラープレート・弱いプレースホルダ
  if (/(?:対象集団および治療介入プロトコル|主要評価項目および臨床経過の観察|対象介入・評価プロトコルに基づく検証)/.test(s)) return false;
  // 末尾・行末の途切れ（…、...、助詞・読点・コロン、:。、。 等）
  if (/(?:…|\.\.\.|[:：、,]\s*[。.]?|[:：、,はをがにでと])\s*$/m.test(s)) return false;
  // 行末が英字1文字またはハイフン後の英語断片で途切れている（例: "再発性の P", "- EPStarfixed Electr"）
  if (/(?:\s[A-Za-z][。.]?$|-\s*[A-Za-z]+(?:\s+[A-Za-z]+)?[。.]?$)/m.test(s)) return false;
  // 空の括弧・引用・見出しタグ
  if (/【\s*】|「\s*」|（\s*）|\(\s*\)/.test(s)) return false;
  // 括弧・引用の閉じ忘れ
  const countChar = (ch) => (s.match(new RegExp(ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length;
  if (countChar('（') !== countChar('）') || countChar('(') !== countChar(')') || countChar('「') !== countChar('」')) return false;
  // P値記号脱落（; =0.02, ( =0.01, 、<0.001 等）
  if (/[\u0400-\u04FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/.test(s)) return false;
  if (P_DROP_RE.test(s)) return false;
  // 中央値が IQR の範囲外という不可能な数値矛盾（例: 中央値65歳[IQR 57〜61歳]）
  const iqrMatch = s.match(/中央値\s*(\d+(?:\.\d+)?)[^\d\n]{0,8}\[\s*IQR[^\d\n]*(\d+(?:\.\d+)?)\s*[〜～~\-–,、]\s*(\d+(?:\.\d+)?)/);
  if (iqrMatch) {
    const med = parseFloat(iqrMatch[1]);
    const q1 = parseFloat(iqrMatch[2]);
    const q3 = parseFloat(iqrMatch[3]);
    if (!isNaN(med) && !isNaN(q1) && !isNaN(q3) && (med < q1 || med > q3)) return false;
  }
  // 同一文の再掲・節レベル（12文字以上かつひらがな2文字以上を含む連続節）の重複チェック
  // 医学用語・試験名・評価項目名（主要評価項目、パルスフィールドアブレーション等）の自然な繰り返しは正常として除外
  const sents = s.split(/[。\n]+/).map(x => x.replace(/^【[^】]+】\s*/, '').trim()).filter(x => x.length >= 12);
  if (new Set(sents).size < sents.length) return false;
  for (const sent of sents) {
    const rep = sent.match(/([\u3040-\u9fafー]{12,})[^\n]*\1/);
    if (rep && (rep[1].match(/[ぁ-ん]/g) || []).length >= 2) return false;
  }
  // (a) 日本語外スクリプト（キリル・ハングル等）および日本語文中の非医学小文字外国語（ポルトガル語 "voz" 等）混入
  if (/[\u0400-\u04FF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/.test(s)) return false;
  const ALLOWED_LOWER_TOKENS = new Set([
    'vs', 'in', 'vitro', 'vivo', 'ex', 'de', 'novo', 'post', 'hoc', 'per', 'se', 'via',
    'mm', 'cm', 'ms', 'kg', 'mg', 'ml', 'min', 'hr', 'bpm', 'kv', 'or', 'ci', 'al', 'et',
    'to', 'of', 'and', 'the', 'for', 'with', 'on', 'at', 'by', 'as', 'is', 'an', 'no', 'if',
    'p', 'n', 'r', 'q', 'g', 's', 'h', 'd', 'y', 'm', 'w', 'a', 'b', 'c', 'i', 'ii', 'iii', 'iv', 'v'
  ]);
  const foreignMatches = s.matchAll(/[\u3040-\u9faf]\s*([a-z]{2,})\s*[\u3040-\u9faf（(]/g);
  for (const fm of foreignMatches) {
    if (!ALLOWED_LOWER_TOKENS.has(fm[1].toLowerCase())) return false;
  }
  // (b) 語尾誤り・助詞重複・見出し断片・同一語連続重複・誤訳パターン
  if (/(?:しる|りる|ありる|なりる|得り)(?=[。、.,\s\n]|$)/.test(s)) return false;
  if (/(?:をの|にに|はは|がが|でで)|(?:および|と)関連性[:：]|臨床試験登録\s*[:：]|設計、設定、および参加者\s*[:：]/.test(s)) return false;
  if (/電気的電気的|るる蔓延|るる|再帰は|再手込み|植生|誤嚥に関連|電気的絶縁|SVC\s*絶縁|重複被害後|MAUDEにお問い合わせ|抗血分戦略|安全性適正|初発例\s*\d+\s*例|PV\s*偵察|当社は|死亡事故が確認した|心因性失神|心臓性失神|心因性評価|心臓発生インフラ|原因性脳卒中|胸部位置痛|(?<![手技術術])後の胸痛|アプレーション|アプリテーション|アレーション|アディション|アプローチと薬物療法|植物胃石|第[ \u3000]*[1-4][ \u3000]*四半期|ピンタリング|PPM[ \u3000]*移植|ペースメーカ[ー]?[ \u3000]*移植|二大動脈心臓移植|二頭筋[ \u3000]*HT|鉛レス|全死因死(?!亡)|画面失敗|急性心筋梗塞の再(?:接続|伝導)|(?:急性)?心筋梗塞(?:ライン|双方向ブロック|ブロック)|事前興奮|予興奮|プレエキサイト|発作時収縮|副鼻腔(?:炎率|炎中|拍数|速度|停止|活性化|またはペーシング)|洞修復後|律速薬|大腿静脈切除術|非切除放射線療法|房室結節切除|心房細動切除|熱切除|再切除|切除(?:後|部位|ライン|病変|戦略|時間|範囲)|完全大位換位症|心房スイッチ操作|ファロー四視|切断型(?:プラコフィリン|バリアント|変異)|バックマン束|上大静脈を分離|地峡|ペーペング|コハト|人身売買|期外制限|受賞した|範囲可能|もたらする|引き起こする|心膜液|肺胸部|肺静脈分離|退役軍人治療|バックマンバンドル|可決的|入院生存期間|処置を複雑にする|境界線のオッズ|受信機の?動作|僧帽弁後部切除術用|神経節形成叢|マイクラ|二房性迷路手術|M型インプラント|\bmicRa\s+AV\b|超音波ガイド下下腿静脈穿刺|【[^】]+】[んっゃゅょァィゥェォッャュョー]|バルコンカテーテル|壁外側|非冠状動脈確|少く|心房祖動|低左心駆出率|無不整脈生存率|容積脈波調律監視|出願番号の効果|リーダレスペースメーカ|\bavir\s+VR\b|胃運動低下[^。\n]{0,10}疣贅|電気的不作為|超短波心電図|電気的同期不全|生後45[〜～~-]\s*90日|閉塞者の監視|ユリシーズ臨床試験政府番号|連続心臓磁気共鳴|直接口内抗凝固薬|二元抗血小板療法|原発性心房細動|大腿骨アプローチ|大腿骨群|左束|次のような[^。\n]{0,20}(?:提供する|示す|含む)|(?:のは|と|は)[（(]\d+(?:\.\d+)?[%％][）)]|\(P\s*\d+(?:\.\d+)?\s*(?:mm|cm|ms)\)|およそ\s*50\s*cm(?!³|3)|【方法】連続例を対象とし|後洞洞間|洞間直線|後房洞間|[Bb]achmann\s*束|ケトリ分解|[Ａ-Ｚａ-ｚ０-９]|線形アブレーション|直線アブレーション|線状焼灼|三尖頭峡部|大動脈弁峡部|大動脈弁狭窄部|三尖頭峡|本発明者ら|不協和|境界線|体外受精|後壁分離|僧帽弁峡ワークフロー|(?<!分)界稜|大静脈尖頭峡|大動脈弁狭部|大静脈洞峡部|三尖弁輪峡部|尖頭峡|ペントスプライン|ペンタスライン|ペントスライン|終端クリスタ|終末クリスタ|終末中央部|股関節傍|パラヒスア|傍組織|優れた大静脈|車両誘発性|心室性期外拍|心拍数変動|スプラインパルス|チップパルスフィールド|ペンタスプリン|クリスタ大静脈|心臓内心エコー|心腔内心エコー|心内心エコー|クリスタ・ターミナーリス|クリスタ・ターミナルリス|僧帽弁周囲輪状心房粗動|頻すう|心房静脈モデル|大静脈三尖峡|調律帯|中程度バンド|心房性頻脈性不整脈|心房頻拍性不整脈|心房内リエントリー性頻脈|心嚢穿刺|タキ不整脈|タキアリズム|心房性頻脈|両房性頻脈|大再入性頻脈|冠状情報|正常な完了|正常に完了|筋膜心室頻拍|筋膜アブレーション|再侵入|基板リモデリング|筋膜心室経路|心室筋束|下位リード|kg\/m2?(?![²2A-Za-z])|²in|m²3|手術周囲|AVNBAの?開催|フィブリノイド血栓|増殖したPFREV|非増殖PFREV|変換失敗/.test(s)) return false;
  if (/【[^】]+】(?:の|を|に|で|と|が(?!ん))(?![ぁ-ん]{0,2}[、。])/.test(s)) return false;
  // (c) 英語断片混入・英字途中切断（例: "ブランキングpe", "OBJECTI"）
  if (/\b[a-z]{2,}(?:\s+[a-z]{2,}){3,}\b/.test(s)) return false;
  if (/[ぁ-んァ-ヶ一-龥][a-z]{1,4}(?=[のはをがにでと、。\s]|$)/m.test(s)) return false;
  if (/\b(?:OBJECTI|BACKGROU|CONCLUS|METHOD|RESUL)[A-Z]{0,2}(?:\s|[。.]|$)/m.test(s)) return false;
  // 定型挿入残存
  if (/[（(]\s*(?:[^()（）\n]*?(?:[（(][^()（）\n]*[）)][^()（）\n]*)?\/)?\s*(?:症例数\s*[:：]\s*(?:[\d,]+\s*(?:例|頭|検体)?|不明)|N\s*=\s*(?:[\d,]+\s*(?:例|頭|検体)?|不明))\s*[）)]/.test(s)) return false;
  if (/[（(]\s*(?:無作為化比較試験|メタ分析|前向き研究|後ろ向き研究|観察研究|症例報告|臨床試験|基礎研究|試験プロトコル)[^()（）\n]*(?:[（(][^()（）\n]*[）)][^()（）\n]*)?\/[^()（）\n]*[）)]/.test(s)) return false;
  // 結果・結論が実質1文のみで極端に短いもの（例: タイトル言い換えのみ）
  const lines = s.split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 1 && s.length < 75) return false;
  // 構造化要約では【結果】セクション必須・かつ英語抄録の結果部分に統計数値がある場合は【結果】に数値が1つ以上必要＋主要結果数値の欠落チェック
  if (/【(?:背景|背景と目的|方法|結論)】/.test(s)) {
    const resMatch = s.match(/【結果】([\s\S]*?)(?=【|$)/);
    if (!resMatch || !resMatch[1].trim()) return false;
    const enResPart = abstract
      ? (abstract.match(/\b(?:RESULTS|METHODS AND RESULTS|FINDINGS)\s*:\s*([\s\S]*?)(?=\n(?:CONCLUSIONS?|IMPLICATIONS|TRIAL REGISTRATION|REGISTRATION)\s*:|$)/i)?.[1] || abstract)
      : '';
    const absHasResultStats = !abstract || /[Pp]\s*[=<>≤≥]\s*0?\.\d+|\d+(?:\.\d+)?\s*%|\b(?:HR|OR|RR|aHR|aOR)\b|±/.test(enResPart);
    if (absHasResultStats && !/\d/.test(resMatch[1])) return false;
    if (hasMissingResultNumbers(s, abstract)) return false;
  }
  // 英語抄録との数値整合チェック（抄録にないP値・HR/OR・%を検出）
  if (abstract && abstract.length >= 80) {
    const numCheck = validateSummaryNumbersAgainstAbstract(s, abstract);
    if (!numCheck.ok) return false;
  }
  // 名詞句だけの断片文・括弧名詞句のみ・主語のない短文・接続詞のみ・助詞始まりの文（文字数制限なしで全セクション・全サブ文をチェック）
  const NOUN_END_NO_PREDICATE_RE = /(?:を実施|を評価|を比較|を検討|を解析|を検証|を報告|を調査|を観察|を解明|を抑制|を登録|に登録|をメタ解析|ランダム化比較試験|文献的考察|で割付|前向きに比較|の研究|の解析|の検討|の評価|の比較|の解明|症例報告|系統的レビュー|シリーズ|プロトコル)$/;
  const PREDICATE_END_RE = /(?:る|た|だ|ない|ます|です|い|す|ず|う|く|ぐ|ぶ|む|ぬ)$/;
  for (const line of lines) {
    const sections = line.split(/(?=【(?:背景|背景と目的|目的|方法|方法と結論|結果|結論)】)/);
    for (const sec of sections) {
      const secBody = sec.replace(/^【[^】]+】\s*/, '').trim();
      if (!secBody) continue;
      const subSents = secBody.split(/[。]+/).map(x => x.trim()).filter(Boolean);
      for (const rawBody of subSents) {
        if (/^(?:そして|しかし|また|なお|そのため|したがって|一方で|ただし)$/.test(rawBody)) return false;
        if (/^(?:後\d+|前\d+|に|で(?!き)|を|が(?!ん)|は(?!じ)|と(?!も)|へ|より(?!高|低|多|少|長|短|早|遅)|から)/.test(rawBody)) return false;
        if (/^[（(][^）)]+[）)]$/.test(rawBody)) return false;
        if (/^患者も含めた$/.test(rawBody)) return false;
        const body = rawBody.replace(/(?:\s*[（(][^）)\n]+[）)])+$/g, '').trim();
        if (!body) return false;
        if (NOUN_END_NO_PREDICATE_RE.test(body)) return false;
        if (!PREDICATE_END_RE.test(body)) return false;
      }
    }
  }
  return true;
}

/**
 * isSummaryComplete 不合格時の主要理由を特定してログ用に返す（合格なら null）
 */
export function getSummaryGuardFailureReason(text, abstract = '') {
  if (isSummaryComplete(text, abstract)) return null;
  const s = String(text || '').trim();
  if (!s || s.length < 15) return 'too-short';
  if (P_DROP_RE.test(s)) return 'missing-p-symbol';
  if (/【(?:背景|背景と目的|方法|結論)】/.test(s)) {
    const resMatch = s.match(/【結果】([\s\S]*?)(?=【|$)/);
    if (!resMatch || !resMatch[1].trim()) return 'missing-results-section';
    if ((!abstract || /\d/.test(abstract)) && !/\d/.test(resMatch[1])) return 'results-no-digits';
    if (hasMissingResultNumbers(s, abstract)) return 'results-missing-outcome-numbers';
  }
  if (abstract && abstract.length >= 80) {
    const numCheck = validateSummaryNumbersAgainstAbstract(s, abstract);
    if (!numCheck.ok) return `numeric-hallucination:${numCheck.mismatches.join(',')}`;
  }
  if (/(?:…|\.\.\.|[:：、,]\s*[。.]?|[:：、,はをがにでと])\s*$/m.test(s)) return 'truncated-end';
  if (/[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/.test(s)) return 'hangul';
  if (/[\u0400-\u04FF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/.test(s)) return 'predicate-or-language-guard:foreign-script';
  if (/(?:です|ます|でした|ました)[。.\s\n]?/.test(s)) return 'predicate-or-language-guard:polite-form';
  if (/(?:をの|にに|はは|がが|をを|でで)/.test(s)) return 'predicate-or-language-guard:particle-dup';
  if (/\d+(?:人|例)の患者/.test(s)) return 'predicate-or-language-guard:patient-unit-mismatch';
  return 'predicate-or-language-guard:predicate-or-structure';
}

/**
 * 英語抄録の変更や既存abstractJaの欠陥（文字脱落・PMC書誌情報混入・未訳英文）に基づき
 * abstractJaを無効化して再翻訳すべきかを判定する
 */
export function shouldInvalidateAbstractJa(cachedPaper, currentAbstract) {
  if (!cachedPaper || !cachedPaper.abstractJa) return true;
  if (!isAbstractJaValid(cachedPaper.abstractJa, currentAbstract)) return true;
  const prevAbs = String(cachedPaper.abstract || '').trim();
  const curAbs = String(currentAbstract || '').trim();
  if (prevAbs && curAbs && prevAbs !== curAbs) return true;
  return false;
}

/**
 * 論文リストに対してタイトル翻訳・要約・抄録全訳を一括適用 (キャッシュで爆速化)
 */
/**
 * 再クリーニングの冪等性を保証する: 元の要約がガード合格で、cleanSummaryArtifacts後に
 * ガード不合格へ悪化した場合は元の要約を保持する（42836743の "36例 vs 35例" 破壊等の再発防止）。
 */
export function cleanSummaryIdempotently(summaryJa, englishAbstract = '') {
  const raw = String(summaryJa || '').trim();
  if (!raw) return '';
  const cleaned = cleanSummaryArtifacts(raw);
  const rawPass = !getSummaryGuardFailureReason(raw, englishAbstract);
  const cleanedPass = !getSummaryGuardFailureReason(cleaned, englishAbstract);
  if (rawPass && !cleanedPass) {
    return raw;
  }
  return cleaned;
}

/**
 * 日本語テキスト中のカンマ区切り・空白区切り大数値および「万・億」換算表記を
 * 連続数字へ正規化した比較用テキストを返す（例: 74万5,041 → 745041, 2 166 795 → 2166795）。
 */
export function normalizeJapaneseNumbersForComparison(text) {
  let s = String(text || '')
    .replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/，/g, ',');

  // 億＋万複合・万＋端数（例: 2億3,000万, 74万5,041, 216万6,795, 1.5万）を連続数字へ展開
  s = s.replace(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*億(?:\s*(\d+(?:,\d{3})*(?:\.\d+)?)\s*万)?(?:\s*(\d+(?:,\d{3})*))?/g, (_, oku, man, rest) => {
    const val = Math.round(
      parseFloat(oku.replace(/,/g, '')) * 1e8 +
      (man ? parseFloat(man.replace(/,/g, '')) * 1e4 : 0) +
      (rest ? parseInt(rest.replace(/,/g, ''), 10) : 0)
    );
    return String(val);
  });
  s = s.replace(/(\d+(?:,\d{3})*(?:\.\d+)?)\s*万(?:\s*(\d+(?:,\d{3})*))?/g, (_, man, rest) => {
    const val = Math.round(
      parseFloat(man.replace(/,/g, '')) * 1e4 +
      (rest ? parseInt(rest.replace(/,/g, ''), 10) : 0)
    );
    return String(val);
  });

  // 空白区切り大数値（例: 2 166 795, 627 919）を単一連続数字へ正規化
  s = s.replace(/\b\d{1,3}(?:[ \u00A0]\d{3})+\b/g, (m) => m.replace(/[ \u00A0]/g, ''));
  // カンマ区切り大数値（例: 35,886, 2,166,795）を単一連続数字へ正規化
  s = s.replace(/\b\d{1,3}(?:,\d{3})+\b/g, (m) => m.replace(/,/g, ''));
  return s;
}

/**
 * テキスト中の大数値（空白区切り・カンマ区切り・4桁以上連続数値、西暦19xx/20xxおよびNCT番号除外）を
 * 正規化済み単一トークン集合として抽出する。
 */
export function extractLargeNumbersFromText(text) {
  const raw = String(text || '').replace(/\bNCT\d+\b/gi, '');
  const found = new Set();
  for (const m of raw.matchAll(/\b(\d{1,3}(?:[ \u00A0]\d{3})+)\b/g)) {
    found.add(m[1].replace(/[ \u00A0]/g, ''));
  }
  for (const m of raw.matchAll(/\b(\d{1,3}(?:,\d{3})+)\b/g)) {
    found.add(m[1].replace(/,/g, ''));
  }
  const stripped = raw.replace(/\b\d{1,3}(?:[ ,\u00A0]\d{3})+\b/g, ' ');
  for (const m of stripped.matchAll(/\b(\d{4,})\b/g)) {
    const num = m[1];
    if (/^(?:19|20)\d{2}$/.test(num)) continue;
    found.add(num);
  }
  return Array.from(found);
}

/**
 * 英語抄録の大数値（空白区切り・カンマ区切り・4桁以上）が、日本語訳に連続形または万・億換算で
 * 正しく保持されているかを検証し、欠落または分断（例: 42517218 の 2 166 ... 795）している数値を返す。
 */
export function findMissingOrSplitLargeNumbers(englishAbstract, translatedJa) {
  const enLarge = extractLargeNumbersFromText(englishAbstract);
  if (enLarge.length === 0) return [];
  const normJa = normalizeJapaneseNumbersForComparison(translatedJa);
  const missing = [];
  for (const num of enLarge) {
    const re = new RegExp(`(?<!\\d)${num}(?!\\d)`);
    if (!re.test(normJa)) {
      missing.push(num);
    }
  }
  return missing;
}

const FOREIGN_SCRIPT_RE = /[\u0400-\u04FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]/;
const FOREIGN_SCRIPT_GLOBAL_RE = /[\u0400-\u04FF\uAC00-\uD7AF\u0600-\u06FF\u0900-\u097F\u0E00-\u0E7F]+/g;
const ABSTRACT_JP_SPACE_TEST_RE = /(?<=[、。：；，）]) +| +(?=[、。：；，（）])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[A-Za-z0-9(（])|(?<=[A-Za-z0-9)）]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])|(?<=[\u3040-\u30ff\u4e00-\u9fafー]) +(?=[\u3040-\u30ff\u4e00-\u9fafー])/;
const ABSTRACT_JP_SPACE_GLOBAL_RE = new RegExp(ABSTRACT_JP_SPACE_TEST_RE.source, 'g');

const CANONICAL_ABSTRACT_PHRASES = Array.from(new Set([
  ...MEDICAL_TERM_FIXES
    .map(([, rep]) => (typeof rep === 'string' && !rep.includes('$') && rep.length >= 3 ? rep : ''))
    .filter(Boolean),
  '僧帽弁峡部（MI）ライン',
  '僧帽弁峡部（MI）双方向ブロック',
  '僧帽弁峡部（MI）ブロック',
  '肺静脈隔離',
  '神経節叢',
  '三尖弁峡部',
  '前興奮を伴う心房細動',
  '前興奮',
  '鳩胸（pectus carinatum）',
  'VA（心室性不整脈）',
  'Medtronic Micra AV',
  '国家検視情報システム',
  '再上昇した',
  '左房受動的剛性定数'
]));

/**
 * テキスト中の全数値トークン（大小問わず、カンマ・空白・万・億正規化後、西暦19xx/20xxおよびNCT番号除外）を抽出する。
 */
export function extractAllNumericTokens(text) {
  const stripped = String(text || '').replace(/\bNCT\d+\b/gi, '');
  const norm = normalizeJapaneseNumbersForComparison(stripped);
  const found = new Set();
  for (const m of norm.matchAll(/\d+(?:\.\d+)?/g)) {
    const tok = m[0];
    if (/^(?:19|20)\d{2}$/.test(tok)) continue;
    found.add(tok);
  }
  return Array.from(found);
}

/**
 * abstractJa（新規生成・再翻訳）の採用前決定的後処理。
 * 医療用語統一（単一ソース normalizeMedicalTerms 再利用）、外国語スクリプト除去、
 * 日本語文字間・句読点周りスペース除去、単一ソース unifyPatientCountUnits による人/例統一、
 * 空白区切り大数値および1万以上（5桁以上）のカンマ表記整形を適用する。
 */
export function postProcessAbstractJa(text) {
  if (!text) return '';
  let s = cleanSummaryArtifacts(String(text), { preserveInlineSampleParens: true });
  s = normalizeMedicalTerms(s);
  s = s.replace(/ペнтаスライン/g, 'ペンタスプライン');
  s = s.replace(FOREIGN_SCRIPT_GLOBAL_RE, '');
  s = unifyPatientCountUnits(s);
  s = s.replace(ABSTRACT_JP_SPACE_GLOBAL_RE, '');
  // 空白区切り大数値（例: 2 166 795）をカンマ表記へ整形
  s = s.replace(/\b(\d{1,3}(?:[ \u00A0]\d{3})+)\b/g, (m) => m.replace(/[ \u00A0]/g, ','));
  // 1万以上（5桁以上）の純整数をカンマ表記へ整形（NCT番号・小数・URL/DOI断片は除外）
  s = s.replace(/(?<![A-Za-z0-9.,/\\-])(\d{5,})(?![A-Za-z0-9.,/\\-])/g, (m) => Number(m).toLocaleString('en-US'));
  return s;
}

/**
 * abstractJa再翻訳結果が既存訳より劣化していないか検証する。
 * 比較前に新訳へ postProcessAbstractJa を適用し、以下のいずれかに該当する場合は既存訳を保持する:
 * - 旧訳にない外国語スクリプト（生新訳含む）・「人の患者」・日本語間スペースの混入
 * - 数値欠落の悪化、大数値（空白区切り/カンマ区切り/4桁以上、万・億換算正規化対応）の欠落・分断
 * - 旧訳にカンマ表記で実在する大数値（例: 35,886）のカンマ表記喪失
 * - 旧訳に実在する正規用語フレーズ（MEDICAL_TERM_FIXES正規形等、例: 僧帽弁峡部（MI）ライン）の喪失
 * - 比較・閾値フレーズ（例: 6.7%対16.3%, 25 kg/m²超）の欠落
 */
export function selectBestAbstractJa(englishAbstract, oldAbstractJa, newAbstractJa, options = {}) {
  const pmidTag = options?.pmid ? `PMID ${options.pmid}` : 'PMID unknown';
  const cleanedOld = cleanSummaryArtifacts(oldAbstractJa || '', { preserveInlineSampleParens: true });
  const hasUsableOld = Boolean(cleanedOld) && !/抄録なし|抄録準備中/.test(cleanedOld);
  const rawNew = String(newAbstractJa || '');
  const processedNew = postProcessAbstractJa(rawNew);

  // 単一ソース hasMissingProperNouns（Phase 19テストと同一関数）で固有名詞欠落を照合する
  if (processedNew && englishAbstract) {
    const newNounCheck = hasMissingProperNouns(englishAbstract, processedNew);
    if (!newNounCheck.ok) {
      const missingList = newNounCheck.missing.join(',');
      if (hasUsableOld) {
        const oldNounCheck = hasMissingProperNouns(englishAbstract, cleanedOld);
        if (oldNounCheck.ok || newNounCheck.missing.length >= oldNounCheck.missing.length) {
          console.warn(`[Summarizer] ⚠️ abstractJa固有名詞欠落により旧訳維持: ${pmidTag} [理由: proper-noun-missing:${missingList}]`);
          return cleanedOld;
        }
      } else {
        console.warn(`[Summarizer] ⚠️ abstractJa固有名詞欠落により保留（次回再生成）: ${pmidTag} [理由: proper-noun-missing:${missingList}]`);
        return '';
      }
    }
    if (/[（(]\s*[）)]/.test(processedNew)) {
      if (hasUsableOld && !/[（(]\s*[）)]/.test(cleanedOld)) {
        console.warn(`[Summarizer] ⚠️ abstractJa空括弧混入により旧訳維持: ${pmidTag} [理由: empty-parens]`);
        return cleanedOld;
      }
      if (!hasUsableOld) {
        console.warn(`[Summarizer] ⚠️ abstractJa空括弧混入により保留（次回再生成）: ${pmidTag} [理由: empty-parens]`);
        return '';
      }
    }
  }

  if (!hasUsableOld) return processedNew;
  if (!processedNew) return cleanedOld;

  // 旧訳にない外国語スクリプト（生の新訳に混入していた場合を含む）を遮断
  if (!FOREIGN_SCRIPT_RE.test(cleanedOld) && (FOREIGN_SCRIPT_RE.test(rawNew) || FOREIGN_SCRIPT_RE.test(processedNew))) {
    return cleanedOld;
  }

  // 旧訳にない「人の患者」「例の患者」または日本語文字間スペースが後処理後も残る場合は旧訳を保持
  if (!/\d[\d,]*(?:人|名|例)の患者/.test(cleanedOld) && /\d[\d,]*(?:人|名|例)の患者/.test(processedNew)) {
    return cleanedOld;
  }
  if (!ABSTRACT_JP_SPACE_TEST_RE.test(cleanedOld) && ABSTRACT_JP_SPACE_TEST_RE.test(processedNew)) {
    return cleanedOld;
  }

  const oldCheck = validateTranslationNumbers(englishAbstract, cleanedOld);
  const newCheck = validateTranslationNumbers(englishAbstract, processedNew);
  if (newCheck.missing.length > oldCheck.missing.length) {
    return cleanedOld;
  }

  // 原文の全数値トークン（小数値・小さい整数も含む、万/億・カンマ/空白正規化対応）について、
  // 旧訳より欠落が増える場合、または旧訳で正しく保持されていた数値トークンが新訳で失われた場合は旧訳を保持
  const enAllTokens = extractAllNumericTokens(englishAbstract);
  if (enAllTokens.length > 0) {
    const oldAllTokens = new Set(extractAllNumericTokens(cleanedOld));
    const newAllTokens = new Set(extractAllNumericTokens(processedNew));
    const oldMissingTokens = enAllTokens.filter(t => !oldAllTokens.has(t));
    const newMissingTokens = enAllTokens.filter(t => !newAllTokens.has(t));
    if (newMissingTokens.length > oldMissingTokens.length) {
      return cleanedOld;
    }
    for (const tok of enAllTokens) {
      if (oldAllTokens.has(tok) && !newAllTokens.has(tok)) {
        return cleanedOld;
      }
    }
  }

  // 原文の大数値（空白区切り 2 166 795 等を含む）の欠落・分断が新訳で悪化した場合は旧訳を保持
  const oldSplitMissing = findMissingOrSplitLargeNumbers(englishAbstract, cleanedOld);
  const newSplitMissing = findMissingOrSplitLargeNumbers(englishAbstract, processedNew);
  if (newSplitMissing.length > oldSplitMissing.length) {
    return cleanedOld;
  }

  // 旧訳に含まれる大数値（空白区切り・カンマ区切り・4桁以上、万・億換算正規化対応）が新訳で欠落・分断した場合は旧訳を保持
  const oldLargeNums = extractLargeNumbersFromText(cleanedOld);
  const normNew = normalizeJapaneseNumbersForComparison(processedNew);
  for (const plain of oldLargeNums) {
    const re = new RegExp(`(?<!\\d)${plain}(?!\\d)`);
    if (!re.test(normNew)) {
      return cleanedOld;
    }
  }

  // 旧訳にカンマ表記で実在する大数値（例: 35,886）は、新訳でもカンマ表記のまま保持されることを必須とする
  const oldCommaNums = Array.from(new Set(cleanedOld.match(/\b\d{1,3}(?:,\d{3})+\b/g) || []));
  for (const commaNum of oldCommaNums) {
    if (!processedNew.includes(commaNum)) {
      return cleanedOld;
    }
  }

  // 旧訳に含まれる正規用語フレーズ（MEDICAL_TERM_FIXES正規形等）が新訳で失われていれば旧訳を保持
  for (const phrase of CANONICAL_ABSTRACT_PHRASES) {
    if (cleanedOld.includes(phrase) && !processedNew.includes(phrase)) {
      return cleanedOld;
    }
  }

  // 旧訳に含まれる比較表記（X%対Y%）や閾値単位表記（N kg/m²超）が新訳で欠落した場合は旧訳を保持
  const protectedPhrases = [
    ...(cleanedOld.match(/\d+(?:\.\d+)?%対\d+(?:\.\d+)?%/g) || []),
    ...(cleanedOld.match(/\d+(?:\.\d+)?\s*kg\/m²超/g) || [])
  ];
  for (const phrase of protectedPhrases) {
    if (!processedNew.includes(phrase)) {
      return cleanedOld;
    }
  }
  return processedNew;
}

/**
 * 数値欠落・分断のある abstractJa を lite プールで優先再翻訳する（枠枯渇時は従来の translateAbstractFull へフォールバック）
 */
async function translateAbstractWithLiteOrFallback(abstract, budgetManager = sharedBudgetManager) {
  if (genAI && !budgetManager.isPoolExhausted('lite')) {
    const prompt = `あなたは循環器内科・不整脈の専門翻訳者です。
以下の英語抄録を正確かつ自然な日本語（常体：〜である/〜した）へ全訳してください。
【厳守ルール】
- 見出しは【背景】【方法】【結果】【結論】（Background and aimsは【背景と目的】、Methods and resultsは【方法と結果】）で区切ること。
- 原文のすべての数値（症例数・空白区切り大数値例: 2 166 795 → 2,166,795・%・P値・HR/OR・95% CI・単位）を1つも省略・分断せず正確に保持すること。
- 訳文のみを出力すること。

${abstract}`;
    const res = await generateWithModelPool({
      prompt,
      allowPrimary: false,
      allowLite: true,
      budgetManager
    });
    if (res.ok && /[\u3040-\u30ff\u4e00-\u9faf]/.test(res.text)) {
      const firstPass = postProcessAbstractJa(res.text);
      const nounCheck = hasMissingProperNouns(abstract, firstPass);
      if (nounCheck.ok) return firstPass;
      // 固有名詞欠落を検出した場合は欠落トークンを明示して1回のみ再翻訳を試みる
      if (!budgetManager.isPoolExhausted('lite')) {
        const retryPrompt = `${prompt}\n\n【重要修正指示】以下の英字固有名詞・遺伝子名・略語が訳文から欠落していたため、必ず原文どおりの綴りで訳文に含めること: ${nounCheck.missing.join(', ')}`;
        const retryRes = await generateWithModelPool({
          prompt: retryPrompt,
          allowPrimary: false,
          allowLite: true,
          budgetManager
        });
        if (retryRes.ok && /[\u3040-\u30ff\u4e00-\u9faf]/.test(retryRes.text)) {
          const secondPass = postProcessAbstractJa(retryRes.text);
          if (hasMissingProperNouns(abstract, secondPass).missing.length <= nounCheck.missing.length) {
            return secondPass;
          }
        }
      }
      return firstPass;
    }
  }
  return postProcessAbstractJa(await translateAbstractFull(abstract));
}

export async function summarizePapers(papers, existingJsonPath = 'public/papers.json') {
  console.log(`[Summarizer] ${papers.length}件の論文の日本語タイトル翻訳・4行要約・抄録全訳を開始します...`);
  sharedBudgetManager.load();
  await verifyGeminiModelPoolIds(sharedBudgetManager);

  // 既存の要約データがあれば読み込んで再利用（高速キャッシュ）
  const cachedPaperMap = new Map();
  if (fs.existsSync(existingJsonPath)) {
    try {
      const prevData = JSON.parse(fs.readFileSync(existingJsonPath, 'utf-8'));
      if (prevData && Array.isArray(prevData.papers)) {
        prevData.papers.forEach(p => {
          if (p.pmid && (p.titleJa || p.summaryJa || p.abstractJa)) {
            cachedPaperMap.set(String(p.pmid), p);
          }
        });
        console.log(`[Summarizer] 既存のキャッシュから ${cachedPaperMap.size}件の論文データを読み込みました。`);
      }
    } catch {}
  }

  const MAX_REGEN_PER_RUN = parseInt(process.env.MAX_REGEN_PER_RUN || '80', 10);
  const MAX_LITE_BONUS_PER_RUN = parseInt(process.env.MAX_LITE_BONUS_PER_RUN || '60', 10);
  const MAX_GUARD_RETRIES = 3;
  const CURRENT_GUARD_VERSION = 22;
  const FAILED_AUTO_RESET_MS = 14 * 24 * 60 * 60 * 1000;
  const pendingCandidates = [];
  const fallbackUpgradeCandidates = [];
  let retranslatedAbstractCount = 0;
  let autoRecoveredFailedCount = 0;

  for (let i = 0; i < papers.length; i++) {
    const paper = papers[i];
    const pmidStr = String(paper.pmid);
    const cached = cachedPaperMap.get(pmidStr);
    const prevRetry = cached?.summaryRetryCount || 0;
    const hasSplitLargeNum = Boolean(cached?.abstractJa) && findMissingOrSplitLargeNumbers(paper.abstract, cached.abstractJa).length > 0;
    const needRetranslateAbs = hasPaperAbstract(paper) && (shouldInvalidateAbstractJa(cached, paper.abstract) || hasSplitLargeNum);

    // キャッシュに既存の要約がある場合（テンプレダミー以外）は冪等クリーニングで保護しつつ再利用
    if (cached && cached.titleJa && cached.summaryJa && cached.abstractJa) {
      const cleanedCached = cleanSummaryIdempotently(cached.summaryJa, paper.abstract);
      const isTemplateDummy = (
        cleanedCached.includes('PubMed抄録未掲載') ||
        cleanedCached.includes('詳細数値はPubMed原文を参照') ||
        cleanedCached.includes('検証結果は原文を参照') ||
        cleanedCached.includes('関連プロトコル')
      );
      if (!isTemplateDummy && cleanedCached.trim().length > 0) {
        const guardFailReason = getSummaryGuardFailureReason(cleanedCached, paper.abstract);
        paper.titleJa = isTitleComplete(cached.titleJa)
          ? sanitizeTranslatedTitle(cached.titleJa)
          : sanitizeTranslatedTitle(await translateTitle(paper.title));
        paper.summaryJa = cleanedCached;
        paper.summaryStatus = 'ok';
        paper.summaryQuality = cached.summaryQuality || 'primary';
        if (cached.summaryModel) paper.summaryModel = cached.summaryModel;
        if (needRetranslateAbs) {
          const freshAbs = await translateAbstractWithLiteOrFallback(paper.abstract, sharedBudgetManager);
          paper.abstractJa = selectBestAbstractJa(paper.abstract, cached.abstractJa, freshAbs, { pmid: pmidStr });
          retranslatedAbstractCount++;
        } else {
          paper.abstractJa = cleanSummaryArtifacts(cached.abstractJa, { preserveInlineSampleParens: true });
        }
        if (guardFailReason) {
          console.warn(`[Summarizer] ⚠️ キャッシュ要約ガード不適合検出: PMID ${pmidStr} (${guardFailReason}) — 昇格最優先キューへ登録`);
          fallbackUpgradeCandidates.unshift(paper);
        } else if (paper.summaryQuality === 'fallback') {
          fallbackUpgradeCandidates.push(paper);
        }
        continue;
      }
    }

    // タイトル翻訳・抄録全訳はキャッシュがあれば再利用
    paper.titleJa = (cached && isTitleComplete(cached.titleJa))
      ? sanitizeTranslatedTitle(cached.titleJa)
      : sanitizeTranslatedTitle(await translateTitle(paper.title));

    if (!hasPaperAbstract(paper)) {
      paper.summaryJa = '';
      paper.summaryStatus = 'pending';
      paper.abstractJa = (paper.abstract && paper.abstract.includes('抄録準備中'))
        ? '抄録準備中 (Crossref先行公開)'
        : 'PubMedに抄録が掲載されていません。リンク先の原文サイトを参照してください。';
      continue;
    }

    if (needRetranslateAbs) {
      const freshAbs = await translateAbstractWithLiteOrFallback(paper.abstract, sharedBudgetManager);
      paper.abstractJa = selectBestAbstractJa(paper.abstract, cached?.abstractJa, freshAbs, { pmid: pmidStr });
      retranslatedAbstractCount++;
    } else {
      paper.abstractJa = cleanSummaryArtifacts(cached.abstractJa, { preserveInlineSampleParens: true });
    }

    // ガード不合格が上限回数に達したものは無限再試行せず確定（ただしガード/モデル更新または14日経過で自動pending復帰）
    if (cached?.summaryStatus === 'failed' || prevRetry >= MAX_GUARD_RETRIES) {
      const failedAtMs = cached?.summaryFailedAt ? Date.parse(cached.summaryFailedAt) : 0;
      const shouldAutoRecover =
        (cached?.summaryGuardVersion || 0) < CURRENT_GUARD_VERSION ||
        (failedAtMs > 0 && (Date.now() - failedAtMs) >= FAILED_AUTO_RESET_MS);
      if (shouldAutoRecover) {
        paper.summaryJa = '';
        paper.summaryStatus = 'pending';
        paper.summaryRetryCount = 0;
        paper.summaryFailReason = cached?.summaryFailReason || '';
        paper.summaryGuardVersion = CURRENT_GUARD_VERSION;
        autoRecoveredFailedCount++;
        pendingCandidates.push(paper);
        continue;
      }
      paper.summaryJa = '';
      paper.summaryStatus = 'failed';
      paper.summaryRetryCount = prevRetry;
      paper.summaryFailReason = cached?.summaryFailReason || 'guard-failed-max-retries';
      paper.summaryFailedAt = cached?.summaryFailedAt || new Date().toISOString();
      paper.summaryGuardVersion = cached?.summaryGuardVersion || CURRENT_GUARD_VERSION;
      continue;
    }

    paper.summaryJa = '';
    paper.summaryStatus = 'pending';
    paper.summaryRetryCount = prevRetry;
    pendingCandidates.push(paper);
  }

  // liteプール残枠に応じて pending 消化枠を拡張（80 + 最大60 = 最大140件、残枠を超えない）
  const effectiveMaxRegen = computeEffectiveBatchCap(
    MAX_REGEN_PER_RUN,
    sharedBudgetManager.getPoolRemainingQuota('lite'),
    MAX_LITE_BONUS_PER_RUN
  );
  const { batchQueue, tierOf } = buildSummarizationBatchQueue(pendingCandidates, fallbackUpgradeCandidates, effectiveMaxRegen);
  console.log(`[Summarizer] バッチ枠: base=${MAX_REGEN_PER_RUN}, effective=${effectiveMaxRegen} (primary残=${sharedBudgetManager.getPoolRemainingQuota('primary')}, lite残=${sharedBudgetManager.getPoolRemainingQuota('lite')})`);

  const parseDateMs = (d) => {
    const t = Date.parse(String(d || '').replace(/-/g, ' '));
    return isNaN(t) ? 0 : t;
  };

  const tierStats = { newest: 0, middle: 0, oldest: 0, 'fallback-upgrade': 0 };
  const generatedByModel = {};
  const newPrimarySamplePmids = [];
  let processedCount = 0;
  let successCount = 0;
  let apiErrorCount = 0;
  let guardFailCount = 0;
  let consecutiveApiErrors = 0;
  let fallbackUpgradedCount = 0;
  let fallbackSkippedDueToQuota = 0;

  for (const paper of batchQueue) {
    if (consecutiveApiErrors >= 5) {
      console.warn('[Summarizer] Gemini APIエラーが連続5件発生したため今回の再生成を中断します（次回再試行）。');
      break;
    }

    const tier = tierOf.get(String(paper.pmid)) || 'newest';
    const isFallbackUpgrade = tier === 'fallback-upgrade';
    if (isFallbackUpgrade && sharedBudgetManager.isPoolExhausted('primary')) {
      fallbackSkippedDueToQuota++;
      continue;
    }

    processedCount++;
    const prevFallbackSummary = isFallbackUpgrade ? paper.summaryJa : '';
    const prevFallbackQuality = isFallbackUpgrade ? (paper.summaryQuality || 'fallback') : 'fallback';
    const prevFallbackModel = isFallbackUpgrade ? (paper.summaryModel || '') : '';
    tierStats[tier] = (tierStats[tier] || 0) + 1;
    console.log(`[Summarizer] (${processedCount}/${batchQueue.length}) [${tier}] 🤖 要約生成: PMID ${paper.pmid} (${paper.pubDate}) - ${paper.title.slice(0, 40)}...`);

    const rawSummary = await summarizeAbstract(
      paper.title,
      paper.abstract,
      paper.studyTypeLabel,
      paper.sampleSize,
      paper.summaryFailReason || '',
      { allowLite: !isFallbackUpgrade, budgetManager: sharedBudgetManager }
    );
    const meta = getLastSummarizeMeta();
    const isFallbackTruncated = !rawSummary || /(?:…|\.\.\.)(?:\s|$)/m.test(rawSummary) || /対象集団および治療介入プロトコル/.test(rawSummary);
    if (!rawSummary || isFallbackTruncated) {
      apiErrorCount++;
      consecutiveApiErrors++;
      if (isFallbackUpgrade && prevFallbackSummary) {
        paper.summaryJa = prevFallbackSummary;
        paper.summaryStatus = 'ok';
        paper.summaryQuality = prevFallbackQuality;
        if (prevFallbackModel) paper.summaryModel = prevFallbackModel;
      } else {
        paper.summaryJa = '';
        paper.summaryStatus = 'pending';
        paper.summaryFailReason = 'api-error-or-fallback';
      }
      console.warn(`[Summarizer] ❌ API失敗/全プール枯渇 (次回再試行): PMID ${paper.pmid}`);
      await new Promise(r => setTimeout(r, 300));
      continue;
    }

    consecutiveApiErrors = 0;
    const cleanedSummary = cleanSummaryArtifacts(rawSummary);
    const guardFailReason = getSummaryGuardFailureReason(cleanedSummary, paper.abstract);
    if (!guardFailReason) {
      if (isFallbackUpgrade && meta.tier !== 'primary') {
        // primary成功時のみ昇格する
        paper.summaryJa = prevFallbackSummary || cleanedSummary;
        paper.summaryStatus = 'ok';
        paper.summaryQuality = prevFallbackQuality;
        if (prevFallbackModel) paper.summaryModel = prevFallbackModel;
      } else {
        paper.summaryJa = cleanedSummary;
        paper.summaryStatus = 'ok';
        paper.summaryQuality = meta.tier === 'primary' ? 'primary' : 'fallback';
        paper.summaryModel = meta.modelId || '';
        paper.summaryFailReason = '';
        successCount++;
        generatedByModel[meta.modelId || 'unknown'] = (generatedByModel[meta.modelId || 'unknown'] || 0) + 1;
        if (meta.tier === 'primary' && meta.modelId && meta.modelId !== 'gemini-3.8-flash') {
          newPrimarySamplePmids.push(`${paper.pmid}(${meta.modelId})`);
        }
        if (isFallbackUpgrade && paper.summaryQuality === 'primary') {
          fallbackUpgradedCount++;
        }
      }
    } else if (lastSummarizeHadApiError) {
      // Gemini 429/503発生後のlite生成でガード不合格になった場合は retry 予算を消費しない
      apiErrorCount++;
      if (isFallbackUpgrade && prevFallbackSummary) {
        paper.summaryJa = prevFallbackSummary;
        paper.summaryStatus = 'ok';
        paper.summaryQuality = prevFallbackQuality;
        if (prevFallbackModel) paper.summaryModel = prevFallbackModel;
      } else {
        paper.summaryJa = '';
        paper.summaryStatus = 'pending';
        paper.summaryFailReason = `api-degraded-guard-failed:${guardFailReason}`;
      }
      console.warn(`[Summarizer] ⚠️ ガード不合格により保留 (lite生成・retry未消費・次回再試行): PMID ${paper.pmid} [理由: ${guardFailReason}, model=${meta.modelId || 'none'}]`);
    } else if (isFallbackUpgrade && prevFallbackSummary) {
      // アップグレード試行でガード不合格でも既存要約は維持
      guardFailCount++;
      paper.summaryJa = prevFallbackSummary;
      paper.summaryStatus = 'ok';
      paper.summaryQuality = prevFallbackQuality;
      if (prevFallbackModel) paper.summaryModel = prevFallbackModel;
      console.warn(`[Summarizer] ⚠️ fallbackアップグレード不合格（既存要約維持）: PMID ${paper.pmid} (${guardFailReason})`);
    } else {
      guardFailCount++;
      paper.summaryRetryCount = (paper.summaryRetryCount || 0) + 1;
      paper.summaryJa = '';
      if (paper.summaryRetryCount >= MAX_GUARD_RETRIES) {
        paper.summaryStatus = 'failed';
        paper.summaryFailReason = `guard-failed-max-retries:${guardFailReason}`;
        paper.summaryFailedAt = new Date().toISOString();
        paper.summaryGuardVersion = CURRENT_GUARD_VERSION;
        console.warn(`[Summarizer] ⛔ ガード不合格上限 (${MAX_GUARD_RETRIES}回) により要約未生成確定: PMID ${paper.pmid} (${guardFailReason})`);
      } else {
        paper.summaryStatus = 'pending';
        paper.summaryFailReason = `guard-failed:${guardFailReason}`;
        console.warn(`[Summarizer] ⚠️ ガード不合格 (${paper.summaryRetryCount}/${MAX_GUARD_RETRIES}回目・次回再試行): PMID ${paper.pmid} (${guardFailReason})`);
      }
    }

    await new Promise(r => setTimeout(r, 500));
  }

  const budgetReport = sharedBudgetManager.getSummaryReport();
  console.log(`[ModelPool] クォータ状況 (PT日=${budgetReport.quotaDate}):`, JSON.stringify(budgetReport.models));
  console.log(`[ModelPool] 生成内訳 (モデル別): ${JSON.stringify(generatedByModel)}${newPrimarySamplePmids.length > 0 ? ` | 新規primary抽出確認対象: ${newPrimarySamplePmids.join(', ')}` : ''}`);

  const remainingPendingList = papers.filter((p) => {
    return hasPaperAbstract(p) && p.summaryStatus === 'pending' && !(p.summaryJa || '').trim();
  });
  const remainingPendingWithAbs = remainingPendingList.length;
  const abstractJaNumMismatchCount = papers.filter((p) => {
    return hasPaperAbstract(p) && !validateTranslationNumbers(p.abstract, p.abstractJa).ok;
  }).length;
  const oldestRemainingDate = remainingPendingList.length > 0
    ? [...remainingPendingList].sort((a, b) => parseDateMs(a.pubDate) - parseDateMs(b.pubDate))[0].pubDate
    : 'none';
  const successRatePct = processedCount > 0 ? ((successCount / processedCount) * 100).toFixed(1) : '0.0';

  const fallbackQualityCount = papers.filter((p) => p.summaryStatus === 'ok' && p.summaryQuality === 'fallback').length;
  console.log(`[Summarizer] 要約サマリー: 処理=${processedCount}件 (層別: newest=${tierStats.newest}, middle=${tierStats.middle}, oldest=${tierStats.oldest}, fallback-upgrade=${tierStats['fallback-upgrade'] || 0}), 成功=${successCount}件 (${successRatePct}%), APIエラー=${apiErrorCount}件, ガード不合格=${guardFailCount}件, fallback品質=${fallbackQualityCount}件 (昇格=${fallbackUpgradedCount}件, 枠枯渇スキップ=${fallbackSkippedDueToQuota}件), abstractJa再翻訳=${retranslatedAbstractCount}件, abstractJa数値欠落残=${abstractJaNumMismatchCount}件, 抄録あり再生成待ち残=${remainingPendingWithAbs}件 (最古未処理日=${oldestRemainingDate})`);

  return papers;
}

/**
 * primaryモデル日次無料枠（20件/日）を有効活用するバッチ実行キューを構築する
 * 優先順位:
 *  1. 新着論文（isNew）
 *  2. fallback品質の昇格枠（最大6件・直近優先）— 新着直後に配置しprimary枠回復時に確実に昇格させる
 *  3. 既存pendingの3層配分（newest 35% [RCT優先] / middle 45% / oldest 20%）
 */
export function buildSummarizationBatchQueue(pendingCandidates = [], fallbackUpgradeCandidates = [], maxRegen = 80) {
  const parseDateMs = (d) => {
    const t = Date.parse(String(d || '').replace(/-/g, ' '));
    return isNaN(t) ? 0 : t;
  };
  const sortPending = (a, b) => {
    if (Boolean(a.isNew) !== Boolean(b.isNew)) return a.isNew ? -1 : 1;
    const aRct = a.designRank === 1 ? 1 : 0;
    const bRct = b.designRank === 1 ? 1 : 0;
    if (aRct !== bRct) return bRct - aRct;
    const diff = parseDateMs(b.pubDate) - parseDateMs(a.pubDate);
    if (diff !== 0) return diff;
    return String(b.pmid || '').localeCompare(String(a.pmid || ''));
  };

  const sortedPending = [...pendingCandidates].sort(sortPending);
  const sortedFallback = [...fallbackUpgradeCandidates].sort((a, b) => parseDateMs(b.pubDate) - parseDateMs(a.pubDate));

  const isNewPending = sortedPending.filter(p => Boolean(p.isNew));
  const backlogPending = sortedPending.filter(p => !p.isNew);

  const isNewSlice = isNewPending.slice(0, maxRegen);
  const remainingAfterNew = Math.max(0, maxRegen - isNewSlice.length);

  // primary日次枠（20件）のうち最大6件をfallback昇格に割り当て、新着直後に実行する
  const fallbackUpgradeQuota = Math.min(sortedFallback.length, Math.min(6, remainingAfterNew));
  const fallbackUpgradeSlice = sortedFallback.slice(0, fallbackUpgradeQuota);

  const backlogBudget = Math.max(0, remainingAfterNew - fallbackUpgradeSlice.length);
  const newestQuota = Math.ceil(backlogBudget * 0.35);
  const newestBacklog = backlogPending.slice(0, newestQuota);
  const remainder = backlogPending.slice(newestQuota);
  const oldestQuota = Math.floor(backlogBudget * 0.2);
  const oldestSlice = remainder.slice(-oldestQuota).reverse();
  const midPool = remainder.slice(0, Math.max(0, remainder.length - oldestSlice.length));
  const middleQuota = Math.max(0, backlogBudget - newestBacklog.length - oldestSlice.length);
  const midStart = Math.max(0, Math.min(midPool.length - middleQuota, Math.floor(midPool.length * 0.6) - Math.floor(middleQuota / 2)));
  const middleSlice = midPool.slice(midStart, midStart + middleQuota);

  const tierOf = new Map();
  isNewSlice.forEach(p => tierOf.set(String(p.pmid), 'newest'));
  fallbackUpgradeSlice.forEach(p => tierOf.set(String(p.pmid), 'fallback-upgrade'));
  newestBacklog.forEach(p => tierOf.set(String(p.pmid), 'newest'));
  middleSlice.forEach(p => tierOf.set(String(p.pmid), 'middle'));
  oldestSlice.forEach(p => tierOf.set(String(p.pmid), 'oldest'));

  const batchQueue = [...isNewSlice, ...fallbackUpgradeSlice, ...newestBacklog, ...middleSlice, ...oldestSlice];
  return { batchQueue, tierOf };
}
