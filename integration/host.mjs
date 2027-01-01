import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import plugin from '../index.mjs';
import { BASE } from '../upstream.mjs';
import { VIDEO_MODEL } from '../video.mjs';

const desktop = resolve(process.env.PRISMGATE_SOURCE, 'desktop');
const require = createRequire(join(desktop, 'package.json'));
const bundle = await require('esbuild').build({
  stdin: {
    resolveDir: resolve(desktop, '../packages/gateway/src'),
    contents: ['health', 'executor', 'entitlements'].map(name => "export * from './" + name + ".ts'").join('\n'),
  },
  write: false, platform: 'node', format: 'cjs', bundle: true, packages: 'external',
  nodePaths: [join(desktop, 'node_modules')],
});
const module = { exports: {} };
new Function('require', 'module', '__dirname', bundle.outputFiles[0].text)(require, module, desktop);
const { HealthTracker, executor, rankAccounts } = module.exports;

test('PrismGate 执行器遇到 A 的周额度限制后切换到 B，查询和幂等重放保留 B', async t => {
  const data = new Map();
  const ctx = { manifest: JSON.parse(readFileSync(new URL('../prism-plugin.json', import.meta.url))), store: {
    read: key => structuredClone(data.get(key)),
    save: (key, value) => data.set(key, structuredClone(value)),
  } };
  for (const label of ['a', 'b']) plugin.accounts(ctx, 'login', { label, apiKey: 'Bearer fixture-' + label });
  const accounts = () => ctx.store.read('ext-accounts/grok-build');
  const [a, b] = accounts();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === BASE + '/models') return Response.json({ data: [{ id: VIDEO_MODEL }] });
    calls.push([url, init.headers.authorization]);
    if (url === BASE + '/videos/generations') {
      if (init.headers.authorization === 'Bearer fixture-a') {
        return Response.json({ error: 'weekly quota exhausted; resets in: 1h' }, { status: 403 });
      }
      return Response.json({ request_id: 'video-fixture-b' });
    }
    return Response.json({ status: 'processing', progress: 55 });
  });
  const [video] = await plugin.refreshModels(ctx);
  const health = new HealthTracker();
  const choice = rankAccounts('grok-build', video, accounts(), health.scheduler, health);
  assert.deepEqual(choice.accountIds, [a.id, b.id]);

  const host = { has: () => true, async callPlugin(product, action, args) {
    assert.equal(product, 'grok-build');
    assert.ok(['endpoint', 'execute'].includes(action), action);
    return plugin[action](ctx, args);
  } };
  const home = mkdtempSync(join(tmpdir(), 'pg-grok-build-host-'));
  const run = executor(home, host, ctx.store.read, health);
  t.after(() => { run.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const request = {
    principal: 'desktop', product: 'grok-build', external: true, kind: 'video', requestId: 'fixture-once',
    model: VIDEO_MODEL, body: { model: VIDEO_MODEL, prompt: '测试' }, port: 0,
    accountId: choice.accountId, accountIds: choice.accountIds,
    accountOptions: choice.accountOptions.map(({ accountId, modelId, revision, requiredTier, quotaState }) =>
      ({ accountId, modelId, revision, requiredTier, quotaState })),
  };
  const created = await run('execute', request);
  assert.equal(created.status, 202, JSON.stringify(created));
  assert.equal(created.body.status, 'processing');
  assert.equal(health.isCooling({ modelId: 'grok-build/' + VIDEO_MODEL, accountId: a.id }), true);
  assert.equal(health.isCooling({ modelId: 'grok-build/' + VIDEO_MODEL, accountId: b.id }), false);
  assert.equal((await run('execute', request)).body.id, created.body.id);
  const polled = await run('execute', { principal: 'desktop', kind: 'video', task: created.body.id, port: 0 });
  assert.equal(polled.status, 200, JSON.stringify(polled));
  assert.equal(polled.body.progress, 55);
  assert.deepEqual(calls, [
    [BASE + '/videos/generations', 'Bearer fixture-a'],
    [BASE + '/videos/generations', 'Bearer fixture-b'],
    [BASE + '/videos/video-fixture-b', 'Bearer fixture-b'],
  ]);
});
