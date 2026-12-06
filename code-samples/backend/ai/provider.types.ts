// Demonstrates: one provider interface with every varying value in an options bag, token usage that is null when unmeasured, and byte-based image type detection.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

import type { AIProviderSlug } from "../db/types.js";

export type ChatTurn = {
  role: "user" | "assistant";
  content: string;
};

// `cachedInputTokens` is a subset of `inputTokens`, and every field is null rather than 0
// when unmeasured. Both are load-bearing for pricing.
export type AIUsage = {
  provider: AIProviderSlug;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  audioSeconds: number | null;
  characters: number | null;
  latencyMs: number;
};

export type UsageReporter = (usage: AIUsage) => void;

export type GenerateReplyOptions = {
  model?: string;
  temperature?: number;
  maxOutputTokens?: number;
  // Goes between the system prompt and the customer message, never inside the prompt —
  // that placement is what preserves the cacheable prefix (a project rule).
  history?: readonly ChatTurn[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onUsage?: UsageReporter;
};

export type TranscribeAudioOptions = {
  model?: string;
  // Vendors sniff the container from this extension, so a wrong one fails the call.
  filename?: string;
  language?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onUsage?: UsageReporter;
};

export type GenerateSpeechOptions = {
  model?: string;
  voice?: string;
  format?: "mp3" | "opus" | "aac" | "wav";
  timeoutMs?: number;
  signal?: AbortSignal;
  onUsage?: UsageReporter;
};

export type ExtraImage = { image: Buffer; mimeType: string };

export type AnalyzeImageOptions = {
  model?: string;
  mimeType?: string;
  extraImages?: readonly ExtraImage[];
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onUsage?: UsageReporter;
};

// All four methods exist on every vendor; a capability a vendor lacks throws a
// non-retryable AIProviderError rather than returning "".
export interface AIProvider {
  readonly slug: AIProviderSlug;
  readonly defaultModel: string;

  generateReply(
    systemPrompt: string,
    userMessage: string,
    opts?: GenerateReplyOptions,
  ): Promise<string>;

  transcribeAudio(audioBuffer: Buffer, opts?: TranscribeAudioOptions): Promise<string>;

  generateSpeech(text: string, opts?: GenerateSpeechOptions): Promise<Buffer>;

  analyzeImage(imageBuffer: Buffer, prompt: string, opts?: AnalyzeImageOptions): Promise<string>;
}

// A hung call holds a BullMQ slot for its whole duration, so a provider must time out
// rather than block the tenant's queue. 30s stays well inside the job timeout.
export const DEFAULT_TIMEOUT_MS = 30_000;

export const DEFAULT_MAX_OUTPUT_TOKENS = 600;

// Low on purpose: this bot quotes catalog prices, so creative rewording of a number is a defect.
export const DEFAULT_TEMPERATURE = 0.3;

// The bytes decide, not `Content-Type`: Messenger attachment downloads do not always carry a
// trustworthy one, and vendors reject `application/octet-stream` in the data URL.
export function detectImageMime(buffer: Buffer): string {
  if (buffer.length >= 8 && buffer.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer.subarray(0, 3).toString("hex") === "ffd8ff") {
    return "image/jpeg";
  }
  if (buffer.length >= 6) {
    const header = buffer.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  // Most chat attachments are JPEG, so guessing it beats a type the vendor rejects outright.
  return "image/jpeg";
}

export function toDataUrl(buffer: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${buffer.toString("base64")}`;
}
