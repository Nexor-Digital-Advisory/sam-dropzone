# FB-BE-CAM01 · Phase 3 — I2 conversational workspace

**Status: executed; design model 10/10 tests passing; product NOT RUN.**
Sources: DEC-09 v1.0 §7 (AC-01/06/12/13), DEC-02 v1.0 §5 (PER-01/02/04/08/15),
EP-01 refinement v1.0, F4.09 technical plan, and the two code lineages below.
No AC is approved or claimed PASS.

Artifacts: `model.mjs` (candidate, pure in-process), `verify-phase3.test.mjs`
(10 tests), this packet.

```
node --test docs/FB-BE-CAM01/phase-3/verify-phase3.test.mjs
```

## 0. Code lineage — a real blocker, stated once

The reference SHA `df4db08…` contains **only three API files**: `session.mjs`
(7,088 B, opaque in-memory session manager with `__Host-sam_session`, TTL
900 000 ms, `maxSessions` 8), `oms-read-source.mjs`, `http-read-client.mjs`.
`http.mjs`, `store.mjs`, `contract.mjs` and `doubles.mjs` **do not exist at that
SHA**; they exist only in the local review-pending baseline under `SAM/`.

Consequence: there is no authorized execution pin. All runtime claims in this
campaign are about the **local baseline**, not about the reference SHA. This
does not block design work, but it blocks any claim of "verified at rev X".

## 1. BE-P3-01 · the nine criteria (verbatim, with source)

| ID | Criterion (source text) | Source |
| --- | --- | --- |
| AC-01 | Abrir sesión privada, preguntar y recuperar conversación tras nueva sesión/reinicio; otro scope no accede | DEC-09 §7 |
| AC-06 | WF-002 responde usando proyecto real SAM v0.2, tareas y bloqueos; ambigüedad y datos indisponibles se explicitan | DEC-09 §7 |
| AC-12 | Abrir referencias Notion autorizadas desde elementos relevantes, sin duplicar documentos ni exponer secretos | DEC-09 §7 |
| AC-13 | Interrumpir un flujo controlado durante espera de aprobación; recuperar estado y no repetir mutación; efecto desconocido bloquea reintentos | DEC-09 §7 |
| PER-01 | Recuperar historial autorizado tras recarga, nueva sesión autenticada y reinicio; cierre lógico sin eliminar historial | DEC-02 §5 |
| PER-02 | Asociar conversación con workspace, proyecto y elementos operacionales cuando corresponda; permitir conversación sin proyecto | DEC-02 §5 |
| PER-04 | Guardar estado mínimo durable antes de espera/aprobación/dispatch; recuperar siguiente paso sin repetir trabajo confirmado | DEC-02 §5 |
| PER-08 | Identidad, scope por workspace/proyecto, mínimo privilegio y prueba negativa cross-scope; revocar acceso efectivo al recuperar | DEC-02 §5 |
| PER-15 | Contexto de agente limitado a objetivo, scope y referencias necesarias, no historial completo indiscriminado | DEC-02 §5 |

Trace given by DEC-02: PER-01/02/15 → AC-01; PER-04 → AC-13; PER-08
transversal. 9 criteria, 4 AC, 5 PER. No new AC.

## 2. BE-P3-02 · documented primitives

| Primitive | Documented where | State | Reuse for I2 |
| --- | --- | --- | --- |
| `chat_session` / `chat_message` / `chat_event` | REQ-008 (reported absent from schema) | **absent** | would be the natural home; not authorized |
| `controller_checkpoint` | DEC-02 §4 (reported by Codex), F4.09 | present per report, **semantics unverified** | durable step state for PER-04 |
| `controller_lease` / `controller_effect` | DEC-02 §4 | present per report, unverified | I3/I4 concerns, not I2 |
| `communication_item.body_summary` | DEC-02/EP-01 | present | **not** a transcript (PER-01 not satisfied) |
| Signed read session (local baseline) | code | runnable | authentication only; no chat state |
| Opaque session manager (pin) | code | documentary | reference for cookie/rotation semantics |
| `/v1/projects` + `/v1/tasks` | local baseline | runnable | WF-002 read source candidate |

EP-01 states the plan's chat baseline (room, events, API, SSE, 32 KiB) is *in
reconciliation*, so no transport is selected here. The 32 KiB limit is used in
the model as a declared candidate, not as an approved contract.

## 3. BE-P3-03 · three lifecycles that must not be conflated

| Property | Authenticated session | Room | Workflow/run |
| --- | --- | --- | --- |
| Identifies | a human principal + workspace + roles | a private conversation | one execution of a flow |
| Created by | identity provider / issuer | an authenticated principal | coordinator after request |
| Expires | TTL / revocation | logical close (history kept) | terminal state or checkpoint |
| Grants data access | yes, bounded by scope | **no** | **no** |
| Survives | until expiry | restart (persisted history) | interruption (checkpoint) |
| Ends effects | no | **no** (close ≠ cancel) | yes at terminal state |

Rules encoded: closing a room does not cancel work or revoke permissions
(EP-01 RN-01-04); an expired session prevents recovery until re-auth
(`reauth_required`); a room is not a permission grant.

