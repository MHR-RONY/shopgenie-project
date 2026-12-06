// Demonstrates: swappable AI vendors behind one registry. Lazy and memoised clients, a total record so a new vendor without a factory is a compile error, and a fallback chain of tiers.
// Vendor model names are read from configuration here, not written in this file.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

/**
 * Slug → provider instance.
 *
 * This is the seam the project's rule depends on: "a provider switch must never
 * require changing code outside `src/ai/providers/`". Business logic asks for a
 * tenant's slug and receives an `AIProvider`; it never imports a vendor file and
 * never learns which one it got. Adding a fifth vendor means one new file in
 * `providers/` plus one line in the table below.
 *
 * Two constraints shape the caching:
 *
 * - **Lazy.** Constructing all four at import time would call
 *   `requireProviderKey` for providers whose keys are *optional* in `env.ts`, so
 *   importing this module would crash the whole process on a deployment that only
 *   configured OpenAI — which is every deployment in the current build phase.
 * - **Memoized.** The OpenAI SDK client sets up an agent and connection pool;
 *   building one per inbound message would discard keep-alive on the hottest path
 *   in the system and add a TLS handshake to every customer reply.
 *
 * The instances are stateless apart from that client, so sharing one per slug
 * across every tenant is safe: tenant-specific values (model, temperature) all
 * arrive as per-call options, never as constructor state. Holding tenant config on
 * a provider instance would be a cross-tenant leak, which is why the interface
 * puts every varying value in the options bag.
 */

import { isProviderConfigured } from "../config/env.js";
import { AI_PROVIDERS, type AIProviderSlug } from "../db/types.js";
import { AIProviderError, ValidationError } from "../errors/index.js";
import { logger } from "../observability/logger.js";
import { isProviderEnabled } from "./providerEnablement.js";
import { configuredModel } from "./providerModels.js";
import type {
  AIProvider,
  AnalyzeImageOptions,
  GenerateReplyOptions,
  GenerateSpeechOptions,
  TranscribeAudioOptions,
} from "./provider.types.js";
import { classifyFailure } from "../queue/worker.js";
import { runChain, type ChainAttempt } from "./withRetry.js";
import { ClaudeProvider } from "./providers/claudeProvider.js";
import {
  GOOGLE_FALLBACK_MODEL,
  GoogleAiStudioProvider,
} from "./providers/googleAiStudioProvider.js";
import { GrokProvider } from "./providers/grokProvider.js";
import { OpenAIProvider } from "./providers/openaiProvider.js";
import { OPENROUTER_FALLBACK_MODEL, OpenRouterProvider } from "./providers/openrouterProvider.js";

/**
 * Constructors, not instances — see the lazy note above.
 *
 * Typed as a total record over `AIProviderSlug`, so adding a slug to
 * `db/types.ts` without adding a provider here is a compile error rather than a
 * runtime "unknown provider" a tenant discovers for us.
 */
const FACTORIES: Record<AIProviderSlug, () => AIProvider> = {
  openai: () => new OpenAIProvider(),
  claude: () => new ClaudeProvider(),
  google: () => new GoogleAiStudioProvider(),
  openrouter: () => new OpenRouterProvider(),
  grok: () => new GrokProvider(),
};

/**
 * The variable an operator has to set, per slug.
 *
 * Spelled out because the slug does not predict the variable name: `claude` reads
 * `ANTHROPIC_API_KEY`, and "set CLAUDE_API_KEY" would send whoever is fixing the
 * deployment down the wrong path.
 */
const ENV_VARS: Record<AIProviderSlug, string> = {
  openai: "OPENAI_API_KEY",
  claude: "ANTHROPIC_API_KEY",
  google: "GOOGLE_AI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  grok: "GROK_API_KEY",
};

const instances = new Map<AIProviderSlug, AIProvider>();

/**
 * Resolve a slug to its provider.
 *
 * Throws `AIProviderError(..., retryable: false)` when the key is missing: a
 * queued job must not be re-enqueued for a configuration gap, because the retry
 * will fail identically until a human edits the environment. Checking here rather
 * than letting `requireProviderKey` throw a raw `Error` also keeps the project's
 * "throw these, don't throw raw Errors" true across the layer, and lets the
 * message name the variable.
 */
export function getProvider(slug: AIProviderSlug): AIProvider {
  if (!isProviderEnabled(slug)) {
    throw new AIProviderError(
      slug,
      `The "${slug}" AI provider is switched off for this platform. Re-enable it under Admin → Settings → AI, or point this workspace at an enabled provider.`,
      false,
      { context: { disabledBy: "platform_settings" } },
    );
  }

  const cached = instances.get(slug);
  if (cached) return cached;

  if (!isProviderConfigured(slug)) {
    throw new AIProviderError(
      slug,
      `The "${slug}" AI provider is not configured on this server. Set ${ENV_VARS[slug]}, or switch this workspace to a configured provider.`,
      false,
      { context: { missingEnvVar: ENV_VARS[slug] } },
    );
  }

  const provider = FACTORIES[slug]();
  instances.set(slug, provider);
  return provider;
}

