# FB-BE-CAM01 · Phase 4 — I3 collaboration

**Status: executed; collaboration model 11/11 tests passing; product NOT RUN.**
Sources: DEC-08 v1.0 (recommendation, conditional), DEC-09 AC-02/AC-14 context,
EP-01 §2.8, F4.09, DEC-02 §4 (reported Controller primitives).
Artifacts: `model.mjs`, `verify-phase4.test.mjs`.

```
node --test docs/FB-BE-CAM01/phase-4/verify-phase4.test.mjs
```

## BE-P4-01 · what the sources actually establish

DEC-08 recommends Hermes as the first pilot **conditionally**; H-PILOT-00
(installation/channel discovery) is **NOT RUN**, and it explicitly states a
one-actor pilot does not satisfy AC-02 (2–3 real specialists). Codex/Claude
channels are *reported* by the Director, not verified from this session. The
Controller primitives (`controller_checkpoint`, `controller_lease`,
`controller_effect`) are reported by Codex with **semantics unverified**;
`sam-controller.service` was reported inactive. So the design below is a
candidate over an unverified substrate, not a description of a running system.

## BE-P4-02 · four principals that must stay distinct

| Principal | Identifies | May dispatch? | May approve? |
| --- | --- | --- | --- |
| Coordinator | orchestration role | yes | no (human authority) |
| Specialist | functional/technical actor | no (receives) | no |
| Actor (human) | Director/TPO | via coordinator | **yes** |
| Deployment | a running instance on a host | no | no |

A specialist is not its deployment: results are attributed to
`(specialistId, deployment)`, and a result from another deployment is rejected
(`wrong_deployment`). Hermes gains no SAM authority by being the pilot.

## BE-P4-03 · lease, fence and handoff reuse

Documented-but-unverified reuse candidate: `controller_lease` for the lease,
`controller_checkpoint` for the durable step, `controller_effect` for I4 effects.
The model fixes the semantics a future adapter must provide:

- a lease has `holderId`, monotonic `fence`, `expiresAt`;
- any write with `fence < current` fails (`stale_fence`);
- expiry fails closed (`lease_expired`), never "assume success";
- a newer lease invalidates older holders without a handoff message race.

## BE-P4-04 · correlation and acknowledgment lifecycle

```
PROPOSED -> DISPATCHED -> ACKED -> IN_PROGRESS -> RESULT_REPORTED -> CONFIRMED
                 |           |          |  \-> WAITING (expected event + deadline)
                 |           |          \-> BLOCKED (attested blocker + impact)
                 |           \-> FAILED
                 \-> UNKNOWN (no outcome observed)
```

- one `correlationId` = one commitment; re-proposing returns the same dispatch;
- acknowledgment is idempotent per actor (`alreadyAcked`), never double-advances;
- `RESULT_REPORTED` is not acceptance; only the coordinator may `CONFIRM`;
- `UNKNOWN` is terminal for automation: it permits reconciliation, not retry.

## BE-P4-05 · context transfer and attribution

A dispatch carries `scopeRefs` only (project/task references), not a transcript.
The model stores exactly the declared refs; a future adapter must resolve them
through the same `ScopePort` used by I2. Attribution is a triple
`(correlationId, specialistId, deployment)`; each mismatch has its own error.

## BE-P4-06 · waiting vs blocked vs error

| Signal | Meaning | Requires | Cannot become |
| --- | --- | --- | --- |
| WAITING | expected event, deadline known | `expectedEvent`, `until` | BLOCKED by silence |
| BLOCKED | attested impediment | `blockerRef`, `impact` | closed by elapsed time |
| FAILED | terminal failure | reason | retried silently |
| UNKNOWN | outcome not observed | reason | success |

## BE-P4-07 · 2–3 specialist sequence (candidate)

```
Director -> Coordinator: "avance de SAM v0.2"
Coordinator -> Specialist A (Hermes): consultar tareas        corr-a, fence 1
Coordinator -> Specialist B (Claude): revisar evidencias      corr-b, fence 1
A --ack--> IN_PROGRESS --result--> RESULT_REPORTED(corr-a)
B --wait(approval.decided)--> WAITING --> IN_PROGRESS --> RESULT_REPORTED(corr-b)
Coordinator: confirm(corr-a); corr-b stays reported until accepted
```

Tested: confirming one commitment never confirms the other.

## BE-P4-08 · interruption, retry, unknown outcome

On timeout or lost acknowledgment the coordinator calls `markUnknown`; the
dispatch cannot be acknowledged or retried afterwards. `sweepOverdue` is the
safety net that prevents a silent lost commitment: every non-terminal dispatch
past its deadline is surfaced as `UNKNOWN` with a reason. Reconciliation is a
human/authorized step, not an automatic re-dispatch.

## BE-P4-09 · native ingress and authority dependencies (for TEL)

- Transport: **not selected**. Order from DEC-08: verified existing channel →
  official programmatic interface → minimal ACT-001 adapter → browser/computer
  use only with authorization.
- Identity of each specialist/deployment: H-PILOT-00 NOT RUN.
- Authority: human approval remains with Director/TPO; no agent proxy.
- No public ports, no global tool enablement, no direct PostgreSQL access.

## BE-P4-10 · verdict

11/11 model tests pass. Open: transport, real actor identity, lease semantics
verification, ACT-001 mapping, cost/policy. Gaps G-42 (no verified channel),
G-43 (unverified lease/checkpoint semantics), G-44 (no correlation store).
