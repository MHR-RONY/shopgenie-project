// Demonstrates: typed job payloads per queue, with a runtime check that every payload carries a tenant ID.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

// Every payload extends JobPayload, so an untenanted job cannot typecheck.
// Payloads carry ids, not copies of Mongo state, and timestamps are ISO strings
// because BullMQ JSON-serializes the payload.

import type { ChannelKey, MessageKind } from "../db/types.js";
import { InternalError } from "../errors/index.js";

export interface JobPayload {
  // From the session or webhook tenant resolution — never from client input.
  tenantId: string;

  // Joins a worker log line back to the HTTP log line that produced it.
  requestId?: string;
}

// jobRecordId is required so the producer must create the tracking document
// before enqueueing; otherwise a fast worker finishes before the row exists.
export interface TrackedJobPayload extends JobPayload {
  jobRecordId: string;
}

export interface JobProgress {
  processed: number;
  total?: number;
  message?: string;
}

// Signature, tenant and quota checks have all passed before a job of this shape
// exists; the worker re-reads live quota rather than trusting a frozen number.
// Phase 1 only produces kind "text" on channel "messenger".
export interface InboundMessageJob extends JobPayload {
  channel: ChannelKey;

  // Page id / phone-number id the message arrived on — how the tenant was resolved.
  channelExternalId: string;

  // PSID on Messenger, wa_id on WhatsApp.
  customerExternalId: string;

  customerName?: string;

  // Also the dedupe key: Meta redelivers whenever our 200 is slow, and a double
  // reply is visible to the customer.
  externalMessageId: string;

  kind: MessageKind;

  // Present for kind "text".
  text?: string;

  // Platform URLs, deliberately not fetched at enqueue time — downloading in the
  // webhook handler would delay the 200 Meta is waiting for.
  attachmentUrls?: string[];

  attachmentMediaIds?: string[];

  repliedToExternalId?: string;

  // ISO 8601.
  sentAt: string;

  // Set when the webhook already upserted the conversation.
  conversationId?: string;
}

export interface ProductImportJob extends TrackedJobPayload {
  // Storage key, never a client-supplied filesystem path.
  fileKey: string;

  originalFilename: string;

  // Optional: the importer falls back to matching headers by name when the client
  // did not run the mapping step.
  columnMap?: Record<string, string>;

  onDuplicate: "skip" | "update";

  dryRun?: boolean;
}

// The url must pass the SSRF rules BEFORE enqueueing: once a job exists the
// worker treats it as approved.
export interface SiteScrapeJob extends TrackedJobPayload {
  url: string;

  // Bounded at the producer so one tenant cannot occupy a worker.
  maxPages: number;
}

// Audience and message live on the broadcast document; the worker resolves them so
// a queued job cannot go out with a stale draft.
export interface BroadcastSendJob extends TrackedJobPayload {
  broadcastId: string;
  channel: ChannelKey;

  // Set by the worker when it re-enqueues a continuation, so a retry does not
  // message the first batch twice.
  resumeAfterRecipientId?: string;
}

// Only the source id: the document knows its own kind, and duplicating that here
// would create a second enum to keep in step with db/types.ts.
export interface TrainingIngestJob extends TrackedJobPayload {
  trainingSourceId: string;

  // Re-embed content that already has vectors, e.g. after a model change.
  reembed?: boolean;
}

// Only the id: the Followup document is the source of truth and the worker re-reads it,
// so a payload that carried dueAt or the message text could disagree with the row it names.
export interface FollowupSendJob extends JobPayload {
  followupId: string;
}

export interface CommentEventJob extends JobPayload {
  verb: "add" | "edit" | "remove" | "hide" | "unhide";

  pageId: string;

  externalCommentId: string;

  postId: string;

  parentCommentId: string | null;

  commenterExternalId: string;
  commenterName: string | null;

  message: string | null;

  createdTime: string;
}

export interface ProductIndexJob extends JobPayload {
  productId: string;
  imageId: string;
}

// The single mapping every other queue module is generic over.
export type JobPayloadMap = {
  "inbound-message": InboundMessageJob;
  "product-import": ProductImportJob;
  "site-scrape": SiteScrapeJob;
  "broadcast-send": BroadcastSendJob;
  "training-ingest": TrainingIngestJob;
  "comment-event": CommentEventJob;
  "followup-send": FollowupSendJob;
  "product-index": ProductIndexJob;
};

export type QueueName = keyof JobPayloadMap;

export type JobPayloadFor<K extends QueueName> = JobPayloadMap[K];

// `satisfies` ties each value back to JobPayloadMap, so a typo is a compile error
// rather than a job posted to a queue nobody consumes.
export const QUEUE_NAMES = {
  inboundMessage: "inbound-message",
  productImport: "product-import",
  siteScrape: "site-scrape",
  broadcastSend: "broadcast-send",
  trainingIngest: "training-ingest",
  commentEvent: "comment-event",
  followupSend: "followup-send",
  productIndex: "product-index",
} as const satisfies Record<string, QueueName>;

export const QUEUE_NAME_VALUES = Object.values(QUEUE_NAMES);

// Its own class so classifyFailure can recognise it by type: a payload fixed at
// enqueue time cannot gain a tenantId between attempts, so retrying is pointless.
export class MissingTenantScopeError extends InternalError {}

// Runtime backstop for the tenant rule: reaching this means an untyped call site or
// a payload rebuilt from parsed JSON, so it is a bug, not a ValidationError. The
// message names only the invariant, never an id or customer text.
export function assertTenantScoped(payload: unknown): asserts payload is JobPayload {
  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof (payload as { tenantId?: unknown }).tenantId !== "string" ||
    (payload as { tenantId: string }).tenantId.length === 0
  ) {
    throw new MissingTenantScopeError("A queued job was rejected because it carries no tenantId.");
  }
}
