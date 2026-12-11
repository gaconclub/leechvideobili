import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { GoogleGenAI } from '@google/genai';
import type { GeminiAccountPublic, GeminiAccountStatus } from '../src/types/commandCenter';

interface StoredGeminiAccount {
  id: string;
  label: string;
  apiKey: string;
  enabled: boolean;
  isChairman: boolean;
  note?: string;
  preferredModel?: string;
  status: GeminiAccountStatus;
  lastCheckedAt?: number;
  lastLatencyMs?: number;
  quotaStatus?: string;
  lastError?: string;
  requestsCount: number;
  successCount: number;
  errorCount: number;
  createdAt: number;
  updatedAt: number;
}

interface GeminiPoolStoreFile {
  version: number;
  chairmanAccountId: string;
  envDefaultEnabled: boolean;
  envDefaultLabel: string;
  envDefaultNote?: string;
  envDefaultStatus: GeminiAccountStatus;
  envDefaultLastCheckedAt?: number;
  envDefaultLastLatencyMs?: number;
  envDefaultQuotaStatus?: string;
  envDefaultLastError?: string;
  envDefaultRequestsCount: number;
  envDefaultSuccessCount: number;
  envDefaultErrorCount: number;
  accounts: StoredGeminiAccount[];
}

export const ENV_DEFAULT_GEMINI_ACCOUNT_ID = 'gemini-env-default';

const DATA_DIR = path.join(process.cwd(), 'data');
const STORE_FILE = path.join(DATA_DIR, 'gemini_accounts.json');

let roundRobinCursor = 0;
let failoverRoundRobinCursor = 0;
const quotaCooldownUntil = new Map<string, number>();
const transientOverloadCooldownUntil = new Map<string, number>();

function resolve429CooldownMs(rawErr: string): number {
  const lower = rawErr.toLowerCase();
  const retryMatch = rawErr.match(/retry\s+in\s+(\d+(?:\.\d+)?)\s*s/i);
  if (retryMatch) {
    const sec = parseFloat(retryMatch[1]);
    if (Number.isFinite(sec) && sec > 0) {
      return Math.min(300_000, Math.max(45_000, Math.ceil(sec * 1000) + 5_000));
    }
  }
  if (
    lower.includes('perday') ||
    lower.includes('per_day') ||
    lower.includes('requestsperday') ||
    lower.includes('daily')
  ) {
    return 15 * 60_000;
  }
  return 75_000;
}

function resolveEffectiveAccountHealth(
  accountId: string,
  storedStatus: GeminiAccountStatus,
  lastCheckedAt?: number
): { status: GeminiAccountStatus; coolingDown: boolean } {
  const now = Date.now();
  const until = quotaCooldownUntil.get(accountId) || 0;
  if (until > now) {
    return { status: 'quota_exceeded', coolingDown: true };
  }
  if (until > 0 && now >= until) {
    quotaCooldownUntil.delete(accountId);
    if (storedStatus === 'quota_exceeded') {
      return { status: 'healthy', coolingDown: false };
    }
  }
  // Auto-recover old quota_exceeded flags saved on disk after 10 minutes
  if (storedStatus === 'quota_exceeded' && (!lastCheckedAt || now - lastCheckedAt > 10 * 60_000)) {
    return { status: 'untested', coolingDown: false };
  }
  return { status: storedStatus, coolingDown: false };
}

function createDefaultStore(): GeminiPoolStoreFile {
  return {
    version: 1,
    chairmanAccountId: ENV_DEFAULT_GEMINI_ACCOUNT_ID,
    envDefaultEnabled: true,
    envDefaultLabel: 'Gemini Hệ thống (Mặc định)',
    envDefaultNote: 'Tài khoản mặc định nạp từ cấu hình môi trường máy chủ',
    envDefaultStatus: process.env.GEMINI_API_KEY?.trim() ? 'untested' : 'error',
    envDefaultRequestsCount: 0,
    envDefaultSuccessCount: 0,
    envDefaultErrorCount: 0,
    accounts: [],
  };
}

let poolStore: GeminiPoolStoreFile = loadPoolStore();

function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function parseEnvExtraGeminiKeys(): { label: string; apiKey: string }[] {
  const raw = String(process.env.GEMINI_API_KEYS || '').trim();
  if (!raw) return [];
  const results: { label: string; apiKey: string }[] = [];
  try {
    if (raw.startsWith('[')) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        parsed.forEach((item, idx) => {
          if (typeof item === 'string' && item.trim().length >= 16) {
            results.push({ label: `Gemini Secret #${idx + 1}`, apiKey: item.trim() });
          } else if (item && typeof item === 'object' && typeof item.apiKey === 'string' && item.apiKey.trim().length >= 16) {
            results.push({
              label: String(item.label || `Gemini Secret #${idx + 1}`).trim().slice(0, 120),
              apiKey: item.apiKey.trim(),
            });
          }
        });
        return results;
      }
    }
  } catch {
    // fall back to comma/newline separated parsing
  }
  const parts = raw
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16);
  parts.forEach((k, idx) => {
    results.push({ label: `Gemini Secret #${idx + 1}`, apiKey: k });
  });
  return results;
}

