import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProvider, envApiKeyAuth, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { MAGPIE } from './providers.js';

const LOCAL_KEY = 'magpie-frametell';
const HEADERS = { 'User-Agent': 'Frametell' };

/** Discover the local gateway without writing to Magpie's settings. */
export async function localMagpieUrl(): Promise<string | undefined> {
  const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const url = new URL(MAGPIE.baseUrl);
  try {
    const { port } = JSON.parse(await readFile(path.join(config, 'magpie', 'settings.json'), 'utf8'));
    if (Number.isInteger(port) && port > 0 && port <= 65535) url.port = String(port);
  } catch { /* use Magpie's default port */ }
  try {
    const hello = await fetch(new URL('/api/hello', url), { signal: AbortSignal.timeout(750), redirect: 'error' });
    if (!hello.ok) return;
    const identity = (await hello.json()) as { name?: string } | null;
    if (identity?.name === MAGPIE.id) return url.href;
  } catch { /* Magpie is optional */ }
}

export function magpieKey(baseUrl: string, key?: string): string | undefined {
  try {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
    return key?.trim() || (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ? LOCAL_KEY : undefined);
  } catch { return undefined; }
}

type MagpieModel = {
  id: string;
  display_name?: string;
  kind?: string;
  tool_call?: boolean;
  modalities?: { input?: string[] };
  reasoning?: boolean;
  reasoning_levels?: string[];
  context_window?: number;
  max_output_tokens?: number;
  pricing?: Record<string, string | number>;
};

function perMillion(price?: string | number): number {
  const value = Number(price) * 1_000_000;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function thinkingLevelMap(levels?: string[]): Model<'openai-completions'>['thinkingLevelMap'] {
  if (!levels?.length) return undefined;
  const efforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  let available: string | null = null;
  const map: Model<'openai-completions'>['thinkingLevelMap'] = {};
  for (const effort of efforts) {
    if (levels.includes(effort)) available = effort;
    // Pi otherwise rounds an unsupported level up (e.g. medium to high on DeepSeek).
    map[effort] = effort === 'xhigh' || effort === 'max' ? (levels.includes(effort) ? effort : null) : available;
  }
  return map;
}

export function magpieProvider(baseUrl: string, ids: string[]) {
  const model = (entry: MagpieModel): Model<'openai-completions'> => ({
    id: entry.id, name: entry.display_name || entry.id, api: 'openai-completions', provider: MAGPIE.id, baseUrl,
    input: entry.modalities?.input?.includes('image') ? ['text', 'image'] : ['text'],
    reasoning: entry.reasoning === true, thinkingLevelMap: thinkingLevelMap(entry.reasoning_levels),
    contextWindow: entry.context_window || 128_000, maxTokens: entry.max_output_tokens || 32_000,
    cost: {
      input: perMillion(entry.pricing?.prompt), output: perMillion(entry.pricing?.completion),
      cacheRead: perMillion(entry.pricing?.input_cache_read), cacheWrite: perMillion(entry.pricing?.input_cache_write),
    },
    headers: HEADERS,
    compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true, thinkingFormat: 'openai' },
  });
  return createProvider({
    id: MAGPIE.id, name: MAGPIE.name, baseUrl,
    auth: { apiKey: envApiKeyAuth('Magpie gateway key', ['MAGPIE_GATEWAY_KEY']) },
    models: ids.map((id) => model({ id })),
    async fetchModels({ signal, credential }) {
      const headers = credential?.type === 'api_key' ? { ...HEADERS, Authorization: `Bearer ${credential.key}` } : HEADERS;
      const response = await fetch(`${baseUrl}/models`, { headers, signal });
      if (!response.ok) throw new Error(`Magpie /models: HTTP ${response.status}`);
      const { data } = (await response.json()) as { data: MagpieModel[] };
      return data.filter((m) => m?.id && (!m.kind || m.kind === 'chat') && m.tool_call !== false).map(model);
    },
    api: openAICompletionsApi(),
  });
}
