// Measurement, not a performance certificate.
// The stories publish no ratified latency threshold, so this script records the cost
// of the authorized pipeline over a 20,000-row synthetic envelope and asserts nothing.
// Run: node scripts/bench-readers.mjs

import { performance } from "node:perf_hooks";
import { createAccessControl } from "../src/scope.mjs";
import { createProjectReader } from "../src/projects.mjs";
import { resolvePrincipal } from "../src/principal.mjs";

const ROWS = 20_000;
const WORKSPACE = "90000000-0000-4000-8000-000000000010";
const PRINCIPAL = "90000000-0000-4000-8000-000000000501";
const ROLE = "90000000-0000-4000-8000-000000000801";
const STATUS = ["active", "blocked", "proposed", "on_hold"];
const PRIORITY = ["critical", "high", "normal", "low"];

function uuid(index) {
  return `90000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

const items = Array.from({ length: ROWS }, (_, index) => ({
  id: uuid(index + 1000),
  workspace_id: WORKSPACE,
  portfolio_id: null,
  code: `PRJ-${index}`,
  name: `Synthetic project ${index}`,
  objective: index % 3 === 0 ? "Synthetic objective text" : "",
  status: STATUS[index % STATUS.length],
  priority: PRIORITY[index % PRIORITY.length],
  owner_principal_id: null,
  owner_label: index % 5 === 0 ? "Synthetic owner" : null,
  target_date: null,
  updated_at: new Date(Date.UTC(2026, 0, 1, 0, 0, (ROWS - index) % 60)).toISOString(),
}));

const envelope = {
  contract_version: "portal.v1",
  resource: "projects",
  generated_at: "2026-12-08T00:00:00Z",
  provenance: {
    source: "synthetic:fixture",
    contract_version: "portal.v1",
    mode: "synthetic",
    authorization: "none",
    scope: { label: "Benchmark scope", workspace_id: WORKSPACE },
    observed_at: null,
    read_only: true,
  },
  pagination: { limit: 50, returned: items.length, has_more: false, next_cursor: null, order: "updated_at_desc_id_asc" },
  counts: { total: items.length, basis: "scoped_rows" },
  truncated: false,
  items,
};

const principal = resolvePrincipal(
  { principal_id: PRINCIPAL, actor_kind: "human", credential_ref: "bench", expires_at: "2099-01-01T00:00:00Z" },
  { verify: (claim) => ({ verified: true, principal_id: claim.principal_id, actor_kind: claim.actor_kind }) },
);
const access = createAccessControl({
  memberships: [{ id: ROLE, workspace_id: WORKSPACE, principal_id: PRINCIPAL, role_id: ROLE, valid_from: "2026-01-01T00:00:00Z", valid_until: null }],
  revocations: [],
});

const construction = performance.now();
const reader = createProjectReader({ envelope, access });
const constructed = performance.now() - construction;

function measure(runs, fn) {
  const samples = [];
  let last;
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    last = fn();
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return {
    runs,
    p50_ms: Number(samples[Math.floor(runs / 2)].toFixed(3)),
    p95_ms: Number(samples[Math.floor(runs * 0.95)].toFixed(3)),
    max_ms: Number(samples[runs - 1].toFixed(3)),
    last,
  };
}

const unfiltered = measure(20, () => reader.list(principal, { limit: 50 }));
const filtered = measure(20, () => reader.list(principal, { status: "active", priority: "high", q: "synthetic 1", limit: 25 }));
const deepPage = measure(20, () => reader.list(principal, { limit: 50, cursor: unfiltered.last.pagination.next_cursor }));

const report = {
  kind: "data_layer_reader_benchmark",
  rows: ROWS,
  node: process.version,
  construction_ms: Number(constructed.toFixed(3)),
  unfiltered: { p50_ms: unfiltered.p50_ms, p95_ms: unfiltered.p95_ms, max_ms: unfiltered.max_ms, returned: unfiltered.last.pagination.returned, total: unfiltered.last.counts.total },
  filtered: { p50_ms: filtered.p50_ms, p95_ms: filtered.p95_ms, max_ms: filtered.max_ms, returned: filtered.last.pagination.returned, total: filtered.last.counts.total },
  deep_page: { p50_ms: deepPage.p50_ms, p95_ms: deepPage.p95_ms, max_ms: deepPage.max_ms, returned: deepPage.last.pagination.returned, total: deepPage.last.counts.total },
  threshold: null,
  note: "Measurement only. No NFR latency threshold is ratified for I1; this report makes no PASS claim.",
};

console.log(JSON.stringify(report, null, 2));