function loadPoolStore(): GeminiPoolStoreFile {
  let merged: GeminiPoolStoreFile = createDefaultStore();
  try {
    ensureDataDir();
    if (fs.existsSync(STORE_FILE)) {
      const raw = fs.readFileSync(STORE_FILE, 'utf8');
      const parsed = JSON.parse(raw) as Partial<GeminiPoolStoreFile>;
      merged = {
        ...merged,
        ...parsed,
        accounts: Array.isArray(parsed.accounts)
          ? parsed.accounts
              .filter((acc) => acc && typeof acc.apiKey === 'string' && acc.apiKey.trim().length >= 16)
              .map((acc) => ({
                ...acc,
                preferredModel:
                  !acc?.preferredModel || acc.preferredModel === 'gemini-4-hydrogen'
                    ? 'gemini-3.5-flash'
                    : acc.preferredModel,
              }))
          : [],
      };
    }
  } catch {
    merged = createDefaultStore();
  }

  // Merge any extra server-level GEMINI_API_KEYS env entries without duplicating existing keys
  const extraKeys = parseEnvExtraGeminiKeys();
  const envDefaultKey = process.env.GEMINI_API_KEY?.trim() || '';
  for (const extra of extraKeys) {
    if (extra.apiKey === envDefaultKey) continue;
    const exists = merged.accounts.some((a) => a.apiKey.trim() === extra.apiKey);
    if (!exists) {
      const hashId = crypto.createHash('sha256').update(extra.apiKey).digest('hex').slice(0, 10);
      merged.accounts.push({
        id: `gem_env_${hashId}`,
        label: extra.label,
        apiKey: extra.apiKey,
        enabled: true,
        isChairman: false,
        note: 'Nạp tự động từ GEMINI_API_KEYS trên máy chủ',
        preferredModel: 'gemini-3.5-flash',
        status: 'untested',
        requestsCount: 0,
        successCount: 0,
        errorCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
    }
  }

  return merged;
}

function savePoolStore(): void {
  try {
    ensureDataDir();
    const tmp = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(poolStore, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, STORE_FILE);
  } catch {
    // non-fatal persistence failure
  }
}

export function maskGeminiApiKey(key?: string): string {
  const s = String(key || '').trim();
  if (!s) return 'Chưa có key';
  if (s.length <= 10) return `${s.slice(0, 3)}***${s.slice(-2)}`;
  return `${s.slice(0, 6)}••••••${s.slice(-4)}`;
}

function hasEnvDefaultKey(): boolean {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

function resolveEffectiveChairmanId(): string {
  const allValidIds: string[] = [];
  if (hasEnvDefaultKey() && poolStore.envDefaultEnabled) {
    allValidIds.push(ENV_DEFAULT_GEMINI_ACCOUNT_ID);
  }
  for (const acc of poolStore.accounts) {
    if (acc.enabled && acc.apiKey.trim()) {
      allValidIds.push(acc.id);
    }
  }
  if (poolStore.chairmanAccountId && allValidIds.includes(poolStore.chairmanAccountId)) {
    return poolStore.chairmanAccountId;
  }
  if (allValidIds.length > 0) {
    poolStore.chairmanAccountId = allValidIds[0];
    return allValidIds[0];
  }
  return poolStore.chairmanAccountId || ENV_DEFAULT_GEMINI_ACCOUNT_ID;
}

export function listGeminiAccountsPublic(): GeminiAccountPublic[] {
  const chairmanId = resolveEffectiveChairmanId();
  const list: GeminiAccountPublic[] = [];

  if (hasEnvDefaultKey()) {
    list.push({
      id: ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      label: poolStore.envDefaultLabel || 'Gemini Hệ thống (Mặc định)',
      source: 'env',
      maskedKey: maskGeminiApiKey(process.env.GEMINI_API_KEY),
      enabled: poolStore.envDefaultEnabled,
      isChairman: chairmanId === ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      note: poolStore.envDefaultNote,
      preferredModel: 'gemini-3.5-flash',
      status: poolStore.envDefaultStatus || 'untested',
      lastCheckedAt: poolStore.envDefaultLastCheckedAt,
      lastLatencyMs: poolStore.envDefaultLastLatencyMs,
      quotaStatus: poolStore.envDefaultQuotaStatus,
      lastError: poolStore.envDefaultLastError,
      requestsCount: poolStore.envDefaultRequestsCount || 0,
      successCount: poolStore.envDefaultSuccessCount || 0,
      errorCount: poolStore.envDefaultErrorCount || 0,
      createdAt: 0,
      updatedAt: poolStore.envDefaultLastCheckedAt || Date.now(),
    });
  }

  for (const acc of poolStore.accounts) {
    list.push({
      id: acc.id,
      label: acc.label,
      source: 'custom',
      maskedKey: maskGeminiApiKey(acc.apiKey),
      enabled: acc.enabled,
      isChairman: chairmanId === acc.id,
      note: acc.note,
      preferredModel:
        !acc.preferredModel || acc.preferredModel === 'gemini-4-hydrogen'
          ? 'gemini-3.5-flash'
          : acc.preferredModel,
      status: acc.status,
      lastCheckedAt: acc.lastCheckedAt,
      lastLatencyMs: acc.lastLatencyMs,
      quotaStatus: acc.quotaStatus,
      lastError: acc.lastError,
      requestsCount: acc.requestsCount || 0,
      successCount: acc.successCount || 0,
      errorCount: acc.errorCount || 0,
      createdAt: acc.createdAt,
      updatedAt: acc.updatedAt,
    });
  }

  return list;
}

export function hasAnyEnabledGeminiAccount(): boolean {
  if (hasEnvDefaultKey() && poolStore.envDefaultEnabled) return true;
  return poolStore.accounts.some((a) => a.enabled && Boolean(a.apiKey.trim()));
}

export function getGeminiAccountSecretById(accountId?: string): { id: string; label: string; apiKey: string } | null {
  if (!accountId) return null;
  if (accountId === ENV_DEFAULT_GEMINI_ACCOUNT_ID) {
    const key = process.env.GEMINI_API_KEY?.trim();
    if (!key || !poolStore.envDefaultEnabled) return null;
    return {
      id: ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      label: poolStore.envDefaultLabel || 'Gemini Hệ thống (Mặc định)',
      apiKey: key,
    };
  }
  const found = poolStore.accounts.find((a) => a.id === accountId && a.enabled && a.apiKey.trim());
  if (!found) return null;
  return {
    id: found.id,
    label: found.label,
    apiKey: found.apiKey.trim(),
  };
}

export function isGeminiKeyExhaustedOrAuthError(err: any): boolean {
  const status = Number(err?.status ?? err?.code ?? 0);
  const raw = String(err?.message || err || '').toLowerCase();
  if (status === 429 || status === 401 || status === 403) return true;
  return (
    raw.includes('429') ||
    raw.includes('resource_exhausted') ||
    raw.includes('quota') ||
    raw.includes('rate limit') ||
    raw.includes('rate_limit') ||
    raw.includes('exceeded') ||
    raw.includes('hạn mức') ||
    raw.includes('hết lượt') ||
    raw.includes('api_key_invalid') ||
    raw.includes('api key not valid') ||
    raw.includes('permission_denied') ||
    raw.includes('401') ||
    raw.includes('403')
  );
}

export function isGeminiTransientOverloadError(err: any): boolean {
  const status = Number(err?.status ?? err?.code ?? err?.error?.code ?? 0);
  const raw = String(err?.message || err || '').toLowerCase();
  if (status === 503 || status === 500 || status === 502 || status === 504 || status === 408) return true;
  return (
    raw.includes('503') ||
    raw.includes('"code":503') ||
    raw.includes('unavailable') ||
    raw.includes('high demand') ||
    raw.includes('overloaded') ||
    raw.includes('temporarily unavailable') ||
    raw.includes('deadline_exceeded') ||
    raw.includes('service unavailable') ||
    raw.includes('internal error') ||
    raw.includes('"status":"internal"') ||
    raw.includes('econnreset') ||
    raw.includes('etimedout') ||
    raw.includes('timeout') ||
    raw.includes('timed out') ||
    raw.includes('aborted') ||
    raw.includes('socket hang up') ||
    raw.includes('fetch failed')
  );
}

export function isGeminiModelUnavailable404Error(err: any): boolean {
  const status = Number(err?.status ?? err?.code ?? err?.error?.code ?? 0);
  const raw = String(err?.message || err || '').toLowerCase();
  if (status === 404) return true;
  return (
    raw.includes('404') ||
    raw.includes('not_found') ||
    raw.includes('not found') ||
    raw.includes('no longer available') ||
    raw.includes('new users') ||
    raw.includes('not supported for generatecontent')
  );
}

export function formatFriendlyGeminiError(err: any): string {
  const raw = String(err?.message || err || '').trim();
  if (!raw) return 'Lỗi không xác định từ máy chủ Gemini AI.';

  // Try extracting structured message from Gemini SDK JSON error payload
  let parsedCode: number | undefined;
  let parsedStatus = '';
  let parsedMsg = raw;
  const jsonStart = raw.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart));
      const inner = parsed?.error || parsed;
      if (typeof inner?.code === 'number') parsedCode = inner.code;
      if (typeof inner?.status === 'string') parsedStatus = inner.status;
      if (typeof inner?.message === 'string' && inner.message.trim()) {
        parsedMsg = inner.message.trim();
      }
    } catch {
      // keep raw string
    }
  }

  const lowerRaw = raw.toLowerCase();
  const isExplicit503 =
    parsedCode === 503 ||
    parsedStatus === 'UNAVAILABLE' ||
    lowerRaw.includes('503') ||
    lowerRaw.includes('unavailable') ||
    lowerRaw.includes('high demand') ||
    lowerRaw.includes('overloaded');
  if (!isExplicit503 && (lowerRaw.includes('aborted') || lowerRaw.includes('timeout') || lowerRaw.includes('timed out') || lowerRaw.includes('deadline'))) {
    return 'Kết nối Gemini AI bị quá thời gian chờ phản hồi (Timeout). Hãy bấm "Thử lại" ngay.';
  }
  if (isGeminiTransientOverloadError(err) || parsedCode === 503 || parsedStatus === 'UNAVAILABLE') {
    return 'Máy chủ Gemini AI đang quá tải tạm thời (503 UNAVAILABLE). Hệ thống đã tự thử lại & chuyển model dự phòng nhưng vẫn nghẽn — hãy đợi vài giây rồi bấm "Thử lại".';
  }
  if (isGeminiKeyExhaustedOrAuthError(err)) {
    if (lowerRaw.includes('429') || lowerRaw.includes('resource_exhausted') || lowerRaw.includes('quota')) {
      return 'Tài khoản Gemini API đang chạm hạn mức lượt gọi (429). Hãy đợi ít phút hoặc thêm API Key dự phòng trong Cài đặt > Kết nối API Gemini.';
    }
    return 'API Key Gemini không hợp lệ hoặc không có quyền truy cập (401/403). Vui lòng kiểm tra lại trong Cài đặt > Kết nối API Gemini.';
  }
  return parsedMsg;
}

