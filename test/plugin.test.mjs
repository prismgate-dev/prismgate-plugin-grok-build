import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import plugin from '../index.mjs';
import { CLIENT_ID, parseCredential } from '../oauth.mjs';
import { BASE } from '../upstream.mjs';
import { VIDEO_MODEL } from '../video.mjs';

const manifest = JSON.parse(readFileSync(new URL('../prism-plugin.json', import.meta.url)));
const accountsKey = 'ext-accounts/grok-build';
const model = 'grok-composer-2.5-fast';

export function context() {
  const data = new Map();
  return { manifest, store: {
    read: key => structuredClone(data.get(key)),
    save: (key, value) => data.set(key, structuredClone(value)),
  } };
}

export function add(ctx, label, apiKey) {
  plugin.accounts(ctx, 'login', { label, apiKey });
  return plugin.accounts(ctx, 'accounts').find(row => row.label === label).id;
}

function chat(accountId, body = {}) {
  return { accountId, kind: 'chat', model, body: { messages: [{ role: 'user', content: '你好' }], ...body } };
}

test('导入 JWT、显式不透明 access_token 和 JSON 凭证', () => {
  const jwt = 'eyJhbGciOiJub25lIn0.eyJleHAiOjIwMDAwMDAwMDB9.fixture';
  assert.equal(parseCredential(jwt).expires_at, 2000000000000);
  assert.equal(parseCredential('access_token=fixture-opaque').access_token, 'fixture-opaque');
  assert.equal(parseCredential('rt=fixture-refresh').refresh_token, 'fixture-refresh');
  assert.equal(parseCredential('{"refresh_token":"fixture-r","access_token":"fixture-a","client_id":"custom"}').client_id, 'custom');
  assert.throws(() => parseCredential('{"access_token":'), /JSON 格式无效/);
});

test('实时模型发现按账号授权，排除隐藏及不支持的模型', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  const b = add(ctx, 'B', 'Bearer fixture-b');
  const tokens = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === BASE + '/images/generations' || url === BASE + '/videos/generations') {
      return new Response('', { status: 403 });
    }
    assert.equal(url, BASE + '/models');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['x-xai-token-auth'], 'xai-grok-cli');
    assert.equal(options.headers['x-authenticateresponse'], 'authenticate-response');
    const auth = options.headers.authorization;
    tokens.push(auth);
    const rows = [{ _meta: { modelId: model } }, { id: 'grok-hidden', _meta: { hidden: true } },
      { id: 'grok-realtime-audio' }, { id: 'grok-denied', allowed: false }];
    if (auth === 'Bearer fixture-b') rows.push({ id: VIDEO_MODEL });
    return Response.json({ data: rows });
  });
  const rows = await plugin.refreshModels(ctx);
  assert.deepEqual(rows.map(row => [row.id, row.category, row.source, row.accountIds]),
    [[model, 'text', 'live', [a, b]], [VIDEO_MODEL, 'video', 'live', [b]]]);
  assert.deepEqual(tokens.sort(), ['Bearer fixture-a', 'Bearer fixture-b']);
  assert.equal(ctx.store.read(accountsKey)[0].discoveryRevision, ctx.store.read(accountsKey)[0].revision);
  assert.deepEqual((await plugin.models(ctx, { accountId: a })).map(row => row.id), [model]);
  assert.equal(tokens.length, 2);
  assert.deepEqual((await plugin.models(ctx, { pausedAccountIds: [b] })).find(row => row.id === VIDEO_MODEL).accountIds, []);
  assert.equal('apiKey' in plugin.accounts(ctx, 'accounts')[0], false);
});

