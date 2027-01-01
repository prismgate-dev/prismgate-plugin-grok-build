import { randomUUID } from 'node:crypto';
import { CLIENT_ID, TOKEN_URL, field, accessToken, credentialKey, discardPending, fingerprint, parseCredential } from './oauth.mjs';
import { BASE, errorResult, RequestError, responseJson, send } from './upstream.mjs';
import { chatPayload, chatResult } from './chat.mjs';
import { IMAGE_MODELS, IMAGE_MODEL_IDS, imagePayload, imageResult } from './image.mjs';
import { VIDEO_MODEL, videoCreated, videoId, videoPayload, videoStatus } from './video.mjs';

const id = 'grok-build';
const accountsKey = 'ext-accounts/' + id;
const catalogTtl = 60000;
const accountList = ctx => ctx.store.read(accountsKey) || [];
const active = (ctx, accountId) => accountList(ctx).filter(account => account.enabled &&
  (!accountId || account.id === accountId));
const running = ctx => !ctx.store.read('stopped') && active(ctx).length > 0;
const catalogRequests = new Map();
const identityMissingHint = '未识别当前 Grok Build 账号';
const pluginConfig = ctx => ctx.config?.get?.() ?? ctx.getConfig?.() ?? ctx.store?.read?.('plugin-config/' + id) ?? {};

function maskEmail(email) {
  if (typeof email !== 'string' || !email.includes('@')) return '';
  const [local, domain] = email.trim().split('@');
  if (!local || !domain) return '';
  const head = local.length <= 2 ? local[0] : local.slice(0, 2);
  return `${head}***@${domain}`;
}

function jwtTier(token) {
  if (typeof token !== 'string' || token.split('.').length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    if (Number.isInteger(payload?.tier)) return `Build Tier ${payload.tier}`;
    if (typeof payload?.tier === 'string' && payload.tier.trim()) return payload.tier.trim();
  } catch {}
  return null;
}

async function fetchAccountProfile(ctx, account, modelCount) {
  const cred = ctx.store.read(credentialKey(account.id)) || {};
  const tierFromJwt = jwtTier(cred.access_token);
  const [userRes, billingRes] = await Promise.all([
    request(ctx, account, '/user', { timeout: 10000 }).then(r => responseJson(r)).catch(() => null),
    request(ctx, account, '/billing', { timeout: 10000 }).then(r => responseJson(r)).catch(() => null),
  ]);
  if (!userRes && !billingRes && !tierFromJwt) return null;
  const email = typeof userRes?.email === 'string' && userRes.email.includes('@') ? userRes.email.trim() : '';
  const displayName = [userRes?.firstName, userRes?.lastName].filter(v => typeof v === 'string' && v.trim()).join(' ').trim();
  const cfg = billingRes?.config || {};
  const limit = Number(cfg?.monthlyLimit?.val);
  const used = Number(cfg?.used?.val);
  const hasLimit = Number.isFinite(limit) && limit > 0;
  const hasUsed = Number.isFinite(used) && used >= 0;
  const refreshAt = typeof cfg?.billingPeriodEnd === 'string' ? (Date.parse(cfg.billingPeriodEnd) || undefined) : undefined;
  const tier = userRes?.teamName
    ? `${userRes.teamName}${tierFromJwt ? ' · ' + tierFromJwt : ''}`
    : (tierFromJwt || (userRes?.hasGrokCodeAccess ? 'Grok Build' : null));
  const quotas = hasLimit && hasUsed
    ? [{ label: '月度包含额度', remaining: Math.max(0, limit - used), total: limit }]
    : undefined;
  const notes = [
    displayName || undefined,
    userRes?.hasGrokCodeAccess ? '已开通 Grok Build' : undefined,
    !hasLimit && hasUsed ? `本账期按订阅共享额度（额外已用 ${used}）` : undefined,
    userRes?.userBlockedReason ? `受限：${userRes.userBlockedReason}` : undefined,
  ].filter(Boolean);
  return {
    email,
    maskedEmail: maskEmail(email),
    displayName,
    accountInfo: {
      source: 'grok-build/user+billing',
      checkedAt: Date.now(),
      quotaState: hasLimit && hasUsed && used >= limit ? 'exhausted' : 'ok',
      tier,
      refreshAt,
      expiresAt: null,
      credits: null,
      identityMissingHint,
      ...(quotas ? { quotas } : {}),
      modelCount,
      note: notes.join(' · '),
    },
  };
}