export function listOrderedGeminiAccountsForFailover(opts?: {
  preferredAccountId?: string;
  distributeKeys?: boolean;
}): {
  id: string;
  label: string;
  apiKey: string;
  isChairman: boolean;
  status: GeminiAccountStatus;
  errorCount: number;
  coolingDown: boolean;
}[] {
  const chairmanId = resolveEffectiveChairmanId();
  const rawCandidates: {
    id: string;
    label: string;
    apiKey: string;
    isChairman: boolean;
    status: GeminiAccountStatus;
    errorCount: number;
    coolingDown: boolean;
  }[] = [];

  if (hasEnvDefaultKey() && poolStore.envDefaultEnabled) {
    const eff = resolveEffectiveAccountHealth(
      ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      poolStore.envDefaultStatus || 'untested',
      poolStore.envDefaultLastCheckedAt
    );
    rawCandidates.push({
      id: ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      label: poolStore.envDefaultLabel || 'Gemini Hệ thống (Mặc định)',
      apiKey: process.env.GEMINI_API_KEY!.trim(),
      isChairman: chairmanId === ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      status: eff.status,
      errorCount: poolStore.envDefaultErrorCount || 0,
      coolingDown: eff.coolingDown,
    });
  }
  for (const acc of poolStore.accounts) {
    if (acc.enabled && acc.apiKey.trim()) {
      const eff = resolveEffectiveAccountHealth(acc.id, acc.status || 'untested', acc.lastCheckedAt);
      rawCandidates.push({
        id: acc.id,
        label: acc.label,
        apiKey: acc.apiKey.trim(),
        isChairman: chairmanId === acc.id,
        status: eff.status,
        errorCount: acc.errorCount || 0,
        coolingDown: eff.coolingDown,
      });
    }
  }

  // Deduplicate by apiKey, keeping preferred/chairman copy if duplicated
  const byKey = new Map<string, (typeof rawCandidates)[number]>();
  for (const c of rawCandidates) {
    const existing = byKey.get(c.apiKey);
    if (!existing || c.id === opts?.preferredAccountId || (c.isChairman && !existing.isChairman)) {
      byKey.set(c.apiKey, c);
    }
  }
  const unique = Array.from(byKey.values());
  const priorityId = opts?.preferredAccountId || chairmanId;

  const now = Date.now();
  const isTransientCooling = (id: string) => (transientOverloadCooldownUntil.get(id) || 0) > now;

  const rank = (c: (typeof unique)[number]): number => {
    if (c.coolingDown) return 5;
    if (isTransientCooling(c.id)) return 3;
    const isHealthy = c.status === 'healthy' || c.status === 'untested';
    if (!opts?.distributeKeys && c.id === priorityId && isHealthy) return 0;
    if (c.status === 'healthy') return 1;
    if (c.status === 'untested') return 2;
    if (c.status === 'error') return 4;
    if (c.status === 'quota_exceeded') return 5;
    return 6; // auth_error last
  };

  unique.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (!opts?.distributeKeys && a.isChairman !== b.isChairman) return a.isChairman ? -1 : 1;
    return a.errorCount - b.errorCount;
  });

  if (opts?.distributeKeys) {
    const healthyNonCooling = unique.filter(
      (c) => !c.coolingDown && !isTransientCooling(c.id) && (c.status === 'healthy' || c.status === 'untested')
    );
    if (healthyNonCooling.length > 1) {
      const offset = failoverRoundRobinCursor % healthyNonCooling.length;
      failoverRoundRobinCursor = (failoverRoundRobinCursor + 1) % 1_000_000;
      const rotatedHealthy = [
        ...healthyNonCooling.slice(offset),
        ...healthyNonCooling.slice(0, offset),
      ];
      const others = unique.filter((c) => !healthyNonCooling.includes(c));
      return [...rotatedHealthy, ...others];
    }
  }

  return unique;
}