test('并发只刷新一次，轮换后从宿主存储续期且不同账号互相隔离', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'fixture-initial');
  const b = add(ctx, 'B', '{"refresh_token":"fixture-b","client_id":"custom"}');
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === BASE + '/models') return Response.json({ data: [{ id: model }] });
    if (url === BASE + '/responses') return Response.json({ output_text: '你好' });
    assert.equal(url, 'https://auth.x.ai/oauth2/token');
    assert.equal(options.method, 'POST');
    assert.equal(options.body.get('grant_type'), 'refresh_token');
    const old = options.body.get('refresh_token');
    calls.push(old);
    assert.equal(options.body.get('client_id'), old === 'fixture-b' ? 'custom' : CLIENT_ID);
    return Response.json({ access_token: 'access-' + old, refresh_token: 'rotated-' + old, expires_in: 3600 });
  });
  await Promise.all([plugin.refreshModels(ctx, { accountId: a }), plugin.execute(ctx, chat(a)),
    plugin.refreshModels(ctx, { accountId: b })]);
  assert.deepEqual(calls.sort(), ['fixture-b', 'fixture-initial']);
  const key = 'oauth/' + a;
  const saved = ctx.store.read(key);
  assert.equal(saved.refresh_token, 'rotated-fixture-initial');
  assert.equal(saved.access_token, 'access-fixture-initial');
  assert.ok(saved.expires_at > Date.now());
  assert.equal(ctx.store.read('oauth/' + b).refresh_token, 'rotated-fixture-b');
  ctx.store.save(key, { ...saved, expires_at: Date.now() - 1000 });
  await plugin.refreshModels({ ...ctx, store: { ...ctx.store } }, { accountId: a });
  assert.equal(calls.at(-1), 'rotated-fixture-initial');
  plugin.accounts(ctx, 'removeAccount', { id: a });
  assert.equal(ctx.store.read(key), null);
});

test('存储暂时失败后优先持久化已轮换令牌，跳过重复 OAuth 刷新', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'fixture-r');
  const save = ctx.store.save;
  let failOnce = true;
  ctx.store.save = (key, value) => {
    if (key === 'oauth/' + a && failOnce) {
      failOnce = false;
      throw Error('fixture storage failure');
    }
    save(key, value);
  };
  let refreshes = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === BASE + '/responses') return Response.json({ output_text: 'ok' });
    refreshes++;
    return Response.json({ access_token: 'fixture-a', refresh_token: 'fixture-rotated' });
  });
  assert.equal((await plugin.execute(ctx, chat(a))).status, 502);
  assert.equal((await plugin.execute(ctx, chat(a))).status, 200);
  assert.equal(refreshes, 1);
  assert.equal(ctx.store.read('oauth/' + a).refresh_token, 'fixture-rotated');
});

test('非流式 Chat 转换成 Responses，并映射文本、工具与用量', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, BASE + '/responses');
    assert.equal(init.headers.authorization, 'Bearer fixture-a');
    assert.equal(init.headers['x-grok-model-override'], model);
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    assert.deepEqual(body.input, [{ type: 'message', role: 'user', content: '你好' }]);
    assert.deepEqual(body.tools, [{ type: 'function', name: 'lookup' }]);
    return Response.json({ id: 'resp_1', model, output: [
      { type: 'message', content: [{ type: 'output_text', text: '收到' }] },
      { type: 'function_call', name: 'lookup', call_id: 'call_1', arguments: '{}' },
    ], usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 } });
  });
  const result = await plugin.execute(ctx, chat(a, { tools: [{ type: 'function', function: { name: 'lookup' } }] }));
  assert.equal(result.body.choices[0].message.content, '收到');
  assert.equal(result.body.choices[0].finish_reason, 'tool_calls');
  assert.equal(result.body.choices[0].message.tool_calls[0].id, 'call_1');
  assert.equal(result.body.usage.total_tokens, 7);
});

test('Responses SSE 转换为 OpenAI Chat 分片和结束标记', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  const events = [
    { type: 'response.created', response: { id: 'resp_2' } },
    { type: 'response.output_text.delta', delta: '你好' },
    { type: 'response.completed', response: { status: 'completed', usage: { total_tokens: 9 } } },
  ].map(event => 'event: ' + event.type + '\r\ndata: ' + JSON.stringify(event) + '\r\n\r\n').join('');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.accept, 'text/event-stream');
    const bytes = Buffer.from(events);
    const stream = new ReadableStream({ start(controller) {
      const split = bytes.indexOf(Buffer.from('你好')) + 1;
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    } });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  });
  const result = await plugin.execute(ctx, chat(a, { stream: true, stream_options: { include_usage: true } }));
  assert.equal(result.status, 200);
  assert.equal(result.chunks.at(-1), 'data: [DONE]\n\n');
  const chunks = result.chunks.slice(0, -1).map(chunk => JSON.parse(chunk.slice(6)));
  assert.equal(chunks[1].choices[0].delta.content, '你好');
  assert.equal(chunks[2].choices[0].finish_reason, 'stop');
  assert.equal(chunks[3].usage.total_tokens, 9);
});

