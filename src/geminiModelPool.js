import fs from 'fs';
import path from 'path';

export const PRIMARY_GEMINI_MODELS = [
  { id: 'gemini-3.8-flash', tier: 'primary', rpd: 20, rpm: 5, tpm: 250000 },
  { id: 'gemini-3.6-flash', tier: 'primary', rpd: 20, rpm: 5, tpm: 250000 },
  { id: 'gemini-3.7-flash', tier: 'primary', rpd: 20, rpm: 5, tpm: 250000 },
  { id: 'gemini-3.5-flash', tier: 'primary', rpd: 20, rpm: 5, tpm: 250000 }
];

// /v1beta/models 一覧には残るが generateContent が 404 ("no longer available to new users") となる廃止済みID
export const DEPRECATED_UNAVAILABLE_MODEL_IDS = new Set([
  'gemini-2.5-flash'
]);

export const LITE_GEMINI_MODELS = [
  { id: 'gemini-3.5-flash-lite', tier: 'lite', rpd: 500, rpm: 15, tpm: 250000 },
  { id: 'gemini-3.1-flash-lite', tier: 'lite', rpd: 500, rpm: 15, tpm: 250000 }
];

export const ALL_GEMINI_MODELS = [...PRIMARY_GEMINI_MODELS, ...LITE_GEMINI_MODELS];

export const DEFAULT_QUOTA_STATE_PATH = 'outputs/gemini_quota_state.json';

/**
 * 太平洋時間（America/Los_Angeles）のクォータ日付（YYYY-MM-DD）を返す。
 * PST（冬時間: 17:00 JSTリセット）と PDT（夏時間: 16:00 JSTリセット）の双方に自動対応する。
 */
export function getPacificQuotaDate(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);
  const year = parts.find(p => p.type === 'year')?.value || '1970';
  const month = parts.find(p => p.type === 'month')?.value || '01';
  const day = parts.find(p => p.type === 'day')?.value || '01';
  return `${year}-${month}-${day}`;
}

/**
 * テキスト文字数から概算トークン数を算出する（日英混在の安全側見積もり）
 */
export function estimatePromptTokens(text) {
  const len = String(text || '').length;
  return Math.max(100, Math.ceil(len * 0.6));
}

/**
 * liteプールの残枠に応じて pending 消化枠を拡張する（目安: 80 + 最大60 = 140件）。
 * 残枠を超えないように安全係数（残枠の50%以内）で制限する。
 */
export function computeEffectiveBatchCap(baseCap = 80, liteRemaining = 0, maxBonus = 60) {
  const safeBase = Math.max(0, Number(baseCap) || 0);
  const safeLite = Math.max(0, Number(liteRemaining) || 0);
  const safeBonus = Math.min(Math.max(0, Number(maxBonus) || 0), Math.floor(safeLite * 0.5));
  return safeBase + safeBonus;
}

/**
 * Gemini モデル別の日次クォータ（太平洋時間深夜リセット）・429即時枯渇・404無効モデル・
 * RPM/TPM ペーシングを管理するクラス。Runをまたいで JSON 永続化できる。
 */
export class GeminiBudgetManager {
  constructor({
    statePath = DEFAULT_QUOTA_STATE_PATH,
    models = ALL_GEMINI_MODELS,
    nowFn = () => new Date(),
    persist = true
  } = {}) {
    this.statePath = statePath;
    this.models = models.map(m => ({ ...m }));
    this.modelMap = new Map(this.models.map(m => [m.id, m]));
    this.nowFn = nowFn;
    this.persist = persist;
    this.recentCalls = new Map(); // modelId -> [{ ts, tokens }]
    this.runStats = new Map(); // modelId -> { requests, successes, exhausted, invalid }
    this.state = this._createEmptyState(getPacificQuotaDate(this.nowFn()));
    this.load();
  }

  _createEmptyState(quotaDate) {
    const models = {};
    for (const m of this.models) {
      models[m.id] = { used: 0, exhausted: false, invalid: false, reason: '' };
    }
    return { quotaDate, models, updatedAt: this.nowFn().toISOString() };
  }

  _ensureCurrentQuotaDate() {
    const todayPt = getPacificQuotaDate(this.nowFn());
    if (this.state.quotaDate !== todayPt) {
      this.state = this._createEmptyState(todayPt);
      if (this.persist) this.save();
    } else {
      for (const m of this.models) {
        if (!this.state.models[m.id]) {
          this.state.models[m.id] = { used: 0, exhausted: false, invalid: false, reason: '' };
        }
      }
    }
  }

  load() {
    if (!this.persist || !this.statePath || !fs.existsSync(this.statePath)) {
      this._ensureCurrentQuotaDate();
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf-8'));
      if (parsed && typeof parsed.quotaDate === 'string' && parsed.models && typeof parsed.models === 'object') {
        this.state = parsed;
      }
    } catch {
      // 破損時は空状態で初期化
    }
    this._ensureCurrentQuotaDate();
  }