export const guides = () => [];

async function request(ctx, account, path, options = {}) {
  const access = await accessToken(ctx, account);
  const sendCurrent = async token => {
    if (!active(ctx, account.id).some(row => row.revision === account.revision) || !running(ctx)) {
      throw new RequestError(409, 'ACCOUNT_CHANGED', 'Grok Build 账号已停用或更新');
    }
    return send(token, path, { ...options, signal: ctx.signal });
  };
  let response = await sendCurrent(access);
  if (response.status === 401 && ctx.store.read(credentialKey(account.id))?.refresh_token) {
    await response.body?.cancel();
    response = await sendCurrent(await accessToken(ctx, account, access));
  }
  if (!response.ok) throw await errorResult(response, options.operation);
  return response;
}

async function probeEndpointAvailable(ctx, account, path) {
  try {
    const access = await accessToken(ctx, account);
    if (!active(ctx, account.id).some(row => row.revision === account.revision) || !running(ctx)) return false;
    const response = await send(access, path, { payload: {}, signal: ctx.signal, timeout: 10000 });
    await response.body?.cancel();
    // 上游对空 payload 返回 400 / 422（参数校验错误）代表端点在线且当前账号鉴权通过；401/403/404 代表不可用。
    return response.status === 400 || response.status === 422;
  } catch {
    return false;
  }
}

export async function discoverModels(ctx, account) {
  const response = await request(ctx, account, '/models');
  const body = await responseJson(response);
  if (!Array.isArray(body?.data)) throw new RequestError(502, 'MODEL_PROTOCOL', 'Grok Build 模型目录格式无效');
  const rows = new Map();
  for (const model of body.data) {
    if (model?.hidden || model?._meta?.hidden || model?.allowed === false || model?.enabled === false) continue;
    const modelId = model?.id || model?.model || model?.modelId || model?._meta?.model || model?._meta?.modelId;
    if (typeof modelId !== 'string' || !modelId.trim()) continue;
    const name = modelId.trim();
    if (name !== VIDEO_MODEL && !IMAGE_MODEL_IDS.has(name) && /image|imagine|video|audio|speech|music|realtime|embedding|moderation/i.test(name)) continue;
    rows.set(name, {
      id: name,
      category: name === VIDEO_MODEL ? 'video' : IMAGE_MODEL_IDS.has(name) ? 'image' : 'text',
      title: typeof model.name === 'string' ? model.name : name,
      source: 'live',
    });
  }
  // cli-chat-proxy.grok.com/v1/models 仅列文本模型；对生图和生视频端点做零消耗校验探测以按账号真实权限暴露多模态模型。
  const [hasImage, hasVideo] = await Promise.all([
    IMAGE_MODELS.every(m => rows.has(m.id)) ? true : probeEndpointAvailable(ctx, account, '/images/generations'),
    rows.has(VIDEO_MODEL) ? true : probeEndpointAvailable(ctx, account, '/videos/generations'),
  ]);
  if (hasImage) {
    for (const m of IMAGE_MODELS) {
      if (!rows.has(m.id)) rows.set(m.id, { id: m.id, category: 'image', title: m.title, source: 'live' });
    }
  }
  if (hasVideo && !rows.has(VIDEO_MODEL)) {
    rows.set(VIDEO_MODEL, { id: VIDEO_MODEL, category: 'video', title: 'Grok Imagine Video 1.5', source: 'live' });
  }
  return [...rows.values()];
}