test('Imagine 1.5 创建与查询使用 Build 协议，单参考图保留引用语义', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  ctx.store.save('plugin-config/grok-build', { defaultVideoDuration: 8, defaultVideoAspectRatio: '9:16' });
  const req = { accountId: a, kind: 'video', model: VIDEO_MODEL,
    body: { prompt: '星空', reference_images: ['https://example.org/ref.png'] } };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.headers.authorization, 'Bearer fixture-a');
    assert.equal(init.headers['x-grok-model-override'], VIDEO_MODEL);
    if (url === BASE + '/videos/generations') {
      assert.equal(init.method, 'POST');
      assert.deepEqual(JSON.parse(init.body), { model: VIDEO_MODEL, prompt: '星空', duration: 8,
        aspect_ratio: '9:16', resolution: '720p', reference_images: [{ image_url: 'https://example.org/ref.png' }] });
      return Response.json({ data: { request_id: 'vid-1' } });
    }
    assert.equal(url, BASE + '/videos/vid-1');
    assert.equal(init.method, 'GET');
    return Response.json({ data: { status: 'completed', video: { url: 'https://cdn.x.ai/vid-1.mp4' } } });
  });
  const created = await plugin.execute(ctx, req);
  assert.equal(created.status, 202);
  assert.equal(created.remote, 'vid-1');
  const done = await plugin.execute(ctx, { ...req, task: true, remote: created.remote });
  assert.equal(done.state, 'succeeded');
  assert.deepEqual(done.body.videos, [{ url: 'https://cdn.x.ai/vid-1.mp4', mime: 'video/mp4' }]);
  assert.equal((await plugin.execute(ctx, { ...req, task: true, remote: '..' })).status, 400);
});

test('429、周额度和可能已受理的任务分别返回正确的切号信号', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  const b = add(ctx, 'B', 'Bearer fixture-b');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('/videos/generations')) return Response.json({ request_id: 'possibly-submitted' }, { status: 429 });
    if (init.headers.authorization === 'Bearer fixture-a') {
      return Response.json({ error: 'weekly quota exhausted; resets in: 1h 5m' }, { status: 403 });
    }
    return Response.json({ error: 'fixture-server-echo' }, { status: 429, headers: { 'retry-after': '7' } });
  });
  const weekly = await plugin.execute(ctx, chat(a));
  assert.equal(weekly.status, 429);
  assert.equal(weekly.retryable, true);
  assert.equal(weekly.body.retryable, true);
  assert.equal(weekly.body.code, 'RATE_LIMITED');
  assert.equal(weekly.retryAfterMs, 3900000);
  const limited = await plugin.execute(ctx, chat(b));
  assert.equal(limited.retryAfterMs, 7000);
  assert.ok(!JSON.stringify(limited).includes('fixture-server-echo'));
  const unknown = await plugin.execute(ctx, { accountId: a, model: VIDEO_MODEL, kind: 'video', body: { prompt: '星空' } });
  assert.equal(unknown.body.code, 'SUBMISSION_UNKNOWN');
  assert.equal(unknown.retryable, undefined);
});