export function getHealthyGeminiAccountCount(): number {
  const ordered = listOrderedGeminiAccountsForFailover();
  const ready = ordered.filter(
    (c) => !c.coolingDown && c.status !== 'auth_error' && c.status !== 'quota_exceeded'
  );
  return Math.max(ordered.length > 0 ? 1 : 0, ready.length);
}

export async function executeWithGeminiKeyFailover<T>(
  runner: (ctx: {
    ai: GoogleGenAI;
    account: { id: string; label: string; apiKey: string };
  }) => Promise<T>,
  opts?: {
    apiVersion?: 'v1' | 'v1beta';
    preferredAccountId?: string;
    apiKeyOverride?: string;
    autoPromoteOnFailover?: boolean;
    distributeKeys?: boolean;
    label?: string;
    transientRetries?: number;
    maxTransientKeyAttempts?: number;
  }
): Promise<{
  result: T;
  account: { id: string; label: string; apiKey: string };
  switchedFromLabel?: string;
  attemptsCount: number;
}> {
  const transientRetries = Math.max(0, Math.min(3, opts?.transientRetries ?? 1));

  const runWithTransientRetry = async (
    ai: GoogleGenAI,
    account: { id: string; label: string; apiKey: string },
    retriesCount: number
  ): Promise<T> => {
    let lastErr: any;
    for (let attempt = 0; attempt <= retriesCount; attempt += 1) {
      try {
        return await runner({ ai, account });
      } catch (err: any) {
        lastErr = err;
        if (isGeminiTransientOverloadError(err) && attempt < retriesCount) {
          const waitMs = Math.round(1100 * Math.pow(1.6, attempt) + Math.random() * 400);
          console.warn(
            `[Gemini Transient 503] ${opts?.label || 'request'} quá tải tạm thời (lần ${attempt + 1}/${retriesCount + 1}), tự thử lại sau ${waitMs}ms...`
          );
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  };

  const overrideKey = opts?.apiKeyOverride?.trim();
  if (overrideKey) {
    const ai = new GoogleGenAI({
      apiKey: overrideKey,
      ...(opts?.apiVersion ? { apiVersion: opts.apiVersion } : {}),
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const account = { id: 'override', label: 'API Key tùy chỉnh', apiKey: overrideKey };
    const result = await runWithTransientRetry(ai, account, Math.max(1, transientRetries));
    return {
      result,
      account,
      attemptsCount: 1,
    };
  }

  const candidates = listOrderedGeminiAccountsForFailover({
    preferredAccountId: opts?.preferredAccountId,
    distributeKeys: opts?.distributeKeys,
  });
  if (candidates.length === 0) {
    throw new Error(
      'Chưa phát hiện tài khoản Gemini API khả dụng trên máy chủ. Hãy thêm API Key trong Cài đặt > Kết nối API Gemini hoặc Settings > Secrets.'
    );
  }
  const effectiveTransientRetries =
    candidates.length <= 1 ? Math.max(1, transientRetries) : transientRetries;

  const failedAccounts: { id: string; label: string; error: string }[] = [];
  let lastQuotaOrAuthErr: any = null;
  let lastTransientErr: any = null;
  let last404Err: any = null;
  // Bursty 503 spikes often affect only 15-25% of requests/keys at a given second;
  // rotate across up to 6 distinct healthy keys with brief jitter before giving up on the model.
  const max503KeyAttempts = Math.min(candidates.length, Math.max(2, opts?.maxTransientKeyAttempts ?? 6));
  const max404KeyAttempts = Math.min(candidates.length, 3);
  let transient503Count = 0;
  let model404Count = 0;

  for (let i = 0; i < candidates.length; i += 1) {
    const acc = candidates[i];
    const ai = new GoogleGenAI({
      apiKey: acc.apiKey,
      ...(opts?.apiVersion ? { apiVersion: opts.apiVersion } : {}),
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
    });
    const startedAt = Date.now();
    try {
      const account = { id: acc.id, label: acc.label, apiKey: acc.apiKey };
      const result = await runWithTransientRetry(ai, account, effectiveTransientRetries);
      const latencyMs = Date.now() - startedAt;
      recordGeminiAccountUsage(acc.id, true, { latencyMs });

      let switchedFromLabel: string | undefined;
      if (failedAccounts.length > 0) {
        switchedFromLabel = failedAccounts[0].label;
        if (opts?.autoPromoteOnFailover !== false && !opts?.distributeKeys) {
          try {
            setChairmanGeminiAccount(acc.id);
          } catch {
            // non-fatal if account cannot be promoted
          }
        }
        console.log(
          `[Gemini Pool Failover] "${switchedFromLabel}" hết lượt/lỗi -> Đã tự động kích hoạt key "${acc.label}" (${opts?.label || 'AI viết kịch bản'}).`
        );
      }

      return {
        result,
        account,
        switchedFromLabel,
        attemptsCount: i + 1,
      };
    } catch (err: any) {
      const latencyMs = Date.now() - startedAt;
      if (isGeminiKeyExhaustedOrAuthError(err)) {
        const msg = String(err?.message || err || 'Hết lượt sử dụng (429)');
        recordGeminiAccountUsage(acc.id, false, { latencyMs, errorMsg: msg });
        failedAccounts.push({ id: acc.id, label: acc.label, error: msg });
        lastQuotaOrAuthErr = err;
        if (i < candidates.length - 1) {
          console.warn(
            `[Gemini Pool Failover] Key "${acc.label}" chạm hạn mức/lỗi (${msg.slice(0, 100)}) -> Tự động chuyển sang key tiếp theo "${candidates[i + 1].label}"...`
          );
          continue;
        }
        break;
      }
      if (isGeminiTransientOverloadError(err)) {
        lastTransientErr = err;
        transient503Count += 1;
        // Put this key on a short 22s cooldown so concurrent/next requests naturally prefer other keys
        transientOverloadCooldownUntil.set(acc.id, Date.now() + 22_000);
        if (i < candidates.length - 1 && transient503Count < max503KeyAttempts) {
          const hopDelayMs = transient503Count <= 1 ? 250 : Math.min(1200, 450 + transient503Count * 220);
          console.warn(
            `[Gemini Pool 503 Failover] Key "${acc.label}" quá tải/timeout (${transient503Count}/${max503KeyAttempts}) -> Chuyển key "${candidates[i + 1].label}" sau ${hopDelayMs}ms (${opts?.label || 'request'})...`
          );
          await new Promise((r) => setTimeout(r, hopDelayMs));
          continue;
        }
        throw err;
      }
      if (isGeminiModelUnavailable404Error(err)) {
        last404Err = err;
        model404Count += 1;
        if (i < candidates.length - 1 && model404Count < max404KeyAttempts) {
          console.warn(
            `[Gemini Pool 404 Failover] Key "${acc.label}" không khả dụng với model này (404) -> Thử key "${candidates[i + 1].label}"...`
          );
          continue;
        }
        throw err;
      }
      throw err;
    }
  }

  if (lastTransientErr && failedAccounts.length === 0) {
    throw lastTransientErr;
  }

  if (failedAccounts.length > 1) {
    const triedLabels = failedAccounts.map((f) => f.label).join(', ');
    const exhaustedErr: any = new Error(
      `Đã tự động thử luân phiên toàn bộ ${failedAccounts.length} API Key trong Cụm API Gemini (${triedLabels}) nhưng tất cả đều chạm hạn mức (429 RESOURCE_EXHAUSTED) hoặc không hợp lệ. Vui lòng thêm key mới trong Cài đặt > Kết nối API Gemini.`
    );
    exhaustedErr.status = 429;
    exhaustedErr.cause = lastQuotaOrAuthErr;
    throw exhaustedErr;
  }

  throw lastQuotaOrAuthErr || lastTransientErr || last404Err;
}

export function resolveChairmanGeminiAccount(overrideChairmanId?: string): {
  id: string;
  label: string;
  apiKey: string;
} | null {
  const preferred = getGeminiAccountSecretById(overrideChairmanId);
  if (preferred) return preferred;

  // Prefer the ordered failover list so if current Chairman is quota_exceeded/auth_error, a healthy enabled key is returned automatically
  const ordered = listOrderedGeminiAccountsForFailover();
  if (ordered.length > 0) {
    const first = ordered[0];
    return { id: first.id, label: first.label, apiKey: first.apiKey };
  }

  const currentChairman = getGeminiAccountSecretById(resolveEffectiveChairmanId());
  if (currentChairman) return currentChairman;
  return null;
}

export function pickWorkerGeminiAccount(params?: {
  allowedAccountIds?: string[];
  preferredAccountId?: string;
  excludeAccountIds?: string[];
  chairmanAccountId?: string;
}): { id: string; label: string; apiKey: string } | null {
  const excluded = new Set(params?.excludeAccountIds || []);

  // Build candidate pool
  const candidates: { id: string; label: string; apiKey: string; status: GeminiAccountStatus }[] = [];
  if (hasEnvDefaultKey() && poolStore.envDefaultEnabled) {
    candidates.push({
      id: ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      label: poolStore.envDefaultLabel || 'Gemini Hệ thống (Mặc định)',
      apiKey: process.env.GEMINI_API_KEY!.trim(),
      status: poolStore.envDefaultStatus,
    });
  }
  for (const acc of poolStore.accounts) {
    if (acc.enabled && acc.apiKey.trim()) {
      candidates.push({
        id: acc.id,
        label: acc.label,
        apiKey: acc.apiKey.trim(),
        status: acc.status,
      });
    }
  }

  if (candidates.length === 0) return null;

  let filtered = candidates.filter((c) => !excluded.has(c.id));
  if (params?.allowedAccountIds && params.allowedAccountIds.length > 0) {
    const allowedSet = new Set(params.allowedAccountIds);
    const sessionFiltered = filtered.filter((c) => allowedSet.has(c.id));
    if (sessionFiltered.length > 0) {
      filtered = sessionFiltered;
    }
  }

  if (filtered.length === 0) {
    filtered = candidates;
  }

  // Prefer explicitly pinned account if available and not in auth/quota error
  if (params?.preferredAccountId) {
    const pinned = filtered.find(
      (c) => c.id === params.preferredAccountId && c.status !== 'auth_error' && c.status !== 'quota_exceeded'
    );
    if (pinned) return { id: pinned.id, label: pinned.label, apiKey: pinned.apiKey };
  }

  // Prioritize healthy / untested accounts over quota_exceeded / auth_error
  const healthyPool = filtered.filter((c) => c.status !== 'auth_error' && c.status !== 'quota_exceeded');
  const activePool = healthyPool.length > 0 ? healthyPool : filtered;

  // Prefer non-chairman workers when multiple Gemini accounts are active, leaving chairman dedicated to coordination
  const nonChairmanPool =
    activePool.length > 1 && params?.chairmanAccountId
      ? activePool.filter((c) => c.id !== params.chairmanAccountId)
      : activePool;
  const finalPool = nonChairmanPool.length > 0 ? nonChairmanPool : activePool;

  const picked = finalPool[roundRobinCursor % finalPool.length];
  roundRobinCursor = (roundRobinCursor + 1) % 1_000_000;
  return { id: picked.id, label: picked.label, apiKey: picked.apiKey };
}

export function listHealthyGeminiWorkerAccounts(params?: {
  allowedAccountIds?: string[];
  excludeAccountIds?: string[];
  includeChairman?: boolean;
  rotate?: boolean;
}): { id: string; label: string; apiKey: string }[] {
  const excluded = new Set(params?.excludeAccountIds || []);
  const chairmanId = resolveEffectiveChairmanId();
  const candidates: { id: string; label: string; apiKey: string; status: GeminiAccountStatus; coolingDown: boolean }[] = [];

  if (hasEnvDefaultKey() && poolStore.envDefaultEnabled) {
    const eff = resolveEffectiveAccountHealth(
      ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      poolStore.envDefaultStatus,
      poolStore.envDefaultLastCheckedAt
    );
    candidates.push({
      id: ENV_DEFAULT_GEMINI_ACCOUNT_ID,
      label: poolStore.envDefaultLabel || 'Gemini Hệ thống (Mặc định)',
      apiKey: process.env.GEMINI_API_KEY!.trim(),
      status: eff.status,
      coolingDown: eff.coolingDown,
    });
  }
  for (const acc of poolStore.accounts) {
    if (acc.enabled && acc.apiKey.trim()) {
      const eff = resolveEffectiveAccountHealth(acc.id, acc.status, acc.lastCheckedAt);
      candidates.push({
        id: acc.id,
        label: acc.label,
        apiKey: acc.apiKey.trim(),
        status: eff.status,
        coolingDown: eff.coolingDown,
      });
    }
  }

  let filtered = candidates.filter((c) => !excluded.has(c.id));
  if (params?.allowedAccountIds && params.allowedAccountIds.length > 0) {
    const allowedSet = new Set(params.allowedAccountIds);
    const matched = filtered.filter((c) => allowedSet.has(c.id));
    if (matched.length > 0) filtered = matched;
  }

  const healthy = filtered.filter((c) => !c.coolingDown && c.status !== 'auth_error' && c.status !== 'quota_exceeded');
  const activePool = healthy.length > 0 ? healthy : filtered;

  // Put dedicated worker accounts first, and place chairman at the end (or omit if explicitly excluded and others exist)
  const nonChairman = activePool.filter((c) => c.id !== chairmanId);
  const chairmanList = activePool.filter((c) => c.id === chairmanId);
  let ordered =
    params?.includeChairman === false && nonChairman.length > 0
      ? nonChairman
      : [...nonChairman, ...chairmanList];

  if (params?.rotate && ordered.length > 1) {
    const offset = roundRobinCursor % ordered.length;
    roundRobinCursor = (roundRobinCursor + 1) % 1_000_000;
    ordered = [...ordered.slice(offset), ...ordered.slice(0, offset)];
  }

  return ordered.map((c) => ({ id: c.id, label: c.label, apiKey: c.apiKey }));
}

export function recordGeminiAccountUsage(
  accountId: string | undefined,
  ok: boolean,
  opts?: { latencyMs?: number; errorMsg?: string }
): void {
  if (!accountId) return;
  const now = Date.now();
  const rawErr = String(opts?.errorMsg || '');
  const lowerErr = rawErr.toLowerCase();
  const isTransient503 = !ok && isGeminiTransientOverloadError(rawErr) && !isGeminiKeyExhaustedOrAuthError(rawErr);
  const isQuota429 =
    !ok && (lowerErr.includes('429') || lowerErr.includes('resource_exhausted') || lowerErr.includes('quota'));
  const classifiedStatus: GeminiAccountStatus = ok
    ? 'healthy'
    : isQuota429
    ? 'quota_exceeded'
    : lowerErr.includes('api_key_invalid') || lowerErr.includes('401') || lowerErr.includes('403') || lowerErr.includes('permission_denied')
    ? 'auth_error'
    : 'error';

  if (ok) {
    quotaCooldownUntil.delete(accountId);
    transientOverloadCooldownUntil.delete(accountId);
  } else if (isQuota429) {
    quotaCooldownUntil.set(accountId, now + resolve429CooldownMs(rawErr));
  }

  if (accountId === ENV_DEFAULT_GEMINI_ACCOUNT_ID) {
    poolStore.envDefaultRequestsCount = (poolStore.envDefaultRequestsCount || 0) + 1;
    if (ok) {
      poolStore.envDefaultSuccessCount = (poolStore.envDefaultSuccessCount || 0) + 1;
      poolStore.envDefaultStatus = 'healthy';
      poolStore.envDefaultLastError = undefined;
      poolStore.envDefaultQuotaStatus = 'Khả dụng';
    } else if (isTransient503) {
      // Transient 503 is Google server load, not a broken API key — preserve healthy/untested status
      poolStore.envDefaultLastError = rawErr.slice(0, 260);
    } else {
      poolStore.envDefaultErrorCount = (poolStore.envDefaultErrorCount || 0) + 1;
      poolStore.envDefaultStatus = classifiedStatus;
      poolStore.envDefaultLastError = rawErr.slice(0, 260);
      if (classifiedStatus === 'quota_exceeded') {
        const waitSec = Math.round(((quotaCooldownUntil.get(accountId) || now + 75_000) - now) / 1000);
        poolStore.envDefaultQuotaStatus = `Tạm nghỉ ${waitSec}s (429)`;
      }
    }
    if (opts?.latencyMs !== undefined) poolStore.envDefaultLastLatencyMs = opts.latencyMs;
    poolStore.envDefaultLastCheckedAt = now;
    savePoolStore();
    return;
  }

  const acc = poolStore.accounts.find((a) => a.id === accountId);
  if (!acc) return;
  acc.requestsCount = (acc.requestsCount || 0) + 1;
  if (ok) {
    acc.successCount = (acc.successCount || 0) + 1;
    acc.status = 'healthy';
    acc.lastError = undefined;
    acc.quotaStatus = 'Khả dụng';
  } else if (isTransient503) {
    // Do not mark a valid key as 'error' just because Gemini returned a temporary 503 spike
    acc.lastError = rawErr.slice(0, 260);
  } else {
    acc.errorCount = (acc.errorCount || 0) + 1;
    acc.status = classifiedStatus;
    acc.lastError = rawErr.slice(0, 260);
    if (classifiedStatus === 'quota_exceeded') {
      const waitSec = Math.round(((quotaCooldownUntil.get(accountId) || now + 75_000) - now) / 1000);
      acc.quotaStatus = `Tạm nghỉ ${waitSec}s (429)`;
    }
  }
  if (opts?.latencyMs !== undefined) acc.lastLatencyMs = opts.latencyMs;
  acc.lastCheckedAt = now;
  acc.updatedAt = now;
  savePoolStore();
}

export function addGeminiAccount(input: {
  label: string;
  apiKey: string;
  note?: string;
  preferredModel?: string;
  setAsChairman?: boolean;
}): GeminiAccountPublic {
  const label = String(input.label || '').trim();
  const apiKey = String(input.apiKey || '').trim();
  if (!label) throw new Error('Vui lòng nhập tên tài khoản Gemini API.');
  if (!apiKey || apiKey.length < 16) {
    throw new Error('Gemini API Key không hợp lệ (cần ít nhất 16 ký tự).');
  }
  const duplicate = poolStore.accounts.find((a) => a.apiKey.trim() === apiKey);
  if (duplicate) {
    throw new Error(`API Key này đã được thêm với tên "${duplicate.label}".`);
  }

  const now = Date.now();
  const id = `gem_${now}_${crypto.randomBytes(2).toString('hex')}`;
  const shouldBeChairman =
    input.setAsChairman === true || (!hasEnvDefaultKey() && poolStore.accounts.length === 0);

  const created: StoredGeminiAccount = {
    id,
    label,
    apiKey,
    enabled: true,
    isChairman: shouldBeChairman,
    note: input.note?.trim() || undefined,
    preferredModel:
      !input.preferredModel?.trim() || input.preferredModel.trim() === 'gemini-4-hydrogen'
        ? 'gemini-3.5-flash'
        : input.preferredModel.trim(),
    status: 'untested',
    requestsCount: 0,
    successCount: 0,
    errorCount: 0,
    createdAt: now,
    updatedAt: now,
  };

  poolStore.accounts.push(created);
  if (shouldBeChairman) {
    poolStore.chairmanAccountId = id;
    for (const a of poolStore.accounts) {
      a.isChairman = a.id === id;
    }
  }
  savePoolStore();

  return listGeminiAccountsPublic().find((a) => a.id === id)!;
}

export function updateGeminiAccount(
  id: string,
  patch: {
    label?: string;
    apiKey?: string;
    enabled?: boolean;
    note?: string;
    preferredModel?: string;
  }
): GeminiAccountPublic {
  if (id === ENV_DEFAULT_GEMINI_ACCOUNT_ID) {
    if (!hasEnvDefaultKey()) {
      throw new Error('Không tìm thấy GEMINI_API_KEY mặc định trong cấu hình máy chủ.');
    }
    if (typeof patch.label === 'string' && patch.label.trim()) {
      poolStore.envDefaultLabel = patch.label.trim();
    }
    if (typeof patch.note === 'string') {
      poolStore.envDefaultNote = patch.note.trim() || undefined;
    }
    if (typeof patch.enabled === 'boolean') {
      poolStore.envDefaultEnabled = patch.enabled;
    }
    resolveEffectiveChairmanId();
    savePoolStore();
    return listGeminiAccountsPublic().find((a) => a.id === id)!;
  }

  const acc = poolStore.accounts.find((a) => a.id === id);
  if (!acc) throw new Error('Không tìm thấy tài khoản Gemini API này.');

  if (typeof patch.label === 'string' && patch.label.trim()) {
    acc.label = patch.label.trim();
  }
  if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) {
    if (patch.apiKey.trim().length < 16) {
      throw new Error('Gemini API Key mới không hợp lệ.');
    }
    acc.apiKey = patch.apiKey.trim();
    acc.status = 'untested';
    acc.lastError = undefined;
  }
  if (typeof patch.enabled === 'boolean') {
    acc.enabled = patch.enabled;
  }
  if (typeof patch.note === 'string') {
    acc.note = patch.note.trim() || undefined;
  }
  if (typeof patch.preferredModel === 'string' && patch.preferredModel.trim()) {
    const cleanPatchModel = patch.preferredModel.trim();
    acc.preferredModel = cleanPatchModel === 'gemini-4-hydrogen' ? 'gemini-3.5-flash' : cleanPatchModel;
  }
  acc.updatedAt = Date.now();
  resolveEffectiveChairmanId();
  savePoolStore();
  return listGeminiAccountsPublic().find((a) => a.id === id)!;
}

export function deleteGeminiAccount(id: string): void {
  if (id === ENV_DEFAULT_GEMINI_ACCOUNT_ID) {
    throw new Error('Không thể xóa tài khoản Gemini Hệ thống mặc định. Bạn có thể tạm tắt tài khoản này.');
  }
  const idx = poolStore.accounts.findIndex((a) => a.id === id);
  if (idx < 0) throw new Error('Không tìm thấy tài khoản Gemini API cần xóa.');
  poolStore.accounts.splice(idx, 1);
  resolveEffectiveChairmanId();
  savePoolStore();
}

export function setChairmanGeminiAccount(id: string): GeminiAccountPublic {
  const exists =
    (id === ENV_DEFAULT_GEMINI_ACCOUNT_ID && hasEnvDefaultKey()) ||
    poolStore.accounts.some((a) => a.id === id);
  if (!exists) {
    throw new Error('Không tìm thấy tài khoản Gemini API để chỉ định làm Chỉ huy trưởng.');
  }
  if (id === ENV_DEFAULT_GEMINI_ACCOUNT_ID) {
    poolStore.envDefaultEnabled = true;
  } else {
    const acc = poolStore.accounts.find((a) => a.id === id);
    if (acc) acc.enabled = true;
  }
  poolStore.chairmanAccountId = id;
  for (const a of poolStore.accounts) {
    a.isChairman = a.id === id;
  }
  savePoolStore();
  return listGeminiAccountsPublic().find((a) => a.id === id)!;
}

export async function testGeminiAccountConnection(id: string): Promise<{
  ok: boolean;
  account: GeminiAccountPublic;
  latencyMs: number;
  model: string;
  message: string;
}> {
  let apiKey = '';
  let label = '';
  if (id === ENV_DEFAULT_GEMINI_ACCOUNT_ID) {
    apiKey = process.env.GEMINI_API_KEY?.trim() || '';
    label = poolStore.envDefaultLabel || 'Gemini Hệ thống (Mặc định)';
  } else {
    const acc = poolStore.accounts.find((a) => a.id === id);
    if (!acc) throw new Error('Không tìm thấy tài khoản Gemini API.');
    apiKey = acc.apiKey.trim();
    label = acc.label;
  }

  if (!apiKey) {
    throw new Error(`Tài khoản "${label}" chưa có API Key hợp lệ.`);
  }

  const startedAt = Date.now();
  const testModels = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen'];
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  let lastErr: any = null;
  let lastModel = testModels[0];

  for (let mIdx = 0; mIdx < testModels.length; mIdx += 1) {
    const testModel = testModels[mIdx];
    lastModel = testModel;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await ai.models.generateContent({
          model: testModel,
          contents: 'Reply with OK only.',
        });
        const latencyMs = Date.now() - startedAt;
        const reply = String(res.text || '').trim();
        if (!reply) {
          throw new Error('API phản hồi rỗng.');
        }
        recordGeminiAccountUsage(id, true, { latencyMs });
        const updated = listGeminiAccountsPublic().find((a) => a.id === id)!;
        return {
          ok: true,
          account: updated,
          latencyMs,
          model: testModel,
          message: `Kết nối thành công tới ${testModel} (${latencyMs}ms) · Hạn mức khả dụng.`,
        };
      } catch (err: any) {
        lastErr = err;
        const errLower = String(err?.message || err || '').toLowerCase();
        const isModelUnavailableErr =
          errLower.includes('404') ||
          errLower.includes('not found') ||
          errLower.includes('not supported') ||
          errLower.includes('no longer available') ||
          errLower.includes('không còn có sẵn') ||
          errLower.includes('new users');

        if (isGeminiTransientOverloadError(err)) {
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 1100));
            continue;
          }
          // Try next backup model on 503 spike
          break;
        }
        if (isModelUnavailableErr) {
          break;
        }
        // Auth / Quota / Fatal errors: stop immediately
        mIdx = testModels.length;
        break;
      }
    }
  }

  const latencyMs = Date.now() - startedAt;
  const raw = String(lastErr?.message || lastErr || 'Lỗi kết nối Gemini API');
  const lower = raw.toLowerCase();
  let friendly = formatFriendlyGeminiError(lastErr);
  if (isGeminiTransientOverloadError(lastErr)) {
    friendly =
      'Máy chủ Google Gemini đang quá tải tạm thời (503 UNAVAILABLE) trên cả model chính và dự phòng. API Key vẫn hợp lệ — vui lòng đợi vài giây rồi thử kiểm tra lại.';
  } else if (lower.includes('429') || lower.includes('resource_exhausted') || lower.includes('quota')) {
    friendly = 'Chạm hạn mức hoặc hết quota (HTTP 429 RESOURCE_EXHAUSTED). Hãy đổi key khác hoặc kiểm tra billing.';
  } else if (lower.includes('api_key_invalid') || lower.includes('401') || lower.includes('403') || lower.includes('permission_denied')) {
    friendly = 'API Key không hợp lệ hoặc không có quyền truy cập (401/403).';
  }
  recordGeminiAccountUsage(id, false, { latencyMs, errorMsg: friendly });
  const updated = listGeminiAccountsPublic().find((a) => a.id === id)!;
  return {
    ok: false,
    account: updated,
    latencyMs,
    model: lastModel,
    message: friendly,
  };
}

