import { randomUUID } from 'node:crypto';

export const BASE = 'https://cli-chat-proxy.grok.com/v1';
const version = '2.0.15';
const agent = randomUUID();

export class RequestError extends Error {
  constructor(status, code, message, retryAfterMs, cooldownScope) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.cooldownScope = cooldownScope;
  }

  result() {
    const body = { code: this.code, error: this.message };
    if (this.status !== 429) return { status: this.status, body };
    const retryAfterMs = this.retryAfterMs ?? 60000;
    const cooldownScope = this.cooldownScope ?? 'model';
    return {
      status: 429,
      retryable: true,
      retryAfterMs,
      cooldownScope,
      body: { ...body, retryable: true, retryAfterMs, cooldownScope },
    };
  }
}

export async function responseText(response, max) {
  if (!response.body) return '';
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for await (const part of response.body) {
    size += part.byteLength;
    if (size > max) throw new RequestError(502, 'UPSTREAM_SIZE', 'Grok Build 响应超过大小限制');
    text += decoder.decode(part, { stream: true });
  }
  return text + decoder.decode();
}

export async function responseJson(response) {
  try { return JSON.parse(await responseText(response, 8 * 1024 * 1024)); }
  catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(502, 'UPSTREAM_PROTOCOL', 'Grok Build 返回了无效 JSON');
  }
}

export function rateError(headers, detail = '', cooldownScope = 'model') {
  const value = headers.get('retry-after');
  let delay = Number(headers.get('retry-after-ms'));
  if (value) delay = /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  if (!(delay > 0)) {
    const reset = detail.match(/resets?\s+in\s*:?\s*((?:\d+\s*[dhms]\s*)+)/i)?.[1] || '';
    const units = { d: 86400, h: 3600, m: 60, s: 1 };
    delay = [...reset.matchAll(/(\d+)\s*([dhms])/gi)]
      .reduce((ms, [, amount, unit]) => ms + Number(amount) * units[unit.toLowerCase()] * 1000, 0);
  }
  return new RequestError(429, 'RATE_LIMITED', '当前 Grok Build 账号暂时受限，可切换到其他可用账号',
    Number.isFinite(delay) && delay > 0 ? delay : undefined, cooldownScope);
}

export async function errorResult(response, operation) {
  const status = response.status;
  const detail = await responseText(response, 65536).catch(() => null);
  // 读取中断或已受理标识意味着视频可能已提交，不能切号重发。
  if (operation === 'video-create' && [400, 403, 429].includes(status) &&
      (detail === null || /"(?:request_id|task_id|id|accepted|submitted)"\s*:\s*(?:"[^"]+"|true)/.test(detail))) {
    return new RequestError(502, 'SUBMISSION_UNKNOWN', 'Grok Build 可能已受理视频请求');
  }
  const weeklyExhausted = /weekly\s+(?:usage|quota|limit)|usage_pool_exhausted|weekly[_-](?:quota|limit)/i.test(detail || '');
  if (status === 429 || ([400, 403].includes(status) && weeklyExhausted)) {
    return rateError(response.headers, detail || '', weeklyExhausted ? 'account' : 'model');
  }
  if (operation === 'oauth' && [400, 401, 403].includes(status)) {
    return new RequestError(401, 'OAUTH_REQUIRED', 'Grok Build OAuth 授权已失效或无法续期，请重新授权');
  }
  if (status === 401) return new RequestError(401, 'OAUTH_REQUIRED', 'Grok Build 授权无效，请更新凭证');
  if (status === 403) return new RequestError(403, 'ACCOUNT_MODEL_UNAUTHORIZED', '当前 Grok Build 账号没有此模型权限');
  return new RequestError(status >= 400 && status <= 599 ? status : 502, 'UPSTREAM_ERROR',
    'Grok Build 请求失败（HTTP ' + status + '）');
}

export function send(token, path, { payload, model, signal, stream = false, timeout = 45000 } = {}) {
  const timer = AbortSignal.timeout(timeout);
  const headers = {
    authorization: 'Bearer ' + token,
    accept: stream ? 'text/event-stream' : 'application/json',
    'x-xai-token-auth': 'xai-grok-cli',
    'x-grok-client-version': version,
    'x-grok-client-identifier': 'grok-shell',
    'x-grok-client-mode': 'headless',
    'x-authenticateresponse': 'authenticate-response',
    'user-agent': 'Cursor-CLI/unknown',
  };
  if (model) headers['x-grok-model-override'] = model;
  if (payload) {
    headers['content-type'] = 'application/json';
    headers['x-grok-agent-id'] = agent;
    headers['x-grok-req-id'] = randomUUID();
  }
  return fetch(BASE + path, {
    method: payload ? 'POST' : 'GET', redirect: 'error', headers,
    body: payload ? JSON.stringify(payload) : undefined,
    signal: signal ? AbortSignal.any([signal, timer]) : timer,
  });
}