test('设备授权请求使用 Build 表单，支持默认和上游指定的轮询时间', async t => {
  const ctx = context();
  assert.equal(manifest.accountDriver, 'device-oauth');
  assert.equal(plugin.status(ctx).accountDriver, 'device-oauth');
  assert.equal(plugin.status(ctx).supportsWebAuth, false);
  const uri = 'https://auth.x.ai/activate';
  const reply = { device_code: 'device', user_code: 'AB-CD', verification_uri: uri };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://auth.x.ai/oauth2/device/code');
    assert.equal(options.method, 'POST');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers['content-type'], 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(options.body), {
      client_id: CLIENT_ID, referrer: 'grok-build',
      scope: 'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write workspaces:read workspaces:write',
    });
    return Response.json(reply);
  });
  const session = await plugin.deviceAuthStart(ctx);
  assert.deepEqual(session, { deviceCode: 'device', userCode: 'AB-CD', verificationUri: uri,
    verificationUriComplete: '', interval: 5, expiresIn: 600 });
  Object.assign(reply, { verification_uri_complete: uri + '?code=AB-CD', interval: 7, expires_in: 900 });
  assert.deepEqual(await plugin.deviceAuthStart(ctx), { ...session,
    verificationUriComplete: reply.verification_uri_complete, interval: 7, expiresIn: 900 });
  delete reply.device_code;
  await assert.rejects(plugin.deviceAuthStart(ctx), /授权码/);
});

for (const [error, expected] of [
  ['authorization_pending', { status: 'pending' }],
  ['slow_down', { status: 'slow_down', interval: 10 }],
  ['expired_token', { status: 'expired', error: '设备授权码已过期，请重新获取' }],
  ['access_denied', { status: 'denied', error: '用户已拒绝本次授权' }],
]) {
  test('设备轮询不写入账号 · ' + error, async t => {
    const ctx = context();
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      assert.equal(url, 'https://auth.x.ai/oauth2/token');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.deepEqual(Object.fromEntries(options.body), {
        client_id: CLIENT_ID, device_code: 'device', grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      return Response.json({ error }, { status: 400 });
    });
    assert.deepEqual(await plugin.deviceAuthPoll(ctx, { deviceCode: 'device' }), expected);
    assert.equal(ctx.store.read(accountsKey), undefined);
  });
}

test('设备授权与导入账号共存，保存轮换凭证并只返回账号摘要', async t => {
  const ctx = context();
  const first = add(ctx, 'A', 'fixture-original');
  const tokens = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 300 };
  t.mock.method(globalThis, 'fetch', async () => Response.json(tokens));
  const before = Date.now();
  const args = { deviceCode: 'device', label: ' B ' };
  const result = await plugin.deviceAuthPoll(ctx, args);
  const [a, b] = ctx.store.read(accountsKey);
  assert.equal(a.id, first);
  assert.equal(ctx.store.read('oauth/' + first).refresh_token, 'fixture-original');
  assert.deepEqual(result, { status: 'authorized', account: { id: b.id, label: 'B' } });
  assert.doesNotMatch(JSON.stringify([a, b]), /fixture-/);
  const saved = ctx.store.read('oauth/' + b.id);
  assert.equal(saved.access_token, tokens.access_token);
  assert.equal(saved.refresh_token, tokens.refresh_token);
  assert.equal(saved.client_id, CLIENT_ID);
  assert.equal(saved.revision, b.revision);
  assert.ok(saved.expires_at >= before + 300000 && saved.expires_at <= Date.now() + 300000);
  await assert.rejects(plugin.deviceAuthPoll(ctx, args), /已保存/);
  assert.equal(plugin.status(ctx).account.total, 2);
});

test('设备授权异常不暴露上游敏感信息或写入无效账号', async t => {
  const ctx = context();
  const replies = [
    Response.json({ error: 'unknown', error_description: 'fixture-secret' }, { status: 400 }),
    Response.json({ refresh_token: 'fixture-secret' }),
  ];
  t.mock.method(globalThis, 'fetch', async () => replies.shift());
  await assert.rejects(plugin.deviceAuthPoll(ctx), /缺少设备授权码/);
  for (let i = 0; i < 2; i++) {
    await assert.rejects(plugin.deviceAuthPoll(ctx, { deviceCode: 'device' }),
      { message: 'Grok Build 设备授权失败，请重新获取授权码' });
  }
  assert.equal(ctx.store.read(accountsKey), undefined);
});

