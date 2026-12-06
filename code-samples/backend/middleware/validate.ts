// Demonstrates: validation that refuses client-supplied tenant or role fields, and replaces the raw input with the parsed value.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

/**
 * Request validation.
 *
 * Handlers receive parsed, typed data or the request never reaches them. The
 * parsed result replaces the raw input, so a handler cannot accidentally read an
 * unvalidated field that a client smuggled in.
 *
 * This is also where `tenantId` is refused. Tenant scope comes from the session
 * (see middleware/auth.ts); a client that sends one is either confused or
 * probing, and either way the request should not proceed.
 */

import type { NextFunction, Request, RequestHandler, Response } from "express";
import { z, type ZodTypeAny } from "zod";

import { ForbiddenError } from "../errors/index.js";

type Schemas = {
  body?: ZodTypeAny;
  query?: ZodTypeAny;
  params?: ZodTypeAny;
};

/**
 * Keys a client must never supply. Tenant scope is derived server-side, and
 * accepting any of these would let a caller redirect a write into another
 * workspace or grant itself a role.
 */
const FORBIDDEN_KEYS = ["tenantId", "tenant_id", "staffId", "scopes", "role"] as const;

function assertNoForbiddenKeys(payload: unknown, source: string): void {
  if (!payload || typeof payload !== "object") return;

  for (const key of FORBIDDEN_KEYS) {
    if (Object.hasOwn(payload as Record<string, unknown>, key)) {
      throw new ForbiddenError("That request contained a field you cannot set.", {
        context: { rejectedKey: key, source },
      });
    }
  }
}

/**
 * Validate any of body/query/params against Zod schemas.
 *
 * ZodErrors propagate to the error middleware, which converts them into
 * field-keyed messages the frontend renders inline (see `ApiError.fields`).
 */
export function validate(schemas: Schemas): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    try {
      if (schemas.body) {
        assertNoForbiddenKeys(req.body, "body");
        req.body = schemas.body.parse(req.body);
      }
      if (schemas.query) {
        assertNoForbiddenKeys(req.query, "query");
        // Express 5 makes req.query a getter, so assign onto the existing object
        // rather than replacing it.
        const parsed = schemas.query.parse(req.query) as Record<string, unknown>;
        Object.defineProperty(req, "validatedQuery", { value: parsed, writable: false });
      }
      if (schemas.params) {
        req.params = schemas.params.parse(req.params) as typeof req.params;
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Result of `validate({ query })`. Typed at the call site via `queryOf`. */
      validatedQuery?: unknown;
    }
  }
}

/** Read the validated query with its inferred type. */
export function queryOf<T extends ZodTypeAny>(req: Request, _schema: T): z.infer<T> {
  return req.validatedQuery as z.infer<T>;
}

/* ---------- reusable schema fragments ---------- */

/** Standard list pagination. Page size is capped so a client cannot ask for everything. */
export const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const sortSchema = z.object({
  sortBy: z.string().min(1).max(40).optional(),
  sortDir: z.enum(["asc", "desc"]).default("desc"),
});

/** A Mongo ObjectId as a path param. */
export const objectIdSchema = z.string().regex(/^[0-9a-fA-F]{24}$/, "Not a valid id.");

/** Reporting date ranges, matching the client's `DateRange`. */
export const dateRangeSchema = z.enum(["24h", "7d", "30d", "90d", "12m"]);
