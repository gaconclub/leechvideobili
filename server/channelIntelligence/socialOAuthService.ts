import crypto from 'crypto';
import type { Request, Response } from 'express';
import type {
  CiOAuthProviderReadiness,
  CiPlatformId,
  CiSocialAccount,
  CiSocialAccountStatus,
} from '../../src/types/channelIntelligence';
import {
  appendCiAuditLog,
  deleteCiSocialAccount,
  findCiSocialAccountByExternalId,
  generateCiId,
  getCiProjectById,
  getCiSocialAccountById,
  getCiSocialTokenEncrypted,
  saveCiSocialAccount,
  saveCiSocialTokenEncrypted,
  updateCiSocialAccountRecord,
} from './store';

export interface CiDecryptedSocialTokenPayload {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  pageId?: string;
  pageAccessToken?: string;
  obtainedAt: string;
}

interface PendingOAuthState {
  state: string;
  nonceHash: string;
  ownerId: string;
  projectId: string | null;
  platform: CiPlatformId;
  callbackUrl: string;
  codeVerifier?: string;
  expiresAt: number;
}

const STATE_COOKIE_NAME = 'ci_oauth_state_nonce';
const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;

declare global {
  // eslint-disable-next-line no-var
  var __ciSocialOAuthPendingStates: Map<string, PendingOAuthState> | undefined;
}

const pendingStates: Map<string, PendingOAuthState> =
  globalThis.__ciSocialOAuthPendingStates ??
  (globalThis.__ciSocialOAuthPendingStates = new Map<string, PendingOAuthState>());

function pruneExpiredStates(): void {
  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAt <= now) {
      pendingStates.delete(k);
    }
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }
}

export function isValidSocialPlatform(val: string): val is CiPlatformId {
  return val === 'youtube' || val === 'tiktok' || val === 'facebook';
}

const LOCAL_LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/i;

