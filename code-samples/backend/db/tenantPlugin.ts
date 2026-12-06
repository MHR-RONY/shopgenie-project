// Demonstrates: tenant isolation as a Mongoose plugin. Every query and aggregate must narrow to exactly one tenant, and $ne, multi-value $in or an unscoped $or branch is refused.
// A greppable opt-out exists for staff code that must span tenants.
// Copied from the production source. Added: this header. References to private project docs were reworded. Not runnable on its own.

// Enforces a project rule: a tenant-scoped read or write throws unless it filters to a single
// tenantId or opts out via `.setOptions({ allowCrossTenant: true })`, which keeps leaks greppable.

import type { Schema, Query, Aggregate } from "mongoose";

import { InternalError } from "../errors/index.js";

// Spread into the schema literal rather than added by the plugin, so InferSchemaType includes tenantId.
// `immutable` stops an update moving a document to another workspace, i.e. across a tenant boundary.
// Deliberately not `index: true`: the compound index below serves equality-on-tenantId from its prefix.
export const tenantIdField = {
  tenantId: { type: String, required: true, immutable: true },
} as const;

export type TenantQueryOptions = {
  // Only for staff/admin surfaces that deliberately span tenants, and only behind a staff scope check.
  allowCrossTenant?: boolean;
};

const GUARDED_OPS = [
  "count",
  "countDocuments",
  "deleteMany",
  "deleteOne",
  "distinct",
  "find",
  "findOne",
  "findOneAndDelete",
  "findOneAndReplace",
  "findOneAndUpdate",
  "replaceOne",
  "updateMany",
  "updateOne",
] as const;

// Mongoose's public Query type omits `op`, which exists at runtime and says whether a missing filter was a read or a delete.
type GuardedQuery = Query<unknown, unknown> & { op?: string };

// Presence of the key is not enough: { tenantId: { $ne: null } } matches every tenant while satisfying
// "the key is set". Only equality against one non-empty string narrows; spanning tenants needs allowCrossTenant.
function narrowsToOneTenant(value: unknown): boolean {
  // tenantIdField declares `type: String`, so a scoped id is always a string.
  if (typeof value === "string") return value.length > 0;

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const operators = value as Record<string, unknown>;
    const keys = Object.keys(operators);
    // A second operator could only widen the match, e.g. { $eq: x, $ne: null }.
    if (keys.length !== 1) return false;

    if (keys[0] === "$eq") {
      const eq = operators.$eq;
      return typeof eq === "string" && eq.length > 0;
    }

    // `$in` with one element is equality written differently, and narrows fine.
    if (keys[0] === "$in") {
      const list = operators.$in;
      if (!Array.isArray(list) || list.length !== 1) return false;
      const only = list[0];
      return typeof only === "string" && only.length > 0;
    }
  }

  return false;
}

function hasTenantFilter(filter: Record<string, unknown> | undefined): boolean {
  if (!filter) return false;
  if (narrowsToOneTenant(filter.tenantId)) return true;

  // A nested filter counts only if EVERY $or branch is scoped — one unscoped branch leaks.
  const and = filter.$and;
  if (
    Array.isArray(and) &&
    and.some((clause) => hasTenantFilter(clause as Record<string, unknown>))
  ) {
    return true;
  }
  const or = filter.$or;
  if (
    Array.isArray(or) &&
    or.length > 0 &&
    or.every((clause) => hasTenantFilter(clause as Record<string, unknown>))
  ) {
    return true;
  }
  return false;
}

// Do NOT apply to genuinely global collections (Plan catalog, staff users, platform settings).
export function tenantScoped(schema: Schema): void {
  // Backstop for a schema that forgot to declare tenantId, so the guard below can never enforce a
  // filter on a field that does not exist.
  if (!schema.path("tenantId")) {
    schema.add({ ...tenantIdField });
  }

  function guardQuery(this: GuardedQuery): void {
    const options = this.getOptions() as TenantQueryOptions;
    if (options.allowCrossTenant) return;

    if (!hasTenantFilter(this.getFilter() as Record<string, unknown>)) {
      throw new InternalError("Something went wrong on our end.", {
        context: {
          reason: "tenant_filter_missing",
          model: this.model.modelName,
          op: this.op,
        },
      });
    }
  }

  // Anchored: estimatedDocumentCount accepts no filter, so a loose ^count would make the collection uncountable.
  schema.pre(new RegExp(`^(${GUARDED_OPS.join("|")})$`), guardQuery);

  // Aggregations bypass query middleware, so they need their own guard on the first $match stage.
  schema.pre("aggregate", function (this: Aggregate<unknown>) {
    const options = this.options as TenantQueryOptions;
    if (options?.allowCrossTenant) return;

    const [first] = this.pipeline();
    const match = (first as { $match?: Record<string, unknown> } | undefined)?.$match;

    if (!match || !hasTenantFilter(match)) {
      throw new InternalError("Something went wrong on our end.", {
        context: { reason: "tenant_match_missing_or_late", model: this.model().modelName },
      });
    }
  });

  // Compound indexes in modules should lead with tenantId; this covers "list this tenant's newest rows".
  schema.index({ tenantId: 1, createdAt: -1 });
}
