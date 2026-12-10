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
import { DataError } from "../../sam-portal-data/src/errors.mjs";
import { invalidRequest } from "./errors.mjs";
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
    authorizeSource: typeof authorizeSource === "function" ? authorizeSource : async () => false,
    now,
    synthetic: typeof query !== "function",
  });
}

/** Normalize a request path into a DATA operation wire id, or null. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function operationFromPath(segments) {
  // segments already excludes the leading '' and 'v1','data'
  if (!segments || segments.length === 0) return null;
  const s = segments;
  // Published portal.v1.1 paths (slash form).
  if (s.length === 1 && s[0] === 'principal') return 'data.identity.principal';
  if (s.length === 2 && s[0] === 'authorization' && s[1] === 'scope') return 'data.authorization.scope';
  if (s.length === 3 && s[0] === 'authorization' && s[1] === 'revocations' && s[2] === 'check') return 'data.authorization.revocation';
  if (s.length === 2 && s[0] === 'informational' && s[1] === 'states') return 'data.informational.states';
  if (s.length === 2 && s[0] === 'traceability' && s[1] === 'events') return 'data.traceability.events';
  if (s.length === 2 && s[0] === 'directory' && s[1] === 'actors') return 'data.directory.actors.list';
  if (s.length === 3 && s[0] === 'directory' && s[1] === 'actors' && UUID_RE.test(s[2])) return 'data.directory.actors.get';
  if (s.length === 4 && s[0] === 'directory' && s[1] === 'actors' && UUID_RE.test(s[2]) && s[3] === 'definition') return 'data.directory.definition.get';
  if (s.length === 4 && s[0] === 'directory' && s[1] === 'actors' && UUID_RE.test(s[2]) && s[3] === 'deployments') return 'data.directory.deployments.list';
  if (s.length === 4 && s[0] === 'directory' && s[1] === 'actors' && UUID_RE.test(s[2]) && s[3] === 'operations') return 'data.directory.operations.get';
  if (s.length === 2 && s[0] === 'directory' && s[1] === 'exceptions') return 'data.directory.exceptions.list';
  if (s.length === 1 && s[0] === 'projects') return 'data.projects.list';
  if (s.length === 2 && s[0] === 'projects' && s[1] === 'resolve') return 'data.projects.resolve';
  if (s.length === 2 && s[0] === 'projects' && UUID_RE.test(s[1])) return 'data.projects.detail';
  if (s.length === 1 && s[0] === 'work-items') return 'data.work-items.list';
  if (s.length === 2 && s[0] === 'work-items' && s[1] === 'resolve') return 'data.work-items.resolve';
  if (s.length === 2 && s[0] === 'work-items' && UUID_RE.test(s[1])) return 'data.work-items.detail';
  if (s.length === 1 && s[0] === 'blockers') return 'data.blockers.list';
  if (s.length === 2 && s[0] === 'blockers' && s[1] === 'resolve') return 'data.blockers.resolve';
  if (s.length === 2 && s[0] === 'blockers' && UUID_RE.test(s[1])) return 'data.blockers.detail';
  if (s.length === 3 && s[0] === 'blockers' && UUID_RE.test(s[1]) && s[2] === 'ownership') return 'data.blockers.ownership';
  if (s.length === 3 && s[0] === 'blockers' && UUID_RE.test(s[1]) && s[2] === 'resolution') return 'data.blockers.resolution';
  if (s.length === 1 && s[0] === 'references') return 'data.references.list';
  if (s.length === 2 && s[0] === 'references' && UUID_RE.test(s[1])) return 'data.references.detail';
  if (s.length === 3 && s[0] === 'references' && UUID_RE.test(s[1]) && s[2] === 'open') return 'data.references.open';
  if (s.length === 2 && s[0] === 'evidence' && UUID_RE.test(s[1])) return 'data.evidence.detail';
  if (s.length === 2 && s[0] === 'recovery' && s[1] === 'read') return 'data.recovery.read';
  // Dotted wire path compatibility (/v1/data/projects.list or /v1/data/projects/list).
  const joined = segments.join('.').replace(/\.+/g, '.');
  if (joined.startsWith('data.')) return joined;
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
  const idQuery = url.searchParams.get("id");
  const hasPathUuid = Array.isArray(segments) && segments.some((seg) => UUID.test(seg));
  if (workItemId !== null && (idQuery !== null || hasPathUuid)) {
    throw invalidRequest("work_item_id", "Conflicting identifiers.");
  }
  if (workItemId !== null) params.id = workItemId;
  // UUID path segment (trailing or intermediate) becomes `id`.
  if (params.id === undefined && params.code === undefined) {
    const uuidSeg = Array.isArray(segments) ? segments.find((seg) => UUID.test(seg)) : null;
    if (uuidSeg) params.id = uuidSeg;
  }
  // Published revocation parameters.
  for (const name of ["workspace_id", "resource_type", "resource_id"]) {
    const v = url.searchParams.get(name);
    if (v !== null) params[name] = v;
  }
  return params;
}

/** Dispatch a single DATA operation and return the envelope (or throw). */
export async function dispatchData(dataSource, operation, params) {
  if (typeof dataSource?.read !== "function") throw new Error("no_data_source");
  if (!dataSource.supports(operation)) throw new DataError("not_found", { reason: "unknown_operation" });
  return dataSource.read(operation, params);
}

export { ACTOR, WS, BINDING };
