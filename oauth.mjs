import { createHash } from 'node:crypto';
import { errorResult, responseJson, RequestError } from './upstream.mjs';

export const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
export const TOKEN_URL = 'https://auth.x.ai/oauth2/token';
const pending = new Map();
const refreshes = new Map();

export function credentialKey(id) {
  return 'oauth/' + id;
}

export function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex');
}

function jwtExpiry(value) {
  try {
    const exp = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8')).exp;
    return Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    return null;
  }
}

export function field(value) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || !value.trim() || /\s/.test(value.trim())) {
    throw Error('OAuth 凭证字段格式无效');
  }
  return value.trim();
}

export function parseCredential(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || raw.length > 32768) throw Error('请输入 Grok Build OAuth 凭证');
  let token;
  if (raw.startsWith('{')) {
    try { token = JSON.parse(raw); }
    catch { throw Error('OAuth 凭证 JSON 格式无效'); }
  } else if (/^(?:access_token|bearer)\s*[=: ]\s*/i.test(raw)) {
    token = { access_token: raw.replace(/^(?:access_token|bearer)\s*[=: ]\s*/i, '') };
  } else if (/^[\w-]+\.[\w-]+\.[\w-]+$/.test(raw) || /^xai-/i.test(raw)) {
    token = { access_token: raw };
  } else {
    token = { refresh_token: raw.replace(/^(?:rt|refresh_token)\s*=\s*/i, '') };
  }
  const refresh_token = field(token.refresh_token);
  const access_token = field(token.access_token);
  if (!refresh_token && !access_token) throw Error('OAuth 凭证缺少 refresh_token 或 access_token');
  const time = typeof token.expires_at === 'string' && !/^\d+$/.test(token.expires_at)
    ? Date.parse(token.expires_at) : Number(token.expires_at);
  return {
    refresh_token, access_token, client_id: field(token.client_id) || CLIENT_ID,
    expires_at: time > 0 && Number.isFinite(time)
      ? (time < 1e12 ? time * 1000 : time) : jwtExpiry(access_token),
  };
}

export function discardPending(revision) {
  pending.delete(revision);
}

export async function accessToken(ctx, account, rejectedToken) {
  const key = credentialKey(account.id);
  const revision = account.revision;
  const current = ctx.store.read(key);
  if (!current || current.revision !== revision) {
    throw new RequestError(409, 'ACCOUNT_CHANGED', 'Grok Build 账号凭证已变更');
  }
  const state = pending.get(revision) || current;
  if (!pending.has(revision) && state.access_token && state.access_token !== rejectedToken &&
      (!state.refresh_token || state.expires_at == null || state.expires_at > Date.now() + 60000)) {
    return state.access_token;
  }
  if (!state.refresh_token) {
    throw new RequestError(401, 'OAUTH_REQUIRED', 'Grok Build access_token 已失效，请更新授权');
  }
  let refresh = refreshes.get(revision);
  if (!refresh) {
    refresh = (async () => {
      let next = pending.get(revision);
      if (!next) {
        const form = new URLSearchParams({
          grant_type: 'refresh_token', client_id: state.client_id, refresh_token: state.refresh_token,
        });
        const response = await fetch(TOKEN_URL, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: form,
        });
        if (!response.ok) throw await errorResult(response, 'oauth');
        const data = await responseJson(response);
        const nextAccess = field(data?.access_token);
        if (!nextAccess) throw new RequestError(502, 'OAUTH_PROTOCOL', 'Grok Build OAuth 响应缺少访问凭证');
        const expires = Number(data.expires_in);
        next = {
          ...state, access_token: nextAccess, refresh_token: field(data.refresh_token) || state.refresh_token,
          expires_at: Date.now() + (Number.isFinite(expires) && expires > 0 ? expires : 3600) * 1000,
        };
      }
      if (ctx.store.read(key)?.revision !== revision) {
        throw new RequestError(409, 'ACCOUNT_CHANGED', 'Grok Build 账号凭证已变更');
      }
      pending.set(revision, next);
      ctx.store.save(key, next);
      pending.delete(revision);
      return next.access_token;
    })().finally(() => refreshes.delete(revision));
    refreshes.set(revision, refresh);
  }
  return refresh;
}