function getAppBaseUrl(req?: Request): string {
  const raw = String(process.env['APP_URL'] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  if (raw && /^https?:\/\//i.test(raw) && !raw.includes('MY_APP_URL')) {
    return raw.replace(/\/+$/, '');
  }
  // Detect the exact host/protocol from the incoming request (supports localhost,
  // 127.0.0.1, ngrok, Cloudflare Tunnel, and reverse proxies when APP_URL is unset).
  if (req) {
    const rawHost = String(req.get('x-forwarded-host') || req.get('host') || '')
      .split(',')[0]
      .trim();
    if (rawHost) {
      const forwardedProto = String(req.get('x-forwarded-proto') || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      if (LOCAL_LOOPBACK_HOST_RE.test(rawHost)) {
        const proto = forwardedProto === 'https' ? 'https' : 'http';
        return `${proto}://${rawHost.toLowerCase()}`;
      }
      const proto = forwardedProto === 'http' ? 'http' : 'https';
      return `${proto}://${rawHost}`;
    }
  }
  const port = process.env['PORT'] || '6868';
  return `http://localhost:${port}`;
}

export function getSocialOAuthCallbackUrl(platform: CiPlatformId, req?: Request): string {
  const overrideEnvName =
    platform === 'tiktok'
      ? 'TIKTOK_REDIRECT_URI'
      : platform === 'youtube'
        ? 'YOUTUBE_REDIRECT_URI'
        : 'FACEBOOK_REDIRECT_URI';
  const explicitOverride = String(process.env[overrideEnvName] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  if (explicitOverride && /^https?:\/\//i.test(explicitOverride)) {
    return explicitOverride;
  }
  return `${getAppBaseUrl(req)}/auth/ci-social/${platform}/callback`;
}

function getEncryptionKey(): Buffer {
  const seed =
    process.env['CI_TOKEN_ENCRYPTION_KEY'] ||
    process.env['YOUTUBE_CLIENT_SECRET'] ||
    process.env['APP_URL'] ||
    `${process.cwd()}:gaconpro-ci-social-vault-v1`;
  return crypto.createHash('sha256').update(seed).digest();
}

export function encryptSocialTokenPayload(
  accountId: string,
  ownerId: string,
  platform: CiPlatformId,
  payload: CiDecryptedSocialTokenPayload
): void {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();

  saveCiSocialTokenEncrypted({
    accountId,
    ownerId,
    platform,
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
    updatedAt: new Date().toISOString(),
  });
}

export function getDecryptedSocialToken(
  ownerId: string,
  accountId: string
): CiDecryptedSocialTokenPayload | null {
  const rec = getCiSocialTokenEncrypted(ownerId, accountId);
  if (!rec) return null;
  try {
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(rec.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(rec.authTag, 'base64'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(rec.ciphertext, 'base64')),
      decipher.final(),
    ]);
    const parsed = JSON.parse(decrypted.toString('utf8'));
    if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      return null;
    }
    return parsed as CiDecryptedSocialTokenPayload;
  } catch {
    return null;
  }
}

function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

interface ProviderConfig {
  platform: CiPlatformId;
  displayName: string;
  clientIdEnv: string;
  clientSecretEnv: string;
  scopes: string[];
  developerConsoleUrl: string;
  setupHint: string;
}

const PROVIDER_CONFIGS: Record<CiPlatformId, ProviderConfig> = {
  youtube: {
    platform: 'youtube',
    displayName: 'YouTube (Google OAuth 2.0)',
    clientIdEnv: 'YOUTUBE_CLIENT_ID',
    clientSecretEnv: 'YOUTUBE_CLIENT_SECRET',
    scopes: [
      'https://www.googleapis.com/auth/youtube.readonly',
      'https://www.googleapis.com/auth/youtube.upload',
    ],
    developerConsoleUrl: 'https://console.cloud.google.com/apis/credentials',
    setupHint:
      'Bật YouTube Data API v3, tạo OAuth 2.0 Client ID (Web application) và thêm Callback URL vào Authorized redirect URIs.',
  },
  tiktok: {
    platform: 'tiktok',
    displayName: 'TikTok Content Posting API (v2)',
    clientIdEnv: 'TIKTOK_CLIENT_KEY',
    clientSecretEnv: 'TIKTOK_CLIENT_SECRET',
    scopes: [
      'user.info.basic',
      'user.info.profile',
      'user.info.stats',
      'video.list',
      'video.upload',
      'video.publish',
    ],
    developerConsoleUrl: 'https://developers.tiktok.com/apps',
    setupHint:
      'Trong TikTok Sandbox, bật đủ 3 sản phẩm: Login Kit (Desktop cho localhost / Web cho HTTPS), Display API (lấy tên @username, follower & danh sách video) và Content Posting API (đăng video). Dùng Client Key Sandbox (sbaw...) và thêm nick vào Target Users.',
  },
  facebook: {
    platform: 'facebook',
    displayName: 'Facebook Pages & Reels (Graph API v21)',
    clientIdEnv: 'FACEBOOK_APP_ID',
    clientSecretEnv: 'FACEBOOK_APP_SECRET',
    scopes: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
    developerConsoleUrl: 'https://developers.facebook.com/apps/',
    setupHint:
      'Bật Facebook Login for Business, thêm Callback URL vào Valid OAuth Redirect URIs và cấp quyền quản lý Trang.',
  },
};

function resolveProviderScopes(platform: CiPlatformId): string[] {
  const cfg = PROVIDER_CONFIGS[platform];
  if (platform === 'tiktok') {
    const custom = String(process.env['TIKTOK_SCOPES'] || '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .trim();
    if (custom) {
      const parsed = custom
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsed.length > 0) return parsed;
    }
  }
  return cfg.scopes;
}

export async function fetchTikTokUserProfile(
  accessToken: string,
  grantedScopes: string[] = []
): Promise<{
  openId: string;
  displayName: string;
  username: string;
  avatarUrl: string;
  profileDeepLink: string;
  followerCount: number | null;
  likesCount: number | null;
  videoCount: number | null;
}> {
  const scopeSet = new Set(grantedScopes.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const fields = ['open_id', 'display_name', 'avatar_url'];
  if (scopeSet.has('user.info.profile')) {
    fields.push('username', 'profile_deep_link');
  }
  if (scopeSet.has('user.info.stats')) {
    fields.push('follower_count', 'likes_count', 'video_count');
  }

  const queryUser = async (fieldList: string[]) => {
    const res = await fetch(
      `https://open.tiktokapis.com/v2/user/info/?fields=${encodeURIComponent(fieldList.join(','))}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      }
    );
    const json: any = await res.json().catch(() => ({}));
    const errCode = String(json?.error?.code || '').toLowerCase();
    const ok = res.ok && (!errCode || errCode === 'ok') && Boolean(json?.data?.user);
    return { ok, user: json?.data?.user || null, json };
  };

  let result = await queryUser(fields);
  // TikTok rejects the entire /v2/user/info/ call if even one requested field's scope is missing.
  // Always fall back to user.info.basic-only fields so display_name & avatar_url still load!
  if (!result.ok && fields.length > 3) {
    result = await queryUser(['open_id', 'display_name', 'avatar_url']);
  }

  const u = result.user || {};
  return {
    openId: String(u.open_id || '').trim(),
    displayName: String(u.display_name || '').trim(),
    username: String(u.username || '').trim().replace(/^@+/, ''),
    avatarUrl: String(u.avatar_url || u.avatar_url_100 || u.avatar_large_url || '').trim(),
    profileDeepLink: String(u.profile_deep_link || '').trim(),
    followerCount: typeof u.follower_count === 'number' ? u.follower_count : null,
    likesCount: typeof u.likes_count === 'number' ? u.likes_count : null,
    videoCount: typeof u.video_count === 'number' ? u.video_count : null,
  };
}

export function getSocialOAuthProvidersReadiness(req?: Request): CiOAuthProviderReadiness[] {
  return (['youtube', 'tiktok', 'facebook'] as CiPlatformId[]).map((platform) => {
    const cfg = PROVIDER_CONFIGS[platform];
    const clientId = String(process.env[cfg.clientIdEnv] || '').trim();
    const clientSecret = String(process.env[cfg.clientSecretEnv] || '').trim();
    const missingEnvKeys: string[] = [];
    if (!clientId) missingEnvKeys.push(cfg.clientIdEnv);
    if (!clientSecret) missingEnvKeys.push(cfg.clientSecretEnv);
    return {
      platform,
      displayName: cfg.displayName,
      configured: missingEnvKeys.length === 0,
      missingEnvKeys,
      callbackUrl: getSocialOAuthCallbackUrl(platform, req),
      scopes: resolveProviderScopes(platform),
      developerConsoleUrl: cfg.developerConsoleUrl,
      setupHint: cfg.setupHint,
    };
  });
}

export function buildSocialOAuthAuthorizationUrl(params: {
  ownerId: string;
  platform: CiPlatformId;
  projectId: string | null;
  req: Request;
  res: Response;
}): { url: string; callbackUrl: string } {
  const cfg = PROVIDER_CONFIGS[params.platform];
  const clientId = String(process.env[cfg.clientIdEnv] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  const clientSecret = String(process.env[cfg.clientSecretEnv] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();

  if (!clientId || !clientSecret) {
    throw new Error(
      `Chưa cấu hình khóa OAuth cho ${cfg.displayName}. Vui lòng thêm ${cfg.clientIdEnv} và ${cfg.clientSecretEnv} trong Settings > Secrets.`
    );
  }
  if (params.platform === 'tiktok' && /^\d+$/.test(clientId)) {
    throw new Error(
      'TIKTOK_CLIENT_KEY đang là chuỗi số (App ID). Vui lòng nhập đúng "Client Key" dạng chữ+số (VD: sbaw... trong Sandbox hoặc aw... trong Production) từ TikTok Developer Portal.'
    );
  }

  if (params.projectId) {
    const proj = getCiProjectById(params.ownerId, params.projectId);
    if (!proj) {
      throw new Error('Không tìm thấy dự án đích để liên kết tài khoản mạng xã hội.');
    }
  }

  pruneExpiredStates();
  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(24).toString('base64url');
  const nonceHash = crypto.createHash('sha256').update(nonce).digest('hex');
  const callbackUrl = getSocialOAuthCallbackUrl(params.platform, params.req);

  const isLoopbackCallback = (() => {
    try {
      const u = new URL(callbackUrl);
      const host = u.hostname.toLowerCase();
      return host === 'localhost' || host === '127.0.0.1';
    } catch {
      return false;
    }
  })();

  // TikTok Login Kit for Desktop (localhost / 127.0.0.1) requires PKCE with SHA-256 HEX code_challenge
  // per https://developers.tiktok.com/docs/en/login-kit-desktop
  const useTikTokDesktopPkce =
    params.platform === 'tiktok' &&
    (isLoopbackCallback ||
      String(process.env['TIKTOK_OAUTH_MODE'] || '').trim().toLowerCase() === 'desktop');

  let codeVerifier: string | undefined;
  let codeChallenge: string | undefined;
  if (useTikTokDesktopPkce) {
    // 64 unreserved chars ([A-Za-z0-9-_]), within TikTok's 43-128 char requirement
    codeVerifier = crypto.randomBytes(48).toString('base64url');
    // TikTok Desktop PKCE explicitly requires lowercase HEX of SHA-256 (NOT base64url)
    codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('hex');
  }

  pendingStates.set(state, {
    state,
    nonceHash,
    ownerId: params.ownerId,
    projectId: params.projectId,
    platform: params.platform,
    callbackUrl,
    codeVerifier,
    expiresAt: Date.now() + STATE_TTL_MS,
  });

  // Bind state to initiating browser session via HttpOnly cookie
  // (SameSite=None; Secure on HTTPS iframe/tunnel; SameSite=Lax on local HTTP loopback)
  const isHttps = callbackUrl.startsWith('https://');
  params.res.cookie(STATE_COOKIE_NAME, nonce, {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? 'none' : 'lax',
    path: '/auth/ci-social',
    maxAge: STATE_TTL_MS,
  });

  let authUrl = '';
  if (params.platform === 'youtube') {
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope: cfg.scopes.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
  } else if (params.platform === 'tiktok') {
    const q = new URLSearchParams({
      client_key: clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope: resolveProviderScopes('tiktok').join(','),
      state,
      ...(codeChallenge
        ? {
            code_challenge: codeChallenge,
            code_challenge_method: 'S256',
          }
        : {}),
    });
    authUrl = `https://www.tiktok.com/v2/auth/authorize/?${q.toString()}`;
  } else {
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope: cfg.scopes.join(','),
      state,
    });
    authUrl = `https://www.facebook.com/v21.0/dialog/oauth?${q.toString()}`;
  }

  return { url: authUrl, callbackUrl };
}

function escapeHtmlText(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderOAuthCallbackHtml(payload: {
  type: 'CI_OAUTH_SUCCESS' | 'CI_OAUTH_ERROR';
  platform: string;
  accountId?: string;
  displayName?: string;
  error?: string;
}): string {
  const isSuccess = payload.type === 'CI_OAUTH_SUCCESS';
  const safePayload = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const titleText = isSuccess
    ? 'Kết nối tài khoản thành công'
    : 'Không thể hoàn tất kết nối OAuth';
  const safeMessage = isSuccess
    ? 'Đang đóng cửa sổ và cập nhật danh sách tài khoản...'
    : escapeHtmlText(String(payload.error || 'Phiên xác thực không hợp lệ hoặc đã hết hạn.'));

  return `<!DOCTYPE html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${titleText}</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#0f172a;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px;">
  <div style="max-width:460px;background:#1e293b;border:1px solid ${isSuccess ? '#10b981' : '#f43f5e'};border-radius:12px;padding:22px 24px;text-align:center;">
    <h2 style="margin:0 0 10px;font-size:16px;font-weight:600;color:${isSuccess ? '#6ee7b7' : '#fda4af'};">${titleText}</h2>
    <p style="margin:0;font-size:13px;color:#cbd5e1;line-height:1.6;word-break:break-word;">${safeMessage}</p>
    ${
      isSuccess
        ? ''
        : '<button type="button" onclick="window.close()" style="margin-top:16px;padding:8px 16px;border-radius:8px;border:1px solid #475569;background:#334155;color:#f8fafc;font-size:12px;font-weight:600;cursor:pointer;">Đóng cửa sổ này</button>'
    }
  </div>
  <script>
    (function() {
      var msg = ${safePayload};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(msg, window.location.origin);
        }
      } catch (e) {}
      if (msg.type === 'CI_OAUTH_SUCCESS') {
        setTimeout(function() { window.close(); }, 600);
      }
    })();
  </script>
</body>
</html>`;
}

async function exchangeOAuthCodeForProfile(params: {
  platform: CiPlatformId;
  code: string;
  callbackUrl: string;
  codeVerifier?: string;
}): Promise<{
  externalAccountId: string;
  displayName: string;
  handle: string;
  avatarUrl: string;
  followerCount: number | null;
  scopes: string[];
  tokenExpiresAt: string | null;
  tokenPayload: CiDecryptedSocialTokenPayload;
  warningNote: string;
}> {
  const cfg = PROVIDER_CONFIGS[params.platform];
  const clientId = String(process.env[cfg.clientIdEnv] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  const clientSecret = String(process.env[cfg.clientSecretEnv] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  const nowIso = new Date().toISOString();

  if (params.platform === 'youtube') {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: params.code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: params.callbackUrl,
        grant_type: 'authorization_code',
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      const errCode = String(tokenJson.error || '');
      const errDesc = String(tokenJson.error_description || '');
      if (errCode === 'redirect_uri_mismatch') {
        throw new Error(
          `Sai Redirect URI trên Google Cloud Console. Hãy thêm chính xác URL sau vào Authorized redirect URIs: ${params.callbackUrl}`
        );
      }
      if (errCode === 'invalid_client' || errCode === 'unauthorized_client') {
        throw new Error(
          `YOUTUBE_CLIENT_ID hoặc YOUTUBE_CLIENT_SECRET không hợp lệ (${errDesc || errCode}). Vui lòng kiểm tra lại cấu hình không bị dư khoảng trắng/dấu ngoặc.`
        );
      }
      throw new Error(
        `YouTube OAuth không trả về access token (${errDesc || errCode || tokenRes.status}).`
      );
    }

    const channelRes = await fetch(
      'https://www.googleapis.com/youtube/v3/channels?part=snippet,statistics&mine=true',
      {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
        signal: AbortSignal.timeout(15_000),
      }
    );
    const channelJson: any = await channelRes.json().catch(() => ({}));
    const item = Array.isArray(channelJson?.items) ? channelJson.items[0] : null;
    if (!channelRes.ok || !item) {
      const apiErrMsg = String(channelJson?.error?.message || '');
      if (
        channelRes.status === 403 &&
        /has not been used in project|is disabled|accessNotConfigured/i.test(apiErrMsg)
      ) {
        throw new Error(
          'Bạn chưa bật "YouTube Data API v3" trong Google Cloud Console. Hãy vào APIs & Services → Library → tìm "YouTube Data API v3" → bấm Enable, chờ 1 phút rồi kết nối lại.'
        );
      }
      if (channelRes.ok && !item) {
        throw new Error(
          'Tài khoản Google vừa đăng nhập chưa có kênh YouTube. Hãy mở youtube.com tạo kênh (hoặc chọn đúng tài khoản/Brand Account có kênh) rồi thử kết nối lại.'
        );
      }
      throw new Error(
        `Không thể đọc thông tin kênh YouTube (${apiErrMsg || `HTTP ${channelRes.status}`}).`
      );
    }

    const expiresIn = Number(tokenJson.expires_in) || 3600;
    const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    const grantedScopes =
      typeof tokenJson.scope === 'string'
        ? tokenJson.scope.split(/\s+/).filter(Boolean)
        : cfg.scopes;

    return {
      externalAccountId: String(item.id),
      displayName: String(item.snippet?.title || 'YouTube Channel'),
      handle: String(item.snippet?.customUrl || item.id),
      avatarUrl: String(
        item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || ''
      ),
      followerCount: item.statistics?.subscriberCount
        ? Number(item.statistics.subscriberCount)
        : null,
      scopes: grantedScopes,
      tokenExpiresAt,
      tokenPayload: {
        accessToken: String(tokenJson.access_token),
        refreshToken: tokenJson.refresh_token ? String(tokenJson.refresh_token) : undefined,
        tokenType: String(tokenJson.token_type || 'Bearer'),
        obtainedAt: nowIso,
      },
      warningNote: '',
    };
  }

  if (params.platform === 'tiktok') {
    const tokenRes = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_key: clientId,
        client_secret: clientSecret,
        code: params.code,
        grant_type: 'authorization_code',
        redirect_uri: params.callbackUrl,
        ...(params.codeVerifier ? { code_verifier: params.codeVerifier } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenJson.access_token) {
      throw new Error(
        `TikTok OAuth thất bại (${tokenJson.error_description || tokenJson.error || tokenRes.status}).`
      );
    }

    const expiresIn = Number(tokenJson.expires_in) || 86400;
    const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    const grantedScopes =
      typeof tokenJson.scope === 'string'
        ? tokenJson.scope.split(/[,\s]+/).filter(Boolean)
        : resolveProviderScopes('tiktok');

    const profile = await fetchTikTokUserProfile(String(tokenJson.access_token), grantedScopes);
    const openId = String(profile.openId || tokenJson.open_id || '');
    if (!openId) {
      throw new Error('Không thể đọc TikTok open_id từ hồ sơ tài khoản.');
    }

    const resolvedDisplayName =
      profile.displayName || profile.username || `TikTok ${openId.slice(0, 8)}`;
    const resolvedHandle = profile.username
      ? `@${profile.username}`
      : `@${(profile.displayName || openId.slice(0, 10)).replace(/\s+/g, '')}`;

    return {
      externalAccountId: openId,
      displayName: resolvedDisplayName,
      handle: resolvedHandle,
      avatarUrl: profile.avatarUrl,
      followerCount: profile.followerCount,
      scopes: grantedScopes,
      tokenExpiresAt,
      tokenPayload: {
        accessToken: String(tokenJson.access_token),
        refreshToken: tokenJson.refresh_token ? String(tokenJson.refresh_token) : undefined,
        tokenType: String(tokenJson.token_type || 'Bearer'),
        obtainedAt: nowIso,
      },
      warningNote: '',
    };
  }

  // Facebook Graph API v21.0
  const tokenQuery = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: params.callbackUrl,
    code: params.code,
  });
  const tokenRes = await fetch(
    `https://graph.facebook.com/v21.0/oauth/access_token?${tokenQuery.toString()}`,
    { signal: AbortSignal.timeout(15_000) }
  );
  const tokenJson: any = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(
      `Facebook OAuth thất bại (${tokenJson?.error?.message || tokenRes.status}).`
    );
  }

  const userToken = String(tokenJson.access_token);
  const expiresIn = Number(tokenJson.expires_in) || 5184000;
  const tokenExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();

  // Prefer managed Facebook Page (required for Graph video publishing)
  const pagesRes = await fetch(
    `https://graph.facebook.com/v21.0/me/accounts?fields=id,name,fan_count,access_token,picture&access_token=${encodeURIComponent(userToken)}`,
    { signal: AbortSignal.timeout(15_000) }
  );
  const pagesJson: any = await pagesRes.json().catch(() => ({}));
  const firstPage = Array.isArray(pagesJson?.data) ? pagesJson.data[0] : null;

  if (firstPage?.id) {
    return {
      externalAccountId: String(firstPage.id),
      displayName: String(firstPage.name || 'Facebook Page'),
      handle: `page:${firstPage.id}`,
      avatarUrl: String(firstPage.picture?.data?.url || ''),
      followerCount: typeof firstPage.fan_count === 'number' ? firstPage.fan_count : null,
      scopes: cfg.scopes,
      tokenExpiresAt,
      tokenPayload: {
        accessToken: userToken,
        pageId: String(firstPage.id),
        pageAccessToken: firstPage.access_token ? String(firstPage.access_token) : undefined,
        tokenType: 'Bearer',
        obtainedAt: nowIso,
      },
      warningNote: '',
    };
  }

  // Fallback to personal profile metadata with explicit warning that a Page is needed for publishing
  const meRes = await fetch(
    `https://graph.facebook.com/v21.0/me?fields=id,name,picture&access_token=${encodeURIComponent(userToken)}`,
    { signal: AbortSignal.timeout(15_000) }
  );
  const meJson: any = await meRes.json().catch(() => ({}));
  if (!meRes.ok || !meJson.id) {
    throw new Error(
      `Không thể đọc hồ sơ Facebook (${meJson?.error?.message || meRes.status}).`
    );
  }

  return {
    externalAccountId: String(meJson.id),
    displayName: String(meJson.name || 'Facebook Account'),
    handle: `fb:${meJson.id}`,
    avatarUrl: String(meJson.picture?.data?.url || ''),
    followerCount: null,
    scopes: cfg.scopes,
    tokenExpiresAt,
    tokenPayload: {
      accessToken: userToken,
      tokenType: 'Bearer',
      obtainedAt: nowIso,
    },
    warningNote:
      'Tài khoản chưa chọn Facebook Page được quản lý — cần cấp quyền Trang (pages_manage_posts) để đăng video.',
  };
}