test('零消耗端点探活按账号权限自动暴露多模态生图与视频模型，且清空冗余 guides', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  const b = add(ctx, 'B', 'Bearer fixture-b');
  assert.deepEqual(plugin.guides(), []);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const auth = options.headers.authorization;
    if (url === BASE + '/models') return Response.json({ data: [{ id: 'grok-4.7', name: 'Grok 4.7' }] });
    if (url === BASE + '/images/generations') {
      return Response.json({ code: 'invalid-argument', error: 'Prompt cannot be empty.' }, { status: 400 });
    }
    if (url === BASE + '/videos/generations') {
      return auth === 'Bearer fixture-a'
        ? Response.json({ code: 'invalid-argument', error: 'Prompt cannot be empty.' }, { status: 400 })
        : new Response('', { status: 403 });
    }
    throw new Error('Unexpected URL: ' + url);
  });
  const rows = await plugin.refreshModels(ctx);
  assert.deepEqual(rows.map(r => [r.id, r.category, r.accountIds]), [
    ['grok-4.7', 'text', [a, b]],
    ['grok-imagine-image', 'image', [a, b]],
    ['grok-imagine-image-pro', 'image', [a, b]],
    [VIDEO_MODEL, 'video', [a]],
  ]);
});

test('endpoint 声明插件执行并保留旧宿主 mode 字段', () => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  const account = ctx.store.read(accountsKey)[0];
  assert.deepEqual(plugin.endpoint(ctx, { accountId: a }), {
    execution: 'plugin', mode: 'web', accountId: a, baseUrl: BASE, revision: account.revision,
  });
});

test('配置优先读取 ctx.config.get，账号摘要带身份缺失提示', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  ctx.store.save('plugin-config/grok-build', { defaultImageAspectRatio: '1:1', defaultImageCount: 1 });
  ctx.config = { get: () => ({ defaultImageAspectRatio: '9:16', defaultImageCount: 3 }) };
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body), {
      model: 'grok-imagine-image', prompt: 'cube', n: 3, aspect_ratio: '9:16',
    });
    return Response.json({ data: [{ url: 'https://imgen.x.ai/xai-imgen/cfg.jpeg', mime_type: 'image/jpeg' }] });
  });
  const result = await plugin.execute(ctx, {
    accountId: a, kind: 'image', model: 'grok-imagine-image', body: { prompt: 'cube' },
  });
  assert.equal(result.status, 200);
  assert.equal(plugin.accounts(ctx, 'accounts')[0].accountInfo.identityMissingHint, '未识别当前 Grok Build 账号');
});

test('Imagine 生图、图生图编辑与 testModel 正确读取默认配置并返回图片结果', async t => {
  const ctx = context();
  const a = add(ctx, 'A', 'Bearer fixture-a');
  ctx.store.save('plugin-config/grok-build', { defaultImageAspectRatio: '16:9', defaultImageCount: 2 });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, body: options.body ? JSON.parse(options.body) : null });
    return Response.json({
      data: [{ url: 'https://imgen.x.ai/xai-imgen/test.jpeg', mime_type: 'image/jpeg' }],
    });
  });
  const gen = await plugin.execute(ctx, {
    accountId: a, kind: 'image', model: 'grok-imagine-image-pro',
    body: { prompt: 'titanium cube' },
  });
  assert.equal(gen.status, 200);
  assert.deepEqual(gen.body.images, ['https://imgen.x.ai/xai-imgen/test.jpeg']);
  assert.equal(calls[0].url, BASE + '/images/generations');
  assert.deepEqual(calls[0].body, {
    model: 'grok-imagine-image-pro', prompt: 'titanium cube', n: 2, aspect_ratio: '16:9',
  });

  const edit = await plugin.execute(ctx, {
    accountId: a, kind: 'edit', model: 'grok-imagine-image',
    body: { prompt: 'make it gold', image: 'https://imgen.x.ai/source.png', n: 1 },
  });
  assert.equal(edit.status, 200);
  assert.equal(calls[1].url, BASE + '/images/edits');
  assert.equal(calls[1].body.image.url, 'https://imgen.x.ai/source.png');
});