  save() {
    if (!this.persist || !this.statePath) return;
    try {
      const dir = path.dirname(this.statePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      this.state.updatedAt = this.nowFn().toISOString();
      fs.writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), 'utf-8');
    } catch {}
  }

  getRemainingDailyQuota(modelId) {
    this._ensureCurrentQuotaDate();
    const spec = this.modelMap.get(modelId);
    const entry = this.state.models[modelId];
    if (!spec || !entry || entry.exhausted || entry.invalid) return 0;
    return Math.max(0, spec.rpd - (entry.used || 0));
  }

  getPoolRemainingQuota(tier) {
    this._ensureCurrentQuotaDate();
    return this.models
      .filter(m => m.tier === tier)
      .reduce((sum, m) => sum + this.getRemainingDailyQuota(m.id), 0);
  }

  isPoolExhausted(tier) {
    return this.getPoolRemainingQuota(tier) <= 0;
  }

  /**
   * 次に利用可能なモデルを選択する（primaryプール優先 → liteプール）。
   * allowLite=false（fallback昇格等）の場合は primary プールのみから選ぶ。
   */
  pickNextAvailableModel({ allowPrimary = true, allowLite = true, excludeIds = [] } = {}) {
    this._ensureCurrentQuotaDate();
    const excluded = new Set(excludeIds);
    const ordered = [
      ...(allowPrimary ? this.models.filter(m => m.tier === 'primary') : []),
      ...(allowLite ? this.models.filter(m => m.tier === 'lite') : [])
    ];
    for (const spec of ordered) {
      if (excluded.has(spec.id)) continue;
      if (this.getRemainingDailyQuota(spec.id) > 0) {
        return spec;
      }
    }
    return null;
  }

  /**
   * RPM上限（Flash系5・Lite系15）とTPM上限（250K）を守る最小待機時間(ms)を算出する
   */
  computePacingDelayMs(modelId, estimatedTokens = 1500, nowMs = this.nowFn().getTime()) {
    const spec = this.modelMap.get(modelId);
    if (!spec) return 0;
    const windowMs = 60000;
    const list = (this.recentCalls.get(modelId) || []).filter(c => nowMs - c.ts < windowMs);
    this.recentCalls.set(modelId, list);
    if (list.length === 0) return 0;

    let delayMs = 0;
    // 1. 最小送信間隔（60,000ms / RPM）
    const minIntervalMs = Math.ceil(windowMs / Math.max(1, spec.rpm));
    const lastCall = list[list.length - 1];
    const sinceLast = nowMs - lastCall.ts;
    if (sinceLast < minIntervalMs) {
      delayMs = Math.max(delayMs, minIntervalMs - sinceLast);
    }

    // 2. 直近60秒のRPMウィンドウ満杯チェック
    if (list.length >= spec.rpm) {
      const oldestInRpm = list[list.length - spec.rpm];
      const waitRpm = windowMs - (nowMs - oldestInRpm.ts);
      if (waitRpm > 0) delayMs = Math.max(delayMs, waitRpm);
    }

    // 3. TPM（250K tokens/min）超過チェック
    let sumTokens = list.reduce((acc, c) => acc + (c.tokens || 0), 0);
    if (sumTokens + estimatedTokens > spec.tpm) {
      let running = sumTokens;
      for (const c of list) {
        running -= (c.tokens || 0);
        if (running + estimatedTokens <= spec.tpm) {
          const waitTpm = windowMs - (nowMs - c.ts);
          if (waitTpm > 0) delayMs = Math.max(delayMs, waitTpm);
          break;
        }
      }
    }
    return delayMs;
  }

  recordAttempt(modelId, estimatedTokens = 1500, nowMs = this.nowFn().getTime()) {
    this._ensureCurrentQuotaDate();
    const list = (this.recentCalls.get(modelId) || []).filter(c => nowMs - c.ts < 60000);
    list.push({ ts: nowMs, tokens: estimatedTokens });
    this.recentCalls.set(modelId, list);
    const rs = this.runStats.get(modelId) || { requests: 0, successes: 0, exhausted: false, invalid: false };
    rs.requests += 1;
    this.runStats.set(modelId, rs);
  }

  recordSuccess(modelId, estimatedTokens = 1500, nowMs = this.nowFn().getTime()) {
    this._ensureCurrentQuotaDate();
    const entry = this.state.models[modelId];
    const spec = this.modelMap.get(modelId);
    if (entry) {
      entry.used = (entry.used || 0) + 1;
      if (spec && entry.used >= spec.rpd) {
        entry.exhausted = true;
        entry.reason = 'rpd-limit-reached';
      }
    }
    const rs = this.runStats.get(modelId) || { requests: 0, successes: 0, exhausted: false, invalid: false };
    rs.successes += 1;
    this.runStats.set(modelId, rs);
    this.save();
  }

  markExhausted(modelId, reason = '429-quota-exhausted') {
    this._ensureCurrentQuotaDate();
    const entry = this.state.models[modelId];
    if (entry) {
      entry.exhausted = true;
      entry.reason = reason;
    }
    const rs = this.runStats.get(modelId) || { requests: 0, successes: 0, exhausted: false, invalid: false };
    rs.exhausted = true;
    this.runStats.set(modelId, rs);
    this.save();
  }

  markInvalidModel(modelId, reason = '404-model-not-found') {
    this._ensureCurrentQuotaDate();
    const entry = this.state.models[modelId];
    if (entry) {
      entry.invalid = true;
      entry.reason = reason;
    }
    const rs = this.runStats.get(modelId) || { requests: 0, successes: 0, exhausted: false, invalid: false };
    rs.invalid = true;
    this.runStats.set(modelId, rs);
    this.save();
  }

  getSummaryReport() {
    this._ensureCurrentQuotaDate();
    return {
      quotaDate: this.state.quotaDate,
      primaryRemaining: this.getPoolRemainingQuota('primary'),
      liteRemaining: this.getPoolRemainingQuota('lite'),
      models: this.models.map(m => {
        const st = this.state.models[m.id] || {};
        const rs = this.runStats.get(m.id) || { requests: 0, successes: 0, exhausted: false, invalid: false };
        return {
          id: m.id,
          tier: m.tier,
          rpd: m.rpd,
          usedToday: st.used || 0,
          remainingToday: this.getRemainingDailyQuota(m.id),
          exhausted: Boolean(st.exhausted),
          invalid: Boolean(st.invalid),
          reason: st.reason || '',
          runRequests: rs.requests,
          runSuccesses: rs.successes
        };
      })
    };
  }
}
