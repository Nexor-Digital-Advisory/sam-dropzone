// HU-27-04 / DA-05: material traceability.
//
// Events are projected with attribution taken only from the recorded actor
// (oms.work_item_event.actor_id), never inferred from the work-item owner. Payloads
// are minimised: `event_data` is dropped when it carries credential material, and
// only the fields below are ever returned.

import { fail } from "./errors.mjs";
import * as info from "./informational.mjs";
import { containsSecretKey, isDateTime, isPlainObject, isUuid } from "./validate.mjs";

const EVENT_FIELDS = [
  "id", "work_item_id", "event_type", "previous_status", "new_status",
  "actor_id", "reason", "policy_ref", "evidence_ref", "event_data", "occurred_at",
];

function projectEvent(row, { principalsById, workItemsById }) {
  const actor = row.actor_id ? principalsById.get(row.actor_id) ?? null : null;
  const attribution = !row.actor_id
    ? info.absent("no_actor_recorded")
    : actor
      ? info.confirmed(Object.freeze({ principal_id: actor.id, display_name: actor.display_name ?? null, principal_type: actor.principal_type ?? null }))
      : info.unknown("actor_not_resolved");

  let data = info.absent("no_event_data");
  if (row.event_data !== undefined && row.event_data !== null) {
    data = containsSecretKey(row.event_data)
      ? info.withheld("payload_contains_secret_material")
      : info.confirmed(row.event_data);
  }

  const workItem = row.work_item_id ? workItemsById.get(row.work_item_id) ?? null : null;
  return Object.freeze({
    id: row.id,
    event_type: row.event_type,
    previous_status: row.previous_status ?? null,
    new_status: row.new_status ?? null,
    occurred_at: row.occurred_at,
    attribution,
    reason: row.reason ? info.confirmed(row.reason) : info.absent("no_reason"),
    policy_ref: row.policy_ref ? info.confirmed(row.policy_ref) : info.absent("no_policy"),
    evidence_ref: row.evidence_ref ? info.confirmed(row.evidence_ref) : info.absent("no_evidence"),
    payload: data,
    relation: workItem
      ? info.confirmed(Object.freeze({ work_item_id: row.work_item_id, project_id: workItem.project_id ?? null }), { basis: "oms.work_item" })
      : info.unknown("work_item_not_in_source"),
    minimised: true,
  });
}

export function createEventReader({ events = null, principals = [], workItems = [], workItemId = null } = {}) {
  if (!Array.isArray(principals) || !Array.isArray(workItems)) throw new TypeError("Invalid event source.");
  const principalsById = new Map(principals.filter(isPlainObject).map((row) => [row.id, row]));
  const workItemsById = new Map(workItems.filter(isPlainObject).map((row) => [row.id, row]));

  function forSubject(principal, subject) {
    if (principal?.status !== "confirmed") fail("identity_unverifiable", { reason: "not_confirmed" });
    if (events === null || events === undefined) {
      return Object.freeze({ state: info.STATE.UNAVAILABLE, reason: "event_source_not_supplied", items: Object.freeze([]), total: null });
    }
    if (!Array.isArray(events)) throw new TypeError("Invalid event source.");
    if (!isPlainObject(subject)) fail("invalid_query", { reason: "missing_subject" });
    const workItem = typeof subject.work_item_id === "string" ? subject.work_item_id : null;
    const project = typeof subject.project_id === "string" ? subject.project_id : null;
    if (!workItem && !project) fail("invalid_query", { reason: "missing_subject" });

    const matching = events.filter((row) => {
      if (!isPlainObject(row) || !isUuid(row.id)) return false;
      if (Object.keys(row).some((key) => !EVENT_FIELDS.includes(key))) return false;
      if (workItem && row.work_item_id !== workItem) return false;
      if (project) {
        const item = workItemsById.get(row.work_item_id);
        if (!item || item.project_id !== project) return false;
      }
      return true;
    }).slice().sort((a, b) => {
      if (a.occurred_at !== b.occurred_at) return a.occurred_at < b.occurred_at ? -1 : 1;
      return a.id < b.id ? -1 : 1;
    });

    return Object.freeze({
      state: info.STATE.CONFIRMED,
      items: Object.freeze(matching.map((row) => projectEvent(row, { principalsById, workItemsById }))),
      total: matching.length,
      // Attribution is recorded, never guessed from ownership.
      owner_used_as_actor: false,
    });
  }

  return Object.freeze({ forSubject });
}