export async function handleCiSocialOAuthCallback(req: Request, res: Response): Promise<void> {
  const platformParam = String(req.params.platform || '').trim().toLowerCase();
  const isHttps = isValidSocialPlatform(platformParam)
    ? getSocialOAuthCallbackUrl(platformParam, req).startsWith('https://')
    : getAppBaseUrl(req).startsWith('https://');
  const clearNonceCookie = () => {
    res.clearCookie(STATE_COOKIE_NAME, {
      path: '/auth/ci-social',
      secure: isHttps,
      sameSite: isHttps ? 'none' : 'lax',
    });
  };

  if (!isValidSocialPlatform(platformParam)) {
    clearNonceCookie();
    res
      .status(400)
      .type('html')
      .send(
        renderOAuthCallbackHtml({
          type: 'CI_OAUTH_ERROR',
          platform: platformParam || 'unknown',
          error: 'Nền tảng OAuth không được hỗ trợ.',
        })
      );
    return;
  }

  const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
  const oauthErrorDesc =
    typeof req.query.error_description === 'string' ? req.query.error_description : '';
  if (oauthError) {
    clearNonceCookie();
    console.warn('[CI OAuth Callback] Provider returned error:', platformParam, oauthError, oauthErrorDesc);
    res
      .status(400)
      .type('html')
      .send(
        renderOAuthCallbackHtml({
          type: 'CI_OAUTH_ERROR',
          platform: platformParam,
          error: oauthErrorDesc || `Người dùng từ chối hoặc nhà cung cấp trả lỗi: ${oauthError}`,
        })
      );
    return;
  }

  const code = typeof req.query.code === 'string' ? req.query.code.trim() : '';
  const state = typeof req.query.state === 'string' ? req.query.state.trim() : '';
  const cookies = parseCookieHeader(req.headers.cookie);
  const nonce = cookies[STATE_COOKIE_NAME] || '';

  // Single-use lookup & immediate delete
  const pending = state ? pendingStates.get(state) : undefined;
  if (state) pendingStates.delete(state);
  clearNonceCookie();

  if (!code || !state || !pending || pending.expiresAt <= Date.now() || pending.platform !== platformParam) {
    console.warn('[CI OAuth Callback] Invalid or expired state:', platformParam, { hasCode: !!code, hasState: !!state, hasPending: !!pending });
    res
      .status(400)
      .type('html')
      .send(
        renderOAuthCallbackHtml({
          type: 'CI_OAUTH_ERROR',
          platform: platformParam,
          error: 'Mã xác thực OAuth (state) không hợp lệ hoặc đã hết hạn. Vui lòng thử kết nối lại.',
        })
      );
    return;
  }

  const cookieNonceHash = nonce
    ? crypto.createHash('sha256').update(nonce).digest('hex')
    : '';
  if (!cookieNonceHash || !timingSafeHexEqual(cookieNonceHash, pending.nonceHash)) {
    console.warn('[CI OAuth Callback] CSRF nonce mismatch:', platformParam, { hasCookie: !!nonce, host: req.get('host') });
    res
      .status(400)
      .type('html')
      .send(
        renderOAuthCallbackHtml({
          type: 'CI_OAUTH_ERROR',
          platform: platformParam,
          error:
            'Phiên trình duyệt không khớp với yêu cầu kết nối ban đầu (cookie xác thực bị chặn hoặc khác tên miền localhost/127.0.0.1). Hãy mở ứng dụng đúng địa chỉ Callback URL và cho phép cookie trên trình duyệt rồi thử lại.',
        })
      );
    return;
  }

  try {
    const callbackUrl = pending.callbackUrl || getSocialOAuthCallbackUrl(platformParam, req);
    const exchanged = await exchangeOAuthCodeForProfile({
      platform: platformParam,
      code,
      callbackUrl,
      codeVerifier: pending.codeVerifier,
    });

    const nowIso = new Date().toISOString();
    const existing = findCiSocialAccountByExternalId(
      pending.ownerId,
      platformParam,
      exchanged.externalAccountId
    );
    const accountId = existing?.id || generateCiId('soc');

    const accountRecord: CiSocialAccount = {
      id: accountId,
      ownerId: pending.ownerId,
      projectId: pending.projectId !== null ? pending.projectId : existing?.projectId || null,
      platform: platformParam,
      externalAccountId: exchanged.externalAccountId,
      displayName: exchanged.displayName,
      handle: exchanged.handle,
      avatarUrl: exchanged.avatarUrl,
      followerCount: exchanged.followerCount,
      scopes: exchanged.scopes,
      status: exchanged.warningNote ? 'error' : 'connected',
      tokenExpiresAt: exchanged.tokenExpiresAt,
      hasRefreshToken: Boolean(exchanged.tokenPayload.refreshToken),
      lastCheckedAt: nowIso,
      lastError: exchanged.warningNote,
      connectedAt: existing?.connectedAt || nowIso,
      updatedAt: nowIso,
    };

    saveCiSocialAccount(accountRecord);
    encryptSocialTokenPayload(
      accountRecord.id,
      pending.ownerId,
      platformParam,
      exchanged.tokenPayload
    );

    appendCiAuditLog({
      ownerId: pending.ownerId,
      action: 'SOCIAL_ACCOUNT_CONNECTED',
      targetType: 'social_account',
      targetId: accountRecord.id,
      summary: `Kết nối OAuth thành công tài khoản ${platformParam.toUpperCase()} "${accountRecord.displayName}" (${accountRecord.handle}).`,
    });

    res
      .status(200)
      .type('html')
      .send(
        renderOAuthCallbackHtml({
          type: 'CI_OAUTH_SUCCESS',
          platform: platformParam,
          accountId: accountRecord.id,
          displayName: accountRecord.displayName,
        })
      );
  } catch (err: any) {
    const msg = String(err?.message || 'Lỗi trao đổi OAuth token với nền tảng.');
    console.error('[CI OAuth Callback] Exchange error:', platformParam, msg);
    res
      .status(500)
      .type('html')
      .send(
        renderOAuthCallbackHtml({
          type: 'CI_OAUTH_ERROR',
          platform: platformParam,
          error: msg,
        })
      );
  }
}

