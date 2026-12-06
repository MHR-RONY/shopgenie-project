// Demonstrates: the single place that formats errors: Zod, Mongoose, duplicate keys and body-parser errors map to clean messages, and unknown errors become a generic one.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

/**
 * The central Express error middleware.
 *
 * the project rules calls error handling a top priority: every handler forwards here,
 * and nothing else formats an error response. One place decides the status, the
 * body, and the log level.
 */

import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import mongoose from "mongoose";

import { alertOperator } from "../observability/opsAlert.js";
import {
  AppError,
  ConflictError,
  InternalError,
  NotFoundError,
  RateLimitedError,
  ValidationError,
  isAppError,
} from "../errors/index.js";

/** Turn a ZodError into field-keyed messages the client can render inline. */
function zodToFields(error: ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) {
    const path = issue.path.join(".") || "(root)";
    // Keep the first message per field — a list of five complaints about one
    // input is noise in a form.
    fields[path] ??= issue.message;
  }
  return fields;
}

/**
 * Normalize anything thrown into an AppError.
 *
 * Library errors are translated here so handlers never have to catch
 * Mongoose- or Zod-specific shapes just to produce a sane status code.
 */
function normalize(error: unknown): AppError {
  if (isAppError(error)) return error;

  if (error instanceof ZodError) {
    return new ValidationError("Some fields need attention.", { fields: zodToFields(error) });
  }

  if (error instanceof mongoose.Error.ValidationError) {
    const fields: Record<string, string> = {};
    for (const [path, issue] of Object.entries(error.errors)) {
      fields[path] = issue.message;
    }
    return new ValidationError("Some fields need attention.", { fields });
  }

  if (error instanceof mongoose.Error.CastError) {
    // A malformed ObjectId is a bad request, not a server fault. Reported as
    // not-found so probing an id space cannot distinguish "invalid" from
    // "exists but not yours".
    return new NotFoundError("Resource", { context: { path: error.path } });
  }

  // Duplicate key. Surfaces as a conflict and names the offending field, which
  // for this codebase is usually a per-tenant unique index like { tenantId, sku }.
  if (error instanceof mongoose.mongo.MongoServerError && error.code === 11000) {
    const key = Object.keys(error.keyPattern ?? {}).find((k) => k !== "tenantId") ?? "value";
    return new ConflictError(`That ${key} is already in use.`, {
      fields: { [key]: "Already in use." },
    });
  }

  /**
   * Body-parser failures.
   *
   * `express.json()` rejects malformed JSON and oversized payloads with an
   * http-errors instance. Without this branch they normalize to a 500 — which is
   * both the wrong status and, worse, logged at error level with a stack, so a
   * client sending a stray comma reads like a server fault in the logs.
   *
   * Detection is on the body-parser `type` field rather than "any error with a
   * status under 500", which would swallow genuine bugs that happen to carry a
   * status property.
   */
  const candidate = error as { type?: unknown; message?: unknown };
  if (typeof candidate.type === "string") {
    if (candidate.type === "entity.parse.failed") {
      return new ValidationError("That request body was not valid JSON.", {
        cause: error,
        context: { reason: candidate.type },
      });
    }
    if (candidate.type === "entity.too.large") {
      // Reported as 400 rather than 413: VALIDATION_ERROR is a code the client
      // already parses, and the message names the real problem. If an upload UI
      // later needs to distinguish size failures, that warrants its own code on
      // both sides rather than a status the client would fall back on.
      return new ValidationError("That request body is too large.", {
        cause: error,
        context: { reason: candidate.type },
      });
    }
  }

  const message = error instanceof Error ? error.message : String(error);
  return new InternalError(undefined, { cause: error, context: { originalMessage: message } });
}

export function errorHandler(
  error: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // Headers already sent means a stream failed mid-response; there is no way to
  // send a JSON error now, so hand it to Express to destroy the socket.
  if (res.headersSent) {
    next(error);
    return;
  }

  const appError = normalize(error);
  const log = req.log ?? console;

  const logPayload = {
    err: appError,
    code: appError.code,
    status: appError.status,
    ...(appError.context ?? {}),
  };

  if (appError.isOperational) {
    // Expected failures — a validation miss, an exhausted quota, a stale id.
    // Logged without a stack so real faults stay findable.
    log.warn({ ...logPayload, stack: undefined }, appError.message);
  } else {
    log.error(logPayload, appError.message);
    void alertOperator(
      `api-${appError.status}`,
      `${req.method} ${req.path} -> ${appError.status} ${appError.code}: ${appError.message}`,
    );
  }

  if (appError instanceof RateLimitedError) {
    res.setHeader("Retry-After", String(appError.retryAfterSeconds));
  }

  res.status(appError.status).json(appError.toBody(req.requestId));
}

/** 404 for unmatched routes, so an unknown path returns the standard body. */
export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(new NotFoundError("Endpoint", { context: { path: req.originalUrl } }));
}
