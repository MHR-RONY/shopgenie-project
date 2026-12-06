// Demonstrates: verifying a signed webhook over the raw bytes with a constant-time compare, failing closed when the secret is missing, and never telling the caller why it failed.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

// Signature is verified over the RAW request bytes — app.ts mounts express.raw on
// /api/webhooks before the JSON parser, since re-serialized JSON is not byte-identical.

import { createHmac, timingSafeEqual } from "node:crypto";

// Lower-cased, as Node normalizes header names.
export const META_SIGNATURE_HEADER = "x-hub-signature-256";

// Only prefix accepted; Meta's deprecated `sha1=` is rejected.
const SIGNATURE_PREFIX = "sha256=";

const DIGEST_HEX_LENGTH = 64;

const HEX_ONLY = /^[0-9a-f]+$/;

// Log-only: never put in a response body, or a prober learns which part of the forgery was wrong.
export type SignatureFailure =
  "missing_header" | "malformed_header" | "secret_unavailable" | "mismatch";

export type SignatureResult = { ok: true } | { ok: false; reason: SignatureFailure };

// appSecret is the Meta app secret, not a per-tenant credential — that is what lets
// verification run before the body is parsed and the tenant resolved.
export function verifyMetaSignature(
  rawBody: Buffer,
  header: string | undefined,
  appSecret: string | undefined,
): SignatureResult {
  if (!appSecret) {
    // Fail closed: a missing secret must not turn misconfiguration into an open ingest endpoint.
    return { ok: false, reason: "secret_unavailable" };
  }

  if (!header) return { ok: false, reason: "missing_header" };

  if (!header.startsWith(SIGNATURE_PREFIX)) return { ok: false, reason: "malformed_header" };

  const provided = header.slice(SIGNATURE_PREFIX.length).toLowerCase();

  // Checked before any buffer work: timingSafeEqual throws on length mismatch, and
  // Buffer.from(x, "hex") truncates at the first bad char, so "zz…" would equal an empty digest.
  if (provided.length !== DIGEST_HEX_LENGTH || !HEX_ONLY.test(provided)) {
    return { ok: false, reason: "malformed_header" };
  }

  const expected = createHmac("sha256", appSecret).update(rawBody).digest("hex");

  const matches = timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"));
  return matches ? { ok: true } : { ok: false, reason: "mismatch" };
}

// Query-string values: unknown because nothing here is typed by the platform.
export type HandshakeQuery = {
  "hub.mode"?: unknown;
  "hub.verify_token"?: unknown;
  "hub.challenge"?: unknown;
};

export type HandshakeResult =
  | { ok: true; challenge: string }
  | { ok: false; reason: "wrong_mode" | "bad_token" | "missing_challenge" | "token_unavailable" };

// Token comparison is constant-time: this endpoint is unauthenticated, so a timing
// oracle on META_VERIFY_TOKEN would let an attacker subscribe their own app to our callback.
export function readHandshake(
  query: HandshakeQuery,
  verifyToken: string | undefined,
): HandshakeResult {
  if (!verifyToken) return { ok: false, reason: "token_unavailable" };

  if (query["hub.mode"] !== "subscribe") return { ok: false, reason: "wrong_mode" };

  const token = query["hub.verify_token"];
  if (typeof token !== "string" || !constantTimeEquals(token, verifyToken)) {
    return { ok: false, reason: "bad_token" };
  }

  const challenge = query["hub.challenge"];
  if (typeof challenge !== "string" || challenge.length === 0) {
    return { ok: false, reason: "missing_challenge" };
  }

  return { ok: true, challenge };
}

// Hashed to a fixed width first: timingSafeEqual needs equal-length buffers, and
// short-circuiting on length would leak the secret's length.
function constantTimeEquals(a: string, b: string): boolean {
  const left = createHmac("sha256", "compare").update(a).digest();
  const right = createHmac("sha256", "compare").update(b).digest();
  return timingSafeEqual(left, right);
}
