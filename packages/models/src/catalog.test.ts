import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCatalog, normalizeBaseUrl } from './catalog.js';
import { PROVIDERS } from './providers.js';

test('a base URL takes the shape its protocol expects', () => {
  assert.equal(normalizeBaseUrl('anthropic', 'https://relay.example.com/v1/'), 'https://relay.example.com');
  assert.equal(normalizeBaseUrl('anthropic-messages', 'https://relay.example.com'), 'https://relay.example.com');
  assert.equal(normalizeBaseUrl('openai', 'https://relay.example.com'), 'https://relay.example.com/v1');
  assert.equal(normalizeBaseUrl('openai-completions', 'https://relay.example.com/openai/v1/'), 'https://relay.example.com/openai/v1');
  assert.equal(normalizeBaseUrl('openai', '  '), undefined);
});

test("a hand-added model id runs like its provider's own, on the user's base URL", async () => {
  const cat = await createCatalog({ keys: [{ providerId: 'anthropic', apiKey: 'sk-ant-x' }], baseUrls: { anthropic: 'https://relay.example.com/v1' }, models: { anthropic: ['claude-next-preview'] }, only: ['anthropic'] });
  const m = cat.get('anthropic', 'claude-next-preview');
  assert.ok(m);
  assert.equal(m!.api, cat.get('anthropic', 'claude-opus-5-5')!.api);
  assert.equal(m!.baseUrl, 'https://relay.example.com');
  const listed = await cat.available();
  assert.ok(listed.some((x) => x.id === 'claude-next-preview' && x.added));
  assert.ok(!(await cat.available()).some((x) => x.provider === 'openai'));   // no key, no models
});

test('every provider Studio offers has an endpoint, and ids are unique', () => {
  assert.equal(new Set(PROVIDERS.map((p) => p.id)).size, PROVIDERS.length);
  for (const p of PROVIDERS) assert.match(p.baseUrl, /^https?:\/\//);
});

test('Magpie discovers a local port and preserves model capabilities and route IDs', async (t) => {
  let service = 'magpie';
  const requests: { path?: string; authorization?: string }[] = [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url, authorization: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/hello') res.end(JSON.stringify({ name: service }));
    else if (req.url === '/v1/models') res.end(JSON.stringify({ data: [
      { id: 'auto/vision', display_name: 'Vision model', modalities: { input: ['text', 'image'] }, reasoning: true,
        reasoning_levels: ['low', 'high'], context_window: 100_000, max_output_tokens: 8_192, pricing: { prompt: '0.000002' } },
      { id: 'vendor/text', modalities: { input: ['text'] } },
      { id: 'vendor/image', kind: 'image' },
      { id: 'vendor/no-tools', tool_call: false },
    ] }));
    else res.writeHead(404).end();
  }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const dir = await mkdtemp(join(tmpdir(), 'frametell-magpie-'));
  const saved = process.env.XDG_CONFIG_HOME;
  t.after(async () => {
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = saved;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.XDG_CONFIG_HOME = dir;
  await mkdir(join(dir, 'magpie'));
  await writeFile(join(dir, 'magpie', 'settings.json'), JSON.stringify({ port: address.port }));

  const catalog = await createCatalog({ keys: [] });
  const listed = await catalog.available();
  assert.deepEqual(listed.filter((m) => m.provider === 'magpie').map((m) => [m.id, m.vision]), [['auto/vision', true], ['vendor/text', false]]);
  assert.equal((await catalog.defaultModel())?.id, 'auto/vision');
  const model = catalog.get('magpie', 'auto/vision');
  assert.ok(model);
  assert.equal(model.name, 'Vision model');
  assert.equal(model.baseUrl, `http://127.0.0.1:${address.port}/v1`);
  assert.equal(model.reasoning, true);
  assert.equal(model.thinkingLevelMap?.medium, 'low');
  assert.equal(model.contextWindow, 100_000);
  assert.equal(model.maxTokens, 8_192);
  assert.equal(model.cost.input, 2);
  assert.deepEqual(requests.splice(0), [
    { path: '/api/hello', authorization: undefined },
    { path: '/v1/models', authorization: 'Bearer magpie-frametell' },
  ]);

  service = 'another-service';
  const excluded = await createCatalog({ keys: [], only: ['openai'] });
  assert.equal(excluded.get('magpie', 'auto/vision'), undefined);
  assert.deepEqual(requests, []);
  assert.equal((await createCatalog({ keys: [] })).get('magpie', 'auto/vision'), undefined);
  assert.deepEqual(requests.splice(0), [{ path: '/api/hello', authorization: undefined }]);

  const explicit = await createCatalog({ keys: [{ providerId: 'magpie', apiKey: 'test-key' }], baseUrls: { magpie: `http://127.0.0.1:${address.port}` } });
  assert.ok(explicit.get('magpie', 'auto/vision'));
  assert.deepEqual(requests, [{ path: '/v1/models', authorization: 'Bearer test-key' }]);
});

test('Magpie requires a gateway key for a remote URL', async () => {
  const catalog = await createCatalog({ keys: [], baseUrls: { magpie: 'https://gateway.example.com/v1' }, models: { magpie: ['custom-model'] } });
  assert.equal(catalog.get('magpie', 'custom-model'), undefined);
});