function catalogFor(ctx, snapshot, args) {
  const cached = snapshot.cachedModels || [];
  if (args.pausedAccountIds?.includes(snapshot.id)) {
    return cached.map(model => ({ ...model, source: 'cached' }));
  }
  if (!args.force && snapshot.modelsUpdatedAt && Date.now() - snapshot.modelsUpdatedAt < catalogTtl) {
    return cached.map(model => ({ ...model, source: 'cached' }));
  }
  if (catalogRequests.has(snapshot.revision)) return catalogRequests.get(snapshot.revision);
  const result = (async () => {
    let models;
    try { models = await discoverModels(ctx, snapshot); }
    catch (error) {
      if (error.status === 429) return cached.map(model => ({ ...model, source: 'cached' }));
      if (![401, 403].includes(error.status)) return [];
      models = [];
    }
    const profile = await fetchAccountProfile(ctx, snapshot, models.length).catch(() => null);
    const list = accountList(ctx);
    const account = list.find(row => row.id === snapshot.id && row.enabled && row.revision === snapshot.revision);
    if (!account) return [];
    account.cachedModels = models;
    account.discoveryRevision = account.revision;
    account.modelsUpdatedAt = Date.now();
    if (profile) {
      if (profile.maskedEmail) account.identity = profile.maskedEmail;
      if (profile.displayName && (!account.label || account.label === 'Grok Build')) {
        account.label = profile.displayName.slice(0, 48);
      }
      account.accountInfo = profile.accountInfo;
      if (profile.email) {
        const key = credentialKey(account.id);
        const cred = ctx.store.read(key);
        if (cred && cred.email !== profile.email) ctx.store.save(key, { ...cred, email: profile.email });
      }
    }
    ctx.store.save(accountsKey, list);
    return models;
  })().finally(() => catalogRequests.delete(snapshot.revision));
  catalogRequests.set(snapshot.revision, result);
  return result;
}

const scope = 'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write';

async function deviceRequest(ctx, url, params) {
  const timeout = AbortSignal.timeout(15000);
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout,
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  return { ok: response.ok, data: await responseJson(response) };
}

function seconds(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

function accountLabel(value) {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!label || label.length > 48) throw Error('请输入账号名称，最多 48 个字符');
  return label;
}

function changeAccount(ctx, op, args, deviceCredential) {
  const list = accountList(ctx);
  const existing = args.id ? list.find(row => row.id === args.id) : undefined;
  if (args.id && !existing) throw Error('找不到该 Grok Build 账号');
  if (op === 'login' || op === 'addAccount') {
    const label = accountLabel(args.label);
    if (args.baseUrl?.trim() && args.baseUrl.trim().replace(/\/+$/, '') !== BASE) {
      throw Error('请使用 Grok Build 默认服务地址');
    }
    const credential = deviceCredential ?? parseCredential(args.apiKey);
    const credentialFingerprint = fingerprint(credential.refresh_token || credential.access_token);
    if (list.some(row => {
      if (row.id === existing?.id) return false;
      const other = ctx.store.read(credentialKey(row.id));
      return other && (other.originalFingerprint === credentialFingerprint ||
        (credential.refresh_token && other.refresh_token === credential.refresh_token) ||
        (credential.access_token && other.access_token === credential.access_token));
    })) throw Error('该 OAuth 凭证已保存，请为另一个账号单独授权');
    const account = { id: existing?.id ?? randomUUID(), label, enabled: true, mode: 'api-key',
      baseUrl: BASE, status: 'ok', revision: randomUUID() };
    const key = credentialKey(account.id);
    const previous = ctx.store.read(key);
    // 重存相同的初始 refresh_token 时保留已轮换的凭证。
    const sameGrant = previous && (previous.originalFingerprint === credentialFingerprint ||
      (credential.refresh_token && previous.refresh_token === credential.refresh_token));
    if (sameGrant && previous.client_id === credential.client_id) {
      existing.label = label;
      existing.enabled = true;
      ctx.store.save(accountsKey, list);
      return { status: 'success' };
    }
    ctx.store.save(key, { ...credential, originalFingerprint: credentialFingerprint, revision: account.revision });
    try {
      ctx.store.save(accountsKey, [...list.filter(row => row.id !== account.id), account]);
    } catch (error) {
      ctx.store.save(key, previous ?? null);
      throw error;
    }
    if (existing) discardPending(existing.revision);
    if (deviceCredential) return { status: 'authorized', account: { id: account.id, label } };
    return { status: 'success' };
  }
  if (!existing) throw Error('找不到该 Grok Build 账号');
  if (op === 'toggleAccount') {
    existing.enabled = Boolean(args.enabled);
    ctx.store.save(accountsKey, list);
    return true;
  }
  if (op === 'removeAccount') {
    ctx.store.save(accountsKey, list.filter(row => row.id !== existing.id));
    ctx.store.save(credentialKey(existing.id), null);
    discardPending(existing.revision);
    return true;
  }
  throw Error('不支持的 Grok Build 账号操作');
}

