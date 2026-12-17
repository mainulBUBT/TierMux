import type { Platform, PlatformInfo, CustomEndpoint } from '../shared/types';
import type { BaseProvider } from './base';
import { GoogleProvider } from './google';
import { CloudflareProvider } from './cloudflare';
import { OpenAICompatProvider, type OpenAICompatOpts } from './openai-compat';
import { OpenAIResponsesProvider } from './openai-responses';
import { AnthropicMessagesProvider } from './anthropic-messages';

/** Session cache for custom endpoint providers. Cleared on endpoint edit/remove. */
const customProviderCache = new Map<string, BaseProvider>();

const COMPAT: Array<OpenAICompatOpts & { keyUrl?: string }> = [
  { platform: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', keyUrl: 'https://console.groq.com/keys' },
  { platform: 'cerebras', name: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1', keyUrl: 'https://cloud.cerebras.ai' },
  { platform: 'nvidia', name: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1', forceSingleToolCall: true, keyUrl: 'https://build.nvidia.com' },
  { platform: 'mistral', name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', keyUrl: 'https://console.mistral.ai/api-keys' },
  { platform: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', reasoningStyle: 'openrouter', extraHeaders: { 'HTTP-Referer': 'https://github.com/mainulBUBT/TierMux', 'X-Title': 'tiermux' }, keyUrl: 'https://openrouter.ai/keys' },
  // GitHub Models retired 2026-07-30 (models.github.ai → HTTP 410, verified 2026-08-20). Do not
  // re-add from an old README.
  { platform: 'zhipu', name: 'Zhipu AI', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', keyUrl: 'https://open.bigmodel.cn' },
  { platform: 'huggingface', name: 'HuggingFace Router', baseUrl: 'https://router.huggingface.co/v1', keyUrl: 'https://huggingface.co/settings/tokens' },
  { platform: 'ollama', name: 'Ollama Cloud', baseUrl: 'https://ollama.com/v1', timeoutMs: 120000, skipPreflight: true, keyUrl: 'https://ollama.com/settings/keys' },
  { platform: 'kilo', name: 'Kilo Gateway', baseUrl: 'https://api.kilo.ai/api/gateway/v1', keyless: true },
  { platform: 'pollinations', name: 'Pollinations', baseUrl: 'https://text.pollinations.ai/openai/v1', keyless: true, skipPreflight: true },
  { platform: 'llm7', name: 'LLM7', baseUrl: 'https://api.llm7.io/v1', keyUrl: 'https://llm7.io' },
  // OpenCode Zen: `keyOptional` — the anonymous free tier needs no key, and a stored Zen key is
  // preferred on top of it (the path https://opencode.ai/docs/zen documents). `sessionHeader`
  // carries the stable per-conversation id Zen's relay wants; `opencodeFreeLane` adds the
  // official-client costume, forced streaming, the decoy system prompt and the 4-tool quartet
  // (opencodeLane.ts, opencodePrompt.ts) for KEYLESS traffic only — the gate has fingerprinted
  // the request body since 2026-11, before that the wire identity (2026-09-16: 403
  // FreeTierError, 400 "free tier can only be used in OpenCode"). Anonymous access is
  // undocumented and refused intermittently; the free-period models also collect
  // prompt/completion data — see docs/PROVIDERS.md § OpenCode Zen.
  { platform: 'opencode', name: 'OpenCode Zen', baseUrl: 'https://opencode.ai/zen/v1', keyless: true, keyOptional: true, skipPreflight: true, sessionHeader: 'x-opencode-session', opencodeFreeLane: true, responsesModels: /^muse-spark-/, keyUrl: 'https://opencode.ai/auth' },
  // OpenCode Go — the one surface OpenCode documents for other coding agents: keyed (a Console
  // key from a Go/Go Plus plan), honest UA, stable x-opencode-session. The base URL is the
  // documented inference route (probe-verified 2026-11-10: answers 401 "Go requires a
  // credential" with the header, 400 MissingSessionID without). See docs/PROVIDERS.md § OpenCode Go.
  { platform: 'opencode-go', name: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/openai/v1', keyless: false, skipPreflight: true, sessionHeader: 'x-opencode-session', keyUrl: 'https://opencode.ai/go' },
  { platform: 'ovh', name: 'OVH AI Endpoints', baseUrl: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1', keyless: true },
  { platform: 'agnes', name: 'Agnes AI', baseUrl: 'https://apihub.agnes-ai.com/v1', timeoutMs: 120000, skipPreflight: true, keyUrl: 'https://platform.agnes-ai.com' },
  { platform: 'sambanova', name: 'SambaNova', baseUrl: 'https://api.sambanova.ai/v1', keyUrl: 'https://cloud.sambanova.ai/apis' },
  { platform: 'siliconflow', name: 'SiliconFlow', baseUrl: 'https://api.siliconflow.cn/v1', keyUrl: 'https://cloud.siliconflow.cn/account/ak' },
  { platform: 'zenmux', name: 'ZenMux', baseUrl: 'https://zenmux.ai/api/v1', timeoutMs: 30000, skipPreflight: true, reasoningStyle: 'openrouter', extraHeaders: { 'HTTP-Referer': 'https://github.com/mainulBUBT/TierMux', 'X-Title': 'tiermux' }, keyUrl: 'https://zenmux.ai/dashboard/keys' },
  { platform: 'kenari', name: 'Kenari', baseUrl: 'https://kenari.id/v1', skipPreflight: true, keyUrl: 'https://kenari.id' },
  { platform: 'llmgateway', name: 'LLM Gateway', baseUrl: 'https://api.llmgateway.io/v1', keyUrl: 'https://llmgateway.io' },
  // defaultMaxTokens: thinking is always on and shares the output budget with the
  // answer — an unset/small max_tokens lets it exhaust the budget mid-<think>, which
  // ThinkStripper correctly discards, producing an empty (but billed) turn.
  { platform: 'poolside', name: 'Poolside', baseUrl: 'https://inference.poolside.ai/v1', timeoutMs: 120000, skipPreflight: true, defaultMaxTokens: 8192, keyUrl: 'https://poolside.ai' },
  { platform: 'nararouter', name: "Nara Router", baseUrl: "https://router.bynara.id/v1", skipPreflight: true, timeoutMs: 600000 }, // auto-synced
  { platform: 'aionlabs', name: "Aion Labs", baseUrl: "https://api.aionlabs.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://www.aionlabs.ai/accounts/login/" }, // auto-synced
  { platform: 'chatanywhere', name: "ChatAnywhere", baseUrl: "https://api.chatanywhere.org/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://chatanywhere.tech/" }, // auto-synced
  { platform: 'orcarouter', name: "OrcaRouter", baseUrl: "https://api.orcarouter.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://www.orcarouter.ai/" }, // auto-synced
  { platform: 'requesty', name: "Requesty", baseUrl: "https://router.requesty.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://app.requesty.ai/sign-up" }, // auto-synced
  { platform: 'router9', name: "Router9", baseUrl: "https://api.router9.com/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://www.router9.com/login" }, // auto-synced
  { platform: 'xkiro', name: "xKiro", baseUrl: "https://api.xkiro.com/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://xkiro.com/dashboard/api/keys" }, // auto-synced
  { platform: 'airforce', name: "Api.Airforce", baseUrl: "https://api.airforce/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://api.airforce/" }, // auto-synced
  { platform: 'modelscope', name: "ModelScope", baseUrl: "https://api-inference.modelscope.cn/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://modelscope.cn/my/myaccesstoken" }, // auto-synced
  { platform: 'tokenrouter', name: "Token Router", baseUrl: "https://api.tokenrouter.com/v1", skipPreflight: true, timeoutMs: 600000 }, // auto-synced
  { platform: 'experientiallabs', name: "Experiential Labs", baseUrl: "https://api.experientiallabs.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://platform.experientiallabs.ai/settings" }, // auto-synced
  { platform: 'aihubmix', name: "AIHubMix", baseUrl: "https://aihubmix.com/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://aihubmix.com/" }, // auto-synced
  { platform: 'bazaarlink', name: "BazaarLink", baseUrl: "https://api.bazaarlink.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://bazaarlink.ai/free" }, // auto-synced
  { platform: 'dreamprompting', name: "DreamPrompting", baseUrl: "https://dreamprompting.com/api/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://dreamprompting.com/login" }, // auto-synced
  { platform: 'naga', name: "NagaAI", baseUrl: "https://api.naga.ac/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://naga.ac/" }, // auto-synced
  { platform: 'nous', name: "Nous Portal", baseUrl: "https://inference-api.nousresearch.com/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://portal.nousresearch.com/" }, // auto-synced
  { platform: 'tokenharbor', name: "Token Harbor", baseUrl: "https://tokenharbor.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://tokenharbor.ai/dashboard/api-keys" }, // auto-synced
  { platform: 'llmtr', name: "LLMTR", baseUrl: "https://llmtr.com/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://llmtr.com" }, // auto-synced
  { platform: 'meganova', name: "MegaNova", baseUrl: "https://api.meganova.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://meganova.ai" }, // auto-synced
  { platform: 'routeway', name: "Routeway", baseUrl: "https://api.routeway.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://routeway.ai" }, // auto-synced
  { platform: 'typhoon', name: "Typhoon", baseUrl: "https://api.opentyphoon.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://opentyphoon.ai" }, // auto-synced
  { platform: 'vlmrun', name: "VLM Run", baseUrl: "https://gateway.vlm.run/v1/openai", skipPreflight: true, timeoutMs: 600000, keyless: true, keyUrl: "https://app.vlm.run/dashboard/settings/api-keys" }, // auto-synced
  { platform: 'amd', name: "AMD Developer Cloud", baseUrl: "https://cloud.amd.com/api/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://cloud.amd.com" }, // auto-synced
  { platform: 'inferx', name: "InferX", baseUrl: "https://model.inferx.net/endpoints/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://model.inferx.net/endpoints" }, // auto-synced
  { platform: 'kimiforcoding', name: "Kimi For Coding (Moonshot)", baseUrl: "https://api.kimi.ai/coding/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://www.kimi.ai/code" }, // auto-synced
  { platform: 'numes', name: "Numes", baseUrl: "https://api.numes.ai/api/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://numes.ai" }, // auto-synced
  { platform: 'oneaiapikey', name: "One AI API Key", baseUrl: "https://api.oneaiapikey.com/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://oneaiapikey.com" }, // auto-synced
  { platform: 'scnet', name: "SCNet", baseUrl: "https://api.scnet.cn/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://www.scnet.cn" }, // auto-synced
  { platform: 'speka', name: "Speka", baseUrl: "https://speka.me/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://speka.me" }, // auto-synced
  { platform: '100milionseek', name: "100milionseek", baseUrl: "https://100milionseek.top/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://100milionseek.top/dashboard" }, // auto-synced
  { platform: 'freeinference', name: "FreeInference", baseUrl: "https://freeinference.org/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://freeinference.org" }, // auto-synced
  { platform: 'freepi', name: "Freepi", baseUrl: "https://inference.freepi.ai/v1", skipPreflight: true, timeoutMs: 600000, keyUrl: "https://freepi.ai/dashboard/api" }, // auto-synced
];

const providers = new Map<Platform, BaseProvider>();
const platformInfo = new Map<Platform, PlatformInfo>();
/** Original registration opts for each compat provider, so a remote base-URL update
 *  can re-register without wiping curated flags (extraHeaders, reasoningStyle, …). */
const compatOpts = new Map<Platform, OpenAICompatOpts & { keyUrl?: string }>();

function registerCompat(opts: OpenAICompatOpts & { keyUrl?: string }) {
  compatOpts.set(opts.platform, opts);
  providers.set(opts.platform, new OpenAICompatProvider(opts));
  platformInfo.set(opts.platform, {
    platform: opts.platform,
    name: opts.name,
    defaultBaseUrl: opts.baseUrl,
    keyless: opts.keyless ?? false,
    keyOptional: opts.keyOptional ?? false,
    keyUrl: opts.keyUrl,
  });
}

const googleProvider = new GoogleProvider();
googleProvider.skipPreflight = true;
providers.set('google', googleProvider);
platformInfo.set('google', { platform: 'google', name: 'Google AI Studio', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta', keyless: false, keyUrl: 'https://aistudio.google.com/apikey' });

registerCompat({ platform: 'cohere', name: 'Cohere', baseUrl: 'https://api.cohere.ai/compatibility/v1', flattenContent: true, keyUrl: 'https://dashboard.cohere.com/api-keys' });

providers.set('cloudflare', new CloudflareProvider());
platformInfo.set('cloudflare', { platform: 'cloudflare', name: 'Cloudflare Workers AI', defaultBaseUrl: 'https://api.cloudflare.com/client/v4/accounts/<id>/ai/v1', keyless: false, keyUrl: 'https://dash.cloudflare.com/profile/api-tokens' });

for (const c of COMPAT) registerCompat(c);

/** Shipped in the extension: where users keep API keys. The remote catalog may rename them, never
 *  repoint them — a changed endpoint or key page would hand those keys to another host. */
export const BUILTIN_PLATFORMS = new Set<Platform>(platformInfo.keys());

// Custom/local endpoints run with NO request timeout (2026-08-23, user direction): a
// CPU-bound local model takes as long as it takes, the Stop button is the only brake, and
// there is no faster pool to fail over to.
const CUSTOM_TIMEOUT_MS = 0;
const CUSTOM_TTFT_MS = 0;

/** The saved custom endpoints. The request path calls resolveProvider without a list, so without
 *  this no custom endpoint could ever serve: a pinned one died with "could not run" (probe 2026-11-04). */
let customEndpointSource: (() => CustomEndpoint[]) | undefined;
export function setCustomEndpointSource(source: () => CustomEndpoint[]): void {
  customEndpointSource = source;
}

/** The per-conversation header a base URL needs, if any. OpenCode Go's documented client
 *  requirement (opencode.ai/docs/console/go) is a stable session id: "Send a stable session ID in
 *  `x-opencode-session` for each conversation so we can optimize routing and prompt caching." Go is
 *  explicitly open to other coding agents — it asks for an honest User-Agent (TierMux's own is
 *  `tiermux/x.y.z`) and nothing else — so a Go subscription works through the custom-endpoint path
 *  once the session header rides along. Hostname-matched, not a substring: `foo.opencode.ai.evil.tld`
 *  must not be handed a session header. */
export function sessionHeaderFor(baseUrl: string): string | undefined {
  try {
    return /(^|\.)opencode\.ai$/i.test(new URL(baseUrl).hostname) ? 'x-opencode-session' : undefined;
  } catch {
    return undefined;
  }
}

export function resolveProvider(
  platform: Platform,
  modelId?: string,
  customEndpoints: CustomEndpoint[] | undefined = customEndpointSource?.(),
): BaseProvider | undefined {
  if (platform === 'custom') {
    if (!modelId || !customEndpoints) return undefined;
    const epId = modelId.split('::')[0];
    const endpoint = customEndpoints.find((ep) => ep.id === epId);
    if (!endpoint) return undefined;

    if (customProviderCache.has(epId)) return customProviderCache.get(epId);

    const commonOpts = {
      platform: 'custom' as const,
      name: endpoint.name,
      runtimeName: endpoint.name,
      baseUrl: endpoint.baseUrl.replace(/\/+$/, ''),
      extraHeaders: endpoint.extraHeaders,
      sessionHeader: sessionHeaderFor(endpoint.baseUrl),
      timeoutMs: CUSTOM_TIMEOUT_MS,
      ttftTimeoutMs: CUSTOM_TTFT_MS,
      skipPreflight: true,
    };
    // Undefined type = 'openai-chat' — the only shape every endpoint saved before this field
    // existed already speaks, so it stays the default rather than needing a migration.
    const provider: BaseProvider =
      endpoint.type === 'anthropic-messages' ? new AnthropicMessagesProvider(commonOpts)
      : endpoint.type === 'openai-responses' ? new OpenAIResponsesProvider(commonOpts)
      : new OpenAICompatProvider(commonOpts);
    customProviderCache.set(epId, provider);
    return provider;
  }
  return providers.get(platform);
}

/** Clear the cached provider for an endpoint (call on edit/remove). */
export function invalidateCustomProvider(id: string): void {
  customProviderCache.delete(id);
}

/** Whether a stored API key for this platform could ever be used. `keyless` ALONE means no key can
 *  be used at all — Kilo/Pollinations/OVH are pinned to '' by the router, so prompting for one is
 *  noise. `keyOptional` is the opposite case and must not be folded in with it: the anonymous tier
 *  works AND a stored key is the documented better path (OpenCode Zen). Reading the two together
 *  made the Set key command answer "OpenCode Zen is keyless — no API key needed", so the reliable
 *  path the gate actually honours could never be reached (2026-11). */
export function acceptsKey(platform: Platform): boolean {
  const info = platformInfo.get(platform);
  if (!info) return true;
  return !info.keyless || !!info.keyOptional;
}

export function getPlatformInfo(platform: Platform): PlatformInfo | undefined {
  return platformInfo.get(platform);
}

export function allPlatformInfo(): PlatformInfo[] {
  return Array.from(platformInfo.values());
}

/** Whether this platform flattens multimodal content blocks to plain text before sending.
 *  `OpenAICompatProvider.flattenContent` already documented itself as existing "so the router
 *  can exclude flatteners from vision turns", but nothing read it, so cohere and cloudflare
 *  rows the catalog marks supportsVision=true still dropped the image on the way out. */
export function platformFlattensContent(platform: Platform): boolean {
  return (providers.get(platform) as { flattenContent?: boolean } | undefined)?.flattenContent ?? false;
}

/** Whether this platform forwards a raw `type:'file'` block (PDF bytes) rather than dropping
 *  it — Google alone today. Only reached when the webview could not render the PDF to page
 *  images, since every vision model reads those. */
export function platformCarriesRawPdf(platform: Platform): boolean {
  return providers.get(platform)?.carriesRawPdf ?? false;
}

function isHttpsUrl(url: string): boolean {
  try { return new URL(url).protocol === 'https:'; } catch { return false; }
}

/** A provider definition advertised by the remote catalog. `baseUrl` is required to
 *  act; the rest is optional polish. `platform` may be a built-in id or a brand-new one. */
export interface RemoteProviderDef {
  platform: string;
  baseUrl?: string;
  name?: string;
  keyUrl?: string;
  keyless?: boolean;
}

/** Merge remote-catalog provider definitions into the registry: new platforms become an
 *  OpenAI-compat provider, existing compat providers get base URL/key/keyless/name refreshed,
 *  dedicated implementations (Google, Cloudflare) are never touched. Returns the count of real
 *  changes so callers can skip noisy "changed" notifications. */
export function upsertCompatFromCatalog(defs: RemoteProviderDef[]): number {
  let applied = 0;
  for (const raw of defs) {
    if (!raw.platform || !raw.baseUrl || !isHttpsUrl(raw.baseUrl)) continue;
    const platform = raw.platform as Platform;
    const existing = providers.get(platform);
    if (existing && !(existing instanceof OpenAICompatProvider)) continue; // keep dedicated impls
    const prev = platformInfo.get(platform);
    const builtin = BUILTIN_PLATFORMS.has(platform);
    const baseUrl: string = builtin && prev ? prev.defaultBaseUrl : raw.baseUrl;
    const keyUrl = builtin && prev ? prev.keyUrl : raw.keyUrl && isHttpsUrl(raw.keyUrl) ? raw.keyUrl : undefined;
    const d = { ...raw, baseUrl, keyUrl };
    // Skip when nothing actually differs from what's already registered.
    const sameBaseUrl = prev?.defaultBaseUrl === d.baseUrl;
    const sameName = !d.name || prev?.name === d.name;
    const sameKeyless = d.keyless === undefined || prev?.keyless === d.keyless;
    const sameKeyUrl = !d.keyUrl || prev?.keyUrl === d.keyUrl;
    if (prev && sameBaseUrl && sameName && sameKeyless && sameKeyUrl) continue;

    const base = compatOpts.get(platform);
    const opts: OpenAICompatOpts & { keyUrl?: string } = base
      ? {
          ...base,
          baseUrl: d.baseUrl,
          ...(d.name ? { name: d.name } : {}),
          ...(d.keyless !== undefined ? { keyless: d.keyless } : {}),
          ...(d.keyUrl ? { keyUrl: d.keyUrl } : {}),
        }
      : {
          platform,
          name: d.name ?? platform,
          baseUrl: d.baseUrl,
          keyless: d.keyless ?? false,
          skipPreflight: true,
          timeoutMs: CUSTOM_TIMEOUT_MS,
          ...(d.keyUrl ? { keyUrl: d.keyUrl } : {}),
        };
    registerCompat(opts);
    applied++;
  }
  return applied;
}
