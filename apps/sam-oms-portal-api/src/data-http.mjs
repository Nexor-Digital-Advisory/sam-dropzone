// HTTP integration of the 27 DATA operations over an `oms.portal_i1_read` source.
//
// The dispatcher is deliberately additive: it mounts under `/v1/data/*` so the
// existing portal.v1 resources (`/v1/projects`, `/v1/tasks`) keep serving their
// current envelopes and the 137 portal-api tests stay green. The response body
// is the `portal-data.v1` envelope produced by `createI1ReadSource.read`, which
// is the same shape the published `portal.v1.1` contract transforms at publish
// time.
//
// The read source is injected by the caller (server.mjs / tests). When none is
// supplied, `createDataBridge()` builds one over the in-process synthetic
// transport so the vertical slice is executable in this environment; production
// binds a real PostgreSQL query callback instead.

import { createI1ReadSource } from "../../sam-portal-data/src/i1-reader.mjs";
import {
  ACTOR,
  WS,
  BINDING,
  readerTransport,
} from "../../sam-portal-data/src/synthetic-transport.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Build an I1 read source. `query` overrides the synthetic transport. */
export function createDataBridge({ query = null, session = null, authorizeSource = null, now = () => new Date() } = {}) {
  const transport = typeof query === "function" ? query : readerTransport();
  const principalId = session?.principalId ?? ACTOR;
  const workspaceId = session?.workspaceId ?? WS;
  const bindingId = session?.bindingId ?? BINDING;
  return createI1ReadSource({
    query: transport,
    session: { principalId, workspaceId, bindingId },
    authorizeSource: typeof authorizeSource === "function" ? authorizeSource : async () => true,
    now,
  });
}

/** Normalize a request path into a DATA operation wire id, or null. */
export function operationFromPath(segments) {
  // segments already excludes the leading '' and 'v1','data'
  if (!segments || segments.length === 0) return null;
  // Accept both /v1/data/projects.list and /v1/data/projects/list.
  const joined = segments.join(".").replace(/\.+/g, ".");
  if (joined.startsWith("data.")) return joined;
  return `data.${joined}`;
}

/** Parse query + path into the params object `read()` accepts. */
export function parseDataParams(url, segments) {
  const params = {};
  const limitRaw = url.searchParams.get("limit");
  if (limitRaw !== null) params.limit = Number(limitRaw);
  const cursor = url.searchParams.get("cursor");
  if (cursor !== null) params.cursor = cursor;
  for (const name of ["id", "code", "source", "resource"]) {
    const v = url.searchParams.get(name);
    if (v !== null) params[name] = v;
  }
  const projectId = url.searchParams.get("project_id") ?? url.searchParams.get("projectId");
  if (projectId !== null) params.project_id = projectId;
  const workItemId = url.searchParams.get("work_item_id");
  if (workItemId !== null) params.id = workItemId; // best-effort
  // Trailing UUID path segment becomes `id`.
  const last = segments[segments.length - 1];
  if (last && UUID.test(last) && params.id === undefined && params.code === undefined) {
    params.id = last;
  }
  return params;
}

/** Dispatch a single DATA operation and return the envelope (or throw). */
export async function dispatchData(dataSource, operation, params) {
  if (typeof dataSource?.read !== "function") throw new Error("no_data_source");
  if (!dataSource.supports(operation)) throw new Error("unknown_operation");
  return dataSource.read(operation, params);
}

export { ACTOR, WS, BINDING };