export default {
  id,
  guides,
  isRunning: running,
  async deviceAuthStart(ctx, args = {}) {
    const { ok, data } = await deviceRequest(ctx, 'https://auth.x.ai/oauth2/device/code', {
      scope, referrer: 'grok-build',
    });
    if (!ok || data?.error || !field(data?.device_code) || !field(data?.user_code) ||
        !field(data?.verification_uri)) throw Error('无法获取 Grok Build 设备授权码');
    return {
      deviceCode: data.device_code, userCode: data.user_code,
      verificationUri: data.verification_uri, verificationUriComplete: field(data.verification_uri_complete),
      interval: seconds(data.interval, 5), expiresIn: seconds(data.expires_in, 600),
    };
  },
  async deviceAuthPoll(ctx, args = {}) {
    const deviceCode = field(args.deviceCode);
    if (!deviceCode) throw Error('缺少设备授权码');
    const label = accountLabel(args.label ?? 'Grok Build');
    const { ok, data } = await deviceRequest(ctx, TOKEN_URL, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode,
    });
    switch (data?.error) {
      case 'authorization_pending': return { status: 'pending' };
      case 'slow_down': return { status: 'slow_down', interval: 10 };
      case 'expired_token': return { status: 'expired', error: '设备授权码已过期，请重新获取' };
      case 'access_denied': return { status: 'denied', error: '用户已拒绝本次授权' };
    }
    if (!ok || data?.error || !field(data?.access_token)) throw Error('Grok Build 设备授权失败，请重新获取授权码');
    const credential = parseCredential(JSON.stringify({
      access_token: data.access_token, refresh_token: data.refresh_token,
      expires_at: Date.now() + seconds(data.expires_in, 3600) * 1000,
    }));
    const saved = changeAccount(ctx, 'login', { label }, credential);
    const created = saved?.account?.id ? active(ctx, saved.account.id)[0] : undefined;
    if (created) {
      await catalogFor(ctx, created, { force: true }).catch(() => null);
    }
    return saved;
  },
  status(ctx) {
    const total = accountList(ctx).length;
    const ready = active(ctx).length;
    return {
      id, running: running(ctx), defaultUrl: BASE, accountDriver: 'device-oauth', supportsWebAuth: false,
      usage: ctx.manifest.usage, guides: guides(),
      account: { total, ready, warn: 0, disabled: total - ready, state: ready ? 'ok' : 'missing',
        summary: total ? `${ready}/${total} 可用` : '未登录' },
    };
  },
  power(ctx, op) {
    if (!['start', 'stop'].includes(op)) throw Error('无效操作');
    ctx.store.save('stopped', op === 'stop');
    return true;
  },
  accounts(ctx, op, args = {}) {
    if (op === 'revealIdentity') {
      const target = accountList(ctx).find(row => row.id === args.id);
      if (!target) return null;
      const cred = ctx.store.read(credentialKey(target.id));
      return typeof cred?.email === 'string' && cred.email.includes('@') ? cred.email : null;
    }
    if (op !== 'accounts') return changeAccount(ctx, op, args);
    return accountList(ctx).map(({ id, label, identity, baseUrl, enabled, modelsUpdatedAt, cachedModels, accountInfo }) => ({
      id, label, ...(identity ? { identity } : {}), baseUrl, enabled, mode: 'api-key', status: enabled ? 'ok' : 'disabled',
      modelCount: cachedModels?.length, modelsUpdatedAt,
      ...(accountInfo ? { accountInfo: { ...accountInfo, identityMissingHint } } : { accountInfo: { identityMissingHint } }),
    }));
  },
  endpoint(ctx, { accountId } = {}) {
    const account = active(ctx, accountId)[0];
    if (!account || !running(ctx)) throw Error('没有可用的 Grok Build 账号');
    // 新宿主按 execution: 'plugin' 回调 execute；保留 mode: 'web' 供旧宿主平滑过渡。
    return { execution: 'plugin', mode: 'web', accountId: account.id, baseUrl: BASE, revision: account.revision };
  },
  async models(ctx, args = {}) {
    if (!running(ctx)) return [];
    const accounts = active(ctx, args.accountId);
    const lists = await Promise.all(accounts.map(account => catalogFor(ctx, account, args)));
    if (!running(ctx)) return [];
    const current = new Map(active(ctx, args.accountId).map(row => [row.id, row]));
    const merged = new Map();
    for (const [i, account] of accounts.entries()) {
      if (current.get(account.id)?.revision !== account.revision) continue;
      for (const model of lists[i]) {
        const entry = merged.get(model.id) ?? { ...model, accountIds: [], quotaState: 'unknown' };
        if (model.source === 'live') entry.source = 'live';
        if (!args.pausedAccountIds?.includes(account.id)) entry.accountIds.push(account.id);
        merged.set(model.id, entry);
      }
    }
    return [...merged.values()].map(model => ({
      ...model, accountId: model.accountIds[0], eligibleAccountCount: model.accountIds.length,
      totalAccountCount: current.size, unavailableReason: model.accountIds.length ? null : 'busy',
    }));
  },
  refreshModels(ctx, args = {}) {
    return this.models(ctx, { ...args, force: true });
  },
  async execute(ctx, req = {}) {
    try {
      const account = active(ctx, req.accountId)[0];
      if (!account || !running(ctx)) throw new RequestError(401, 'ACCOUNT_REQUIRED', '请配置可用的 Grok Build OAuth 账号');
      if (req.webRevision !== undefined && (req.accountId !== account.id || req.webRevision !== account.revision)) {
        throw new RequestError(409, 'ACCOUNT_CHANGED', 'Grok Build 账号凭证已变更');
      }
      const body = req.body ?? {};
      const model = req.model ?? body.model ?? (req.task && req.kind === 'video' ? VIDEO_MODEL : undefined);
      if (req.kind === 'image' || req.kind === 'edit' || IMAGE_MODEL_IDS.has(model)) {
        const imageModel = IMAGE_MODEL_IDS.has(model) ? model : IMAGE_MODELS[0].id;
        const config = pluginConfig(ctx);
        const { path, payload } = imagePayload(body, imageModel, config);
        return await imageResult(await request(ctx, account, path, {
          payload, model: imageModel, timeout: 120000,
        }));
      }
      if (req.kind === 'video' || model === VIDEO_MODEL) {
        if (model !== VIDEO_MODEL) throw new RequestError(400, 'INVALID_MODEL', '此视频模型不受 Grok Build 插件支持');
        if (req.task) {
          const remote = videoId(req.remote);
          if (!remote) throw new RequestError(400, 'INVALID_TASK', '视频任务编号无效');
          return await videoStatus(await request(ctx, account, '/videos/' + remote, { model }), remote);
        }
        const config = pluginConfig(ctx);
        const payload = videoPayload(body, config);
        return await videoCreated(await request(ctx, account, '/videos/generations', {
          payload, model, operation: 'video-create',
        }));
      }
      if (!model || !['chat', 'responses', undefined].includes(req.kind)) {
        throw new RequestError(400, 'INVALID_MODEL', '请选择 Grok Build 文本、图像或视频模型');
      }
      const responses = req.kind === 'responses';
      const payload = chatPayload(body, model, responses);
      const response = await request(ctx, account, '/responses', {
        payload, model, stream: payload.stream === true, timeout: 145000,
      });
      return await chatResult(response, body, model, responses);
    } catch (err) {
      if (err instanceof RequestError) return err.result();
      return new RequestError(502, 'GROK_BUILD_FAILURE', 'Grok Build 请求中断或响应无效').result();
    }
  },
  async testModel(ctx, args = {}) {
    const started = Date.now();
    const candidate = (await this.models(ctx, { accountId: args.accountId })).find(row => row.id === args.model);
    const prompt = String(args.prompt || 'Hi');
    const kind = candidate?.category === 'video' ? 'video' : candidate?.category === 'image' ? 'image' : 'chat';
    const req = { accountId: candidate?.accountId, model: args.model, kind,
      body: { prompt, messages: [{ role: 'user', content: prompt }] } };
    let result = candidate?.accountId ? await this.execute(ctx, req)
      : { status: 403, body: { error: '当前账号无可用模型' } };
    const deadline = started + 100000;
    while (result.state === 'processing' && Date.now() < deadline && !ctx.signal?.aborted) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      result = await this.execute(ctx, { ...req, task: true, remote: result.remote });
    }
    const { body } = result;
    const videos = body.videos ?? [];
    const images = body.images ?? [];
    const text = body.choices?.[0]?.message?.content || (videos.length ? '已生成视频' : images.length ? '已生成图片' : '');
    return { ok: result.status < 300 && Boolean(videos.length || images.length || text),
      text, videos, images, audios: [], error: body.error || (text ? '' : '未收到已完成的模型响应'),
      elapsed_ms: Date.now() - started };
  },
};