/**
 * Validate a slug coming from outside the type system.
 *
 * A tenant's stored provider is a string once it has been through Mongo, and a
 * document written before a slug was renamed would otherwise index `FACTORIES`
 * with `undefined` and fail as a `TypeError` deep in the worker.
 */
export function isProviderSlug(value: unknown): value is AIProviderSlug {
  return typeof value === "string" && (AI_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Resolve an unvalidated slug, e.g. straight off a tenant's bot settings.
 *
 * `ValidationError` rather than `AIProviderError` for an unrecognised slug: the
 * provider is not at fault, the stored settings are, and the 400 points at the
 * thing that needs correcting.
 */
export function getProviderBySlug(value: unknown): AIProvider {
  if (!isProviderSlug(value)) {
    throw new ValidationError("That AI provider is not one this platform supports.", {
      fields: { provider: `Choose one of: ${AI_PROVIDERS.join(", ")}.` },
      context: { received: typeof value === "string" ? value : typeof value },
    });
  }
  return getProvider(value);
}

export function configuredProviders(): AIProviderSlug[] {
  return AI_PROVIDERS.filter((slug) => isProviderConfigured(slug) && isProviderEnabled(slug));
}

/**
 * The provider used when a tenant has expressed no preference.
 *
 * `OPENAI_API_KEY` is the one required
 * provider key in `env.ts`, so this cannot fail on a server that booted.
 */
export const DEFAULT_PROVIDER_SLUG: AIProviderSlug = "openai";

export function getDefaultProvider(): AIProvider {
  return getProvider(DEFAULT_PROVIDER_SLUG);
}

export function defaultModelId(): string | null {
  if (!isProviderEnabled(DEFAULT_PROVIDER_SLUG)) return null;
  if (!isProviderConfigured(DEFAULT_PROVIDER_SLUG)) return null;
  return getProvider(DEFAULT_PROVIDER_SLUG).defaultModel;
}

export type ResolvedModel = { id: string; source: "platform_default" | "tenant_override" };

export function resolveActiveModel(
  storedOverride: string | null | undefined,
): ResolvedModel | null {
  const override = storedOverride?.trim();
  if (override) return { id: override, source: "tenant_override" };
  const fallback = defaultModelId();
  return fallback === null ? null : { id: fallback, source: "platform_default" };
}

export const FALLBACK_PROVIDER_SLUG: AIProviderSlug = "openrouter";

export const PROVIDER_CHAIN: readonly AIProviderSlug[] = ["openai", "google", "openrouter"];

export const PRIMARY_RETRIES = 1;

export const FALLBACK_RETRIES = 0;

export const FALLBACK_ATTEMPT_TIMEOUT_MS = 20_000;

export type FallbackTarget = { provider: AIProvider; model: string };

type Tier = { readonly provider: AIProvider; readonly model: string | null };

type AttemptOverrides = { model?: string; timeoutMs: number };

export type ChainTierView = {
  slug: AIProviderSlug;
  model: string;
  position: number;
};

const CHAIN_DEFAULT_MODEL: Partial<Record<AIProviderSlug, string>> = {
  openrouter: OPENROUTER_FALLBACK_MODEL,
  google: GOOGLE_FALLBACK_MODEL,
};

function tierModel(slug: AIProviderSlug, fallbackModel: string | null): string | null {
  return configuredModel(slug) ?? fallbackModel ?? CHAIN_DEFAULT_MODEL[slug] ?? null;
}

export function resolveProviderChain(): Tier[] {
  const tiers: Tier[] = [];

  for (const slug of PROVIDER_CHAIN) {
    if (!isProviderEnabled(slug)) continue;
    if (!isProviderConfigured(slug)) continue;

    try {
      const provider = getProvider(slug);
      tiers.push({ provider, model: tierModel(slug, null) });
    } catch (error) {
      logger.error(
        { err: error, provider: slug },
        "an AI tier named in the chain could not be constructed; the chain runs without it",
      );
    }
  }

  return tiers;
}

export function chainTiers(): ChainTierView[] {
  return resolveProviderChain().map((tier, index) => ({
    slug: tier.provider.slug,
    model: tier.model ?? tier.provider.defaultModel,
    position: index + 1,
  }));
}

class ChainedProvider implements AIProvider {
  readonly slug: AIProviderSlug;
  readonly defaultModel: string;

  private readonly tiers: readonly Tier[];
  private readonly primary: Tier;
  private readonly tenantId: string | null;

  constructor(input: { tiers: readonly Tier[]; tenantId: string | null }) {
    const [first] = input.tiers;
    if (!first) {
      throw new AIProviderError(
        "none",
        "No AI provider on this platform is both configured and switched on, so no reply can be generated. Set a provider API key, or re-enable one under Admin → Settings → AI.",
        false,
        { context: { chain: [...PROVIDER_CHAIN] } },
      );
    }

    this.tiers = input.tiers;
    this.primary = first;
    this.tenantId = input.tenantId;
    this.slug = first.provider.slug;
    this.defaultModel = first.model ?? first.provider.defaultModel;
  }

  generateReply(
    systemPrompt: string,
    userMessage: string,
    opts: GenerateReplyOptions = {},
  ): Promise<string> {
    return this.run("chat", opts, (provider, overrides) =>
      provider.generateReply(systemPrompt, userMessage, { ...opts, ...overrides }),
    );
  }

  analyzeImage(
    imageBuffer: Buffer,
    prompt: string,
    opts: AnalyzeImageOptions = {},
  ): Promise<string> {
    return this.run("vision", opts, (provider, overrides) =>
      provider.analyzeImage(imageBuffer, prompt, { ...opts, ...overrides }),
    );
  }

  transcribeAudio(audioBuffer: Buffer, opts?: TranscribeAudioOptions): Promise<string> {
    return this.primary.provider.transcribeAudio(audioBuffer, opts);
  }

  generateSpeech(text: string, opts?: GenerateSpeechOptions): Promise<Buffer> {
    return this.primary.provider.generateSpeech(text, opts);
  }

  private run<T>(
    operation: "chat" | "vision",
    opts: { model?: string; timeoutMs?: number },
    call: (provider: AIProvider, overrides: AttemptOverrides) => Promise<T>,
  ): Promise<T> {
    const timeoutMs = opts.timeoutMs ?? FALLBACK_ATTEMPT_TIMEOUT_MS;
    const context = { tenantId: this.tenantId, operation };

    const modelFor = (tier: Tier): string | null =>
      tier.provider.slug === this.primary.provider.slug ? (opts.model ?? tier.model) : tier.model;

    const models = new Map<string, string | null>(
      this.tiers.map((tier) => [tier.provider.slug, modelFor(tier)]),
    );

    const attempts: ChainAttempt<AIProvider>[] = this.tiers.map((tier, index) => ({
      provider: tier.provider,
      retry: { retries: index === 0 ? PRIMARY_RETRIES : FALLBACK_RETRIES, context },
    }));

    return runChain<AIProvider, T>({
      attempts,
      call: (provider) => {
        const model = models.get(provider.slug) ?? null;
        return call(provider, { ...(model === null ? {} : { model }), timeoutMs });
      },
      context,
      onFallback: (previousError, target) => {
        logger.error(
          {
            ...context,
            primaryProvider: this.slug,
            provider: target.slug,
            model: models.get(target.slug) ?? target.defaultModel,
            reason: fallbackReason(previousError),
          },
          "AI fallback activated: the primary provider failed and this reply is being served by the fallback",
        );
      },
    });
  }
}

function fallbackReason(error: AIProviderError): string {
  const status = error.context?.["providerStatus"];
  if (typeof status === "number") return `http_${status}`;

  const code = error.context?.["providerCode"];
  if (typeof code === "string" && code.length > 0) return code;

  return classifyFailure(error).reason;
}

export function resolveFallbackTarget(primarySlug: AIProviderSlug): FallbackTarget | null {
  if (primarySlug === FALLBACK_PROVIDER_SLUG) return null;
  if (!isProviderEnabled(FALLBACK_PROVIDER_SLUG)) return null;
  if (!isProviderConfigured(FALLBACK_PROVIDER_SLUG)) return null;

  try {
    const provider = getProvider(FALLBACK_PROVIDER_SLUG);
    return {
      provider,
      model: tierModel(FALLBACK_PROVIDER_SLUG, OPENROUTER_FALLBACK_MODEL) ?? OPENROUTER_FALLBACK_MODEL,
    };
  } catch (error) {
    logger.error(
      { err: error, provider: FALLBACK_PROVIDER_SLUG },
      "AI fallback provider could not be constructed; running without a fallback",
    );
    return null;
  }
}

export function providerWithFallback(input: {
  primary: AIProvider;
  fallback: FallbackTarget | null;
  tenantId: string | null;
}): AIProvider {
  const tiers: Tier[] = [{ provider: input.primary, model: null }];
  if (input.fallback && input.fallback.provider.slug !== input.primary.slug) {
    tiers.push({ provider: input.fallback.provider, model: input.fallback.model });
  }
  return new ChainedProvider({ tiers, tenantId: input.tenantId });
}

export function getProviderWithFallback(tenantId: string | null): AIProvider {
  return new ChainedProvider({ tiers: resolveProviderChain(), tenantId });
}