export interface CloudSyncGeminiAccountInput {
  id?: string;
  label: string;
  apiKey: string;
  enabled?: boolean;
  isChairman?: boolean;
  note?: string;
  preferredModel?: string;
}

export function syncGeminiAccountsFromCloud(payload: {
  accounts?: CloudSyncGeminiAccountInput[];
  chairmanAccountId?: string;
  envDefaultEnabled?: boolean;
  envDefaultLabel?: string;
  envDefaultNote?: string;
}): {
  syncedCount: number;
  addedCount: number;
  accounts: GeminiAccountPublic[];
  summary: ReturnType<typeof getGeminiPoolSummary>;
} {
  const incomingList = Array.isArray(payload.accounts) ? payload.accounts.slice(0, 50) : [];
  const validIdRegex = /^[a-zA-Z0-9_-]{1,128}$/;
  const now = Date.now();
  let addedCount = 0;
  let syncedCount = 0;

  for (const item of incomingList) {
    if (!item || typeof item !== 'object') continue;
    const label = String(item.label || '').trim().slice(0, 120);
    const apiKey = String(item.apiKey || '').trim();
    if (!label || apiKey.length < 16 || apiKey.length > 256) continue;

    const rawPreferred = String(item.preferredModel || 'gemini-3.5-flash').trim().slice(0, 80);
    const preferredModel =
      !rawPreferred || rawPreferred === 'gemini-4-hydrogen' ? 'gemini-3.5-flash' : rawPreferred;
    const note = typeof item.note === 'string' && item.note.trim() ? item.note.trim().slice(0, 300) : undefined;
    const enabled = typeof item.enabled === 'boolean' ? item.enabled : true;
    const cleanId =
      typeof item.id === 'string' && validIdRegex.test(item.id.trim())
        ? item.id.trim()
        : `gem_${now}_${crypto.randomBytes(2).toString('hex')}`;

    const existing = poolStore.accounts.find(
      (a) => a.id === cleanId || a.apiKey.trim() === apiKey
    );

    if (existing) {
      existing.label = label;
      existing.apiKey = apiKey;
      existing.enabled = enabled;
      existing.note = note;
      existing.preferredModel = preferredModel;
      existing.updatedAt = now;
      syncedCount += 1;
    } else {
      poolStore.accounts.push({
        id: cleanId,
        label,
        apiKey,
        enabled,
        isChairman: item.isChairman === true,
        note,
        preferredModel,
        status: 'untested',
        requestsCount: 0,
        successCount: 0,
        errorCount: 0,
        createdAt: now,
        updatedAt: now,
      });
      addedCount += 1;
      syncedCount += 1;
    }
  }

  if (typeof payload.envDefaultEnabled === 'boolean') {
    poolStore.envDefaultEnabled = payload.envDefaultEnabled;
  }
  if (typeof payload.envDefaultLabel === 'string' && payload.envDefaultLabel.trim()) {
    poolStore.envDefaultLabel = payload.envDefaultLabel.trim().slice(0, 120);
  }
  if (typeof payload.envDefaultNote === 'string') {
    poolStore.envDefaultNote = payload.envDefaultNote.trim().slice(0, 300) || undefined;
  }

  const requestedChairman =
    typeof payload.chairmanAccountId === 'string' && validIdRegex.test(payload.chairmanAccountId.trim())
      ? payload.chairmanAccountId.trim()
      : '';
  if (requestedChairman) {
    const exists =
      (requestedChairman === ENV_DEFAULT_GEMINI_ACCOUNT_ID && hasEnvDefaultKey()) ||
      poolStore.accounts.some((a) => a.id === requestedChairman);
    if (exists) {
      poolStore.chairmanAccountId = requestedChairman;
    }
  }

  // Prune any keyless/corrupted placeholder accounts
  poolStore.accounts = poolStore.accounts.filter(
    (a) => a && typeof a.apiKey === 'string' && a.apiKey.trim().length >= 16
  );

  const effectiveChairman = resolveEffectiveChairmanId();
  for (const a of poolStore.accounts) {
    a.isChairman = a.id === effectiveChairman;
  }

  savePoolStore();

  return {
    syncedCount,
    addedCount,
    accounts: listGeminiAccountsPublic(),
    summary: getGeminiPoolSummary(),
  };
}

export function getGeminiPoolSummary(): {
  total: number;
  enabled: number;
  healthy: number;
  chairmanAccountId: string;
  chairmanLabel: string;
} {
  const accounts = listGeminiAccountsPublic();
  const chairman = accounts.find((a) => a.isChairman);
  return {
    total: accounts.length,
    enabled: accounts.filter((a) => a.enabled).length,
    healthy: accounts.filter((a) => a.enabled && (a.status === 'healthy' || a.status === 'untested')).length,
    chairmanAccountId: chairman?.id || resolveEffectiveChairmanId(),
    chairmanLabel: chairman?.label || 'Gemini Chủ tịch',
  };
}