export async function refreshSocialAccountHealthOrToken(
  ownerId: string,
  accountId: string
): Promise<CiSocialAccount> {
  const account = getCiSocialAccountById(ownerId, accountId);
  if (!account) {
    throw new Error('Không tìm thấy tài khoản mạng xã hội.');
  }

  const nowIso = new Date().toISOString();
  const decrypted = getDecryptedSocialToken(ownerId, accountId);
  if (!decrypted) {
    const updated = updateCiSocialAccountRecord(ownerId, accountId, {
      status: 'expired',
      lastCheckedAt: nowIso,
      lastError: 'Không tìm thấy token lưu trữ trên máy chủ. Vui lòng kết nối lại OAuth.',
    });
    return updated || account;
  }

  const cfg = PROVIDER_CONFIGS[account.platform];
  const clientId = String(process.env[cfg.clientIdEnv] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  const clientSecret = String(process.env[cfg.clientSecretEnv] || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();

  // Attempt real refresh_token flow for YouTube or TikTok when available and env configured
  if (decrypted.refreshToken && clientId && clientSecret) {
    try {
      if (account.platform === 'youtube') {
        const res = await fetch('https://oauth2.googleapis.com/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: decrypted.refreshToken,
            grant_type: 'refresh_token',
          }),
          signal: AbortSignal.timeout(12_000),
        });
        const json: any = await res.json().catch(() => ({}));
        if (!res.ok || !json.access_token) {
          const updated = updateCiSocialAccountRecord(ownerId, accountId, {
            status: 'expired',
            lastCheckedAt: nowIso,
            lastError: `Làm mới token YouTube thất bại: ${json.error_description || json.error || res.status}.`,
          });
          return updated || account;
        }
        const expiresIn = Number(json.expires_in) || 3600;
        const nextExpiry = new Date(Date.now() + expiresIn * 1000).toISOString();
        encryptSocialTokenPayload(accountId, ownerId, 'youtube', {
          ...decrypted,
          accessToken: String(json.access_token),
          obtainedAt: nowIso,
        });
        const updated = updateCiSocialAccountRecord(ownerId, accountId, {
          status: 'connected',
          tokenExpiresAt: nextExpiry,
          lastCheckedAt: nowIso,
          lastError: '',
        });
        appendCiAuditLog({
          ownerId,
          action: 'SOCIAL_TOKEN_REFRESHED',
          targetType: 'social_account',
          targetId: accountId,
          summary: `Làm mới thành công OAuth token cho kênh YouTube "${account.displayName}".`,
        });
        return updated || account;
      }

      if (account.platform === 'tiktok') {
        const res = await fetch('https://open.tiktokapis.com/v2/oauth/token/', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_key: clientId,
            client_secret: clientSecret,
            grant_type: 'refresh_token',
            refresh_token: decrypted.refreshToken,
          }),
          signal: AbortSignal.timeout(12_000),
        });
        const json: any = await res.json().catch(() => ({}));
        if (!res.ok || !json.access_token) {
          const updated = updateCiSocialAccountRecord(ownerId, accountId, {
            status: 'expired',
            lastCheckedAt: nowIso,
            lastError: `Làm mới token TikTok thất bại: ${json.error_description || json.error || res.status}.`,
          });
          return updated || account;
        }
        const expiresIn = Number(json.expires_in) || 86400;
        const nextExpiry = new Date(Date.now() + expiresIn * 1000).toISOString();
        const refreshedAccessToken = String(json.access_token);
        const refreshedScopes =
          typeof json.scope === 'string'
            ? json.scope.split(/[,\s]+/).filter(Boolean)
            : account.scopes;
        encryptSocialTokenPayload(accountId, ownerId, 'tiktok', {
          ...decrypted,
          accessToken: refreshedAccessToken,
          refreshToken: json.refresh_token ? String(json.refresh_token) : decrypted.refreshToken,
          obtainedAt: nowIso,
        });

        // Also refresh real TikTok display name, @username, avatar, and follower count
        const profile = await fetchTikTokUserProfile(refreshedAccessToken, refreshedScopes).catch(
          () => null
        );
        const nextDisplayName = profile?.displayName || profile?.username || account.displayName;
        const nextHandle = profile?.username
          ? `@${profile.username}`
          : profile?.displayName
            ? `@${profile.displayName.replace(/\s+/g, '')}`
            : account.handle;

        const updated = updateCiSocialAccountRecord(ownerId, accountId, {
          status: 'connected',
          displayName: nextDisplayName,
          handle: nextHandle,
          avatarUrl: profile?.avatarUrl || account.avatarUrl,
          followerCount:
            typeof profile?.followerCount === 'number'
              ? profile.followerCount
              : account.followerCount,
          scopes: refreshedScopes,
          tokenExpiresAt: nextExpiry,
          lastCheckedAt: nowIso,
          lastError: '',
        });
        appendCiAuditLog({
          ownerId,
          action: 'SOCIAL_TOKEN_REFRESHED',
          targetType: 'social_account',
          targetId: accountId,
          summary: `Làm mới thành công OAuth token & hồ sơ cho tài khoản TikTok "${nextDisplayName}".`,
        });
        return updated || account;
      }
    } catch (err: any) {
      const updated = updateCiSocialAccountRecord(ownerId, accountId, {
        status: 'error',
        lastCheckedAt: nowIso,
        lastError: `Lỗi mạng khi làm mới token: ${err?.message || 'Timeout'}`,
      });
      return updated || account;
    }
  }

  // Otherwise evaluate expiration window deterministically
  let nextStatus: CiSocialAccountStatus = account.status;
  let lastError = account.lastError;
  if (account.tokenExpiresAt) {
    const expMs = Date.parse(account.tokenExpiresAt);
    const now = Date.now();
    if (Number.isFinite(expMs)) {
      if (expMs <= now) {
        nextStatus = 'expired';
        lastError = 'Token OAuth đã hết hạn. Cần kết nối lại.';
      } else if (expMs - now <= 48 * 60 * 60 * 1000) {
        nextStatus = 'expiring_soon';
      } else if (!account.lastError) {
        nextStatus = 'connected';
      }
    }
  }

  const updated = updateCiSocialAccountRecord(ownerId, accountId, {
    status: nextStatus,
    lastCheckedAt: nowIso,
    lastError,
  });
  return updated || account;
}

export function disconnectSocialAccount(ownerId: string, accountId: string): boolean {
  const existing = getCiSocialAccountById(ownerId, accountId);
  if (!existing) return false;
  const deleted = deleteCiSocialAccount(ownerId, accountId);
  if (deleted) {
    appendCiAuditLog({
      ownerId,
      action: 'SOCIAL_ACCOUNT_DISCONNECTED',
      targetType: 'social_account',
      targetId: accountId,
      summary: `Ngắt kết nối và hủy token cục bộ tài khoản ${existing.platform.toUpperCase()} "${existing.displayName}".`,
    });
  }
  return deleted;
}