## 4. BE-P3-04 · private chat sequence (candidate)

```
1  principal --open--> [auth: session valid] --> room{workspaceId, ownerHumanId}
2  principal --message--> [size<=32KiB, refs in workspace] --> event(seq, author, at)
3  SAM --respond--> event(kind=sam, refs=[authorized resources])
4  principal --close--> room.closedAt (history retained)
5  principal --return--> [session revalidated] --> recover(room)
6  recover --> filter refs by current authorization --> dropped count + effects=0
```

Scope boundary: the room is private to (workspace, human); another human in the
same workspace and any other workspace both receive `not_found`, so existence
is not leaked. No global room listing. No project required (PER-02).

## 5. BE-P3-05 · context minimization

`buildContext(room, authorizedRefs, maxChars)` includes only messages whose
every ref is currently authorized, skips `system` messages, and stops at a
character budget with `truncated: true`. Session tokens are never stored in a
message (EP-01 RN-01-04). Test `PER-15` proves an unrelated task message and a
system message do not enter the context.

## 6. BE-P3-06 · WF-002 orchestration

```
query --> resolveProject(query, scopedProjects)
        RESOLVED  -> read tasks/blockers/decisions/evidence (read-only)
        AMBIGUOUS -> ask; never pick by similarity
        NOT_FOUND -> absence in scope; never create
        INVALID   -> reject
     -> projectStatus(): denominator {basis:'scoped_tasks', total, counted}
                          counts {completed,pending,blocked,unknown}
                          progress: null (no agreed weighting)
     -> UNAVAILABLE if the source does not answer; UNKNOWN for an unmapped state
```

No writer exists on this path. `resolveProject` is exact on id and code; a
case-only match returns `AMBIGUOUS` with `hint:'case_difference'` rather than
resolving silently. Test `AC-06` asserts the resolver never adds a project.

## 7. BE-P3-07 · partial failure, UNKNOWN and UNAVAILABLE

| Situation | Answer | Never |
| --- | --- | --- |
| Source down, no usable dated last-confirmed | `UNAVAILABLE`, counts `null` | zero, 0 %, empty success |
| Source down, authorized dated last-confirmed | historical + date, marked not current | presented as current |
| Task state not in the contract vocabulary | counted in `unknown` | silently mapped to pending |
| Project not resolvable | `UNKNOWN` + reason | fabricated project |
| Some tasks readable, some not | `PARTIAL` + explicit `counted/total` | a single global percentage |

## 8. BE-P3-08 · history recovery alternatives

| Option | Shape | Strength | Cost / risk |
| --- | --- | --- | --- |
| A. Snapshot per room | periodic room JSON | simple, fast recovery | loses inter-snapshot events; write amplification |
| B. Append-only events | event log + replay | exact order, auditable | replay cost; needs compaction; risk of replaying side effects if handlers are not pure |
| C. Hybrid (recommended candidate) | event log for visible events + checkpoint for pending step | exact visible history + resumable step | two stores; must prove checkpoint never substitutes history |

Recommendation is a **candidate**, not an ADR: C, with the rule that a
checkpoint may resume a step but may never be served as the transcript
(EP-01 §2.2). Restart invariants:

- I-P3-01 recovery returns the same visible order (seq monotonic).
- I-P3-02 recovery never increments effect dispatches (tested).
- I-P3-03 a pending step is returned with its correlation id (tested).
- I-P3-04 unauthorized refs are removed and counted (tested).
- I-P3-05 an expired session yields re-auth, not cached content (tested).

## 9. BE-P3-09 · adapter interfaces and test seams (no new endpoints)

```js
// candidate ports — no transport, no listener, no database
SessionPort.authenticate(authorizationHeader) -> {principal_id, workspace_id, role}
HistoryPort.append(roomId, event) / read(roomId, {afterSeq})
CheckpointPort.put(roomId, {kind, step, correlationId}) / get(roomId)
ScopePort.isAuthorized(principal, {resource, id}) -> boolean
ReadPort.listTasks({workspaceId, projectId}) -> {rows} | {unavailable:true}
Clock.now() -> epoch ms            IdPort.new(prefix) -> opaque id
```

Every port is injected; the model uses in-memory doubles. Test seams: clock,
id generator, scope set, availability flag — all deterministic, no network.

## 10. BE-P3-10 · packet verdict

- 9/9 criteria mapped; 10/10 model tests pass; 0 product tests, 0 runtime claims.
- Reuse: session verification, workspace-derived scope, read envelope.
- Gaps: no chat persistence (G-39), no checkpoint semantics verified (G-40),
  no scope-filtered history store (G-41).
- Open decisions: transport (none selected), history option (C candidate),
  retention policy, close-vs-in-flight rule (Q-01-01), SSE (not chosen).
- Authority: proposal only; EP-01 remains REFINING, F4.02 BLOCKED.

## Limitations

The model proves invariants, not implementation: it has no concurrency, no
durability, no network, no authorization service, and no I/O failure injection
beyond a boolean. It cannot certify AC-01/06/12/13.
