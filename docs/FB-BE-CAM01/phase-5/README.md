# FB-BE-CAM01 · Phase 5 — I4/I5 governed operations and acceptance

**Status: executed; governed-effect model 11/11 tests passing; product NOT RUN.**
Sources: DEC-09 AC-05/09/13/14 + WF-001, DEC-02 PER-04/05/06/07/09, F4.09,
DEC-02 §4 (reported Controller primitives).
Artifacts: `model.mjs`, `verify-phase5.test.mjs`.

```
node --test docs/FB-BE-CAM01/phase-5/verify-phase5.test.mjs
```

## BE-P5-01 · the constraints

| ID | Constraint |
| --- | --- |
| AC-05 | WF-001 creates exactly one project after approval, with a real ID readable in the portal; rejection or unauthorized user creates none |
| AC-09 | pending / approved / rejected are distinguished; the model never supplants human authority |
| AC-13 | interrupt during approval wait; recover state, do not repeat the mutation; unknown effect blocks retries |
| AC-14 | manage the real SAM v0.2 project end-to-end and let the Director consult progress |
| WF-001 | clarify → structured proposal → Director approves/rejects → authorized controller validates scope + idempotency → real ID + post-effect readback; timeout = unknown, stop and reconcile |

## BE-P5-02 · four boundaries

| Boundary | Owner | Artifact | May produce an effect? |
| --- | --- | --- | --- |
| Proposal | requester + functional specialist | revisable draft | no |
| Approval | Director (human authority) | approval record + authority ref | no |
| Authorized effect | controller/writer | exactly one effect per key | yes |
| Confirmation | readback against authoritative source | real ID + read timestamp | no (read only) |

The model refuses `self_approval`, approval without `authorityRef`, an effect
without approval, and an effect whose `authorize()` returns false.

## BE-P5-03 · exactly-once and duplicates

An effect requires `idempotencyKey` + payload. Outcomes:

- same key, same payload → previous result, `replayed: true`, **no new effect**;
- same key, different payload → `idempotency_conflict`, no effect;
- same approval, new key → allowed only from `APPROVED`; after confirmation the
  state machine rejects it, so a duplicate request cannot create a second project.

Test `AC-05` asserts one effect for repeated calls; the crash-recovery test
restores a snapshot and replays the same key without a second effect.

## BE-P5-04 · unknown effect, no blind retries

```
APPROVED --effect(timeout)--> EFFECT_UNKNOWN
EFFECT_UNKNOWN --effect--> reject (reconcile_before_retry)
EFFECT_UNKNOWN --reconcile(CONFIRMED)--> EFFECT_CONFIRMED   (needs real ID)
EFFECT_UNKNOWN --reconcile(ABSENT)--> APPROVED (explicit retry allowed)
```

Reconciliation never dispatches an effect (`effectCount()` stays 0 in the test).
This is the AC-13 invariant expressed at the operation level.

## BE-P5-05 · post-effect readback and real ID

`readback` requires state `EFFECT_CONFIRMED` and a reader that returns the real
id; a missing read is `readback_missing`. The effect's `realId` is a payload
claim, so confirmation is only `{confirmed:true, realId}` when the read agrees.
The model never treats the write response as confirmation.

## BE-P5-06 · negative paths

| Path | Result |
| --- | --- |
| Rejection | terminal; no effect; cannot be approved later |
| Revocation before effect | `REVOKED`; effect refused |
| Revocation after confirmation | refused (`already_effected`) |
| Double approval | second call idempotent, no second authorization |
| Unauthorized effect | `not_authorized`, no effect |
| Unknown effect | retries blocked until reconciliation |

## BE-P5-07 · durable recovery

Candidate primitives (reported, semantics unverified): `controller_checkpoint`
for the step, `controller_effect` for the effect ledger, `controller_lease` for
single-writer. The model's `snapshot/restore` demonstrates the required
property: recovery resumes at the confirmed step and the idempotency ledger
survives, so no re-effect. Mapping to real tables remains blocked (B-P5-01).

## BE-P5-08 · dogfooding mapping

| AC-14 element | Existing S1–S4 reference | Available today? |
| --- | --- | --- |
| real project SAM v0.2 | OMS project (reported, not reconciled) | no verified canonical id |
| tasks / owners | `portal.v1` tasks (list only) | read-only candidate |
| decisions / approvals | EP-07 (no reader in repo) | no |
| blockers | EP-08 (no resource) | no |
| evidence | EP-09 (no reader) | no |
| Director consult | WF-002 read | design only |

## BE-P5-09 · release integration and rollback candidates

```
Portal (read)  ──> ReadPort ──> OMS read source (candidate)
Chat (I2)      ──> HistoryPort + CheckpointPort
Collab (I3)    ──> DispatchPort (lease/fence) ──> specialist channel (unverified)
Writer (I4)    ──> ApprovalPort + EffectPort ──> OMS writer (unauthorized)
Evidence (I5)  ──> ReferencePort / SourceOpenPort (no engine)
```

Rollback candidates (design-level, not executed): disable the writer feature
flag and keep reads; invalidate leases by fence bump; keep the effect ledger
and reconcile rather than delete; never roll back by deleting audit/evidence.
No migration, deployment or rollback is authorized here.

## BE-P5-10 · verdict and handoff

- 11/11 model tests pass; 0 product tests; no runtime, no OMS write, no deploy.
- Exactly-once is demonstrated **in the model**; it depends on a real durable
  effect ledger and an authoritative readback that do not exist yet.
- Blockers: B-P5-01 no writer contract/ACL; B-P5-02 no verified
  controller_effect semantics; B-P5-03 no canonical SAM v0.2 OMS project id;
  B-P5-04 no approval/readback reader.
- Handoff to TEL: contract for writer + effect ledger, idempotency key
  propagation, reconciliation authority, and acceptance evidence fields.
