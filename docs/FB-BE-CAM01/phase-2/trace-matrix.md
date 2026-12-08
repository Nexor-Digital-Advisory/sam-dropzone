# FB-BE-CAM01 · Phase 2 — I1 remaining 19 HU / 224 AC backend trace

Generated from Notion (notion-fetch, 2026-12-06) and the reference SHE
`df4db08271f578d85249596048a9454e80de1ce9` inspection copy. Proposed AC only: nothing here is
approved, ratified, or executed.

- Total: **224 AC / 19 HU**
- Epics: EP-03=65, EP-04=13, EP-05=26, EP-08=61, EP-09=47, EP-10=12
- Testability: DIRECT=0, CONDITIONAL=27, BLOCKED=197
- Classes: AUTHZ=30, COVERAGE=4, EMPTY_CONFIRMED=5, HISTORICAL=18, POSITIVE=88, PROVENANCE=22, READ_ONLY=12, RELATION=16, UNAVAILABLE=13, UNKNOWN=16

## Unit ownership

- **BE-P2-01**: HU-03-01, HU-03-06
- **BE-P2-02**: HU-03-02
- **BE-P2-03**: HU-03-03
- **BE-P2-04**: HU-03-04
- **BE-P2-05**: HU-03-05
- **BE-P2-06**: HU-04-03, HU-05-02, HU-05-03
- **BE-P2-07**: HU-08-01, HU-08-02, HU-08-03, HU-08-04, HU-08-05
- **BE-P2-08**: HU-09-01, HU-09-02, HU-09-03, HU-09-04
- **BE-P2-09**: HU-10-01

## Surfaces

### HU-03-01 — agent-directory

- Module at SHA: `http.mjs + store.mjs (envelope/scope only)`
- Reuse: portal.v1 read envelope, session-derived workspace filter, cursor order
- Gap: G-20 no authorized catalog source or catalog reader; no principal/subagent/skill/rule type projection
- Dependency: S05 (HU-27-01/02/03), HU-10-02; Q-03-01/05/07
- Owner: TEL (contract) + DATA (source)
- Testability: **BLOCKED**

### HU-03-02 — identity-profile

- Module at SHA: `none`
- Reuse: session principal projection only (humanId/workspaceId/roleCodes)
- Gap: G-21 no profile projection, no matrix hierarchy, no capability/skill association reader
- Dependency: HU-03-01; S05; REQ-010 skill relations incomplete
- Owner: TEL + DATA
- Testability: **BLOCKED**

### HU-03-03 — definition-state

- Module at SHA: `none`
- Reuse: none — no rubric, no validator, no state enum in portal.v1
- Gap: G-22 definition rubric and validating authority unratified (P02/Q-03-02); no DEFINED/PARTIALLY_DEFINED/UNDEFINED source
- Dependency: HU-03-02; P02; S05
- Owner: TPO/Director (policy) + TEL
- Testability: **BLOCKED**

### HU-03-04 — deployment

- Module at SHA: `none`
- Reuse: none — portal.v1 has no deployment resource
- Gap: G-23 no deployment/installation reader, no DEPLOYED/RETIRED evidence or platform association
- Dependency: HU-03-01; S05; Q-03-03
- Owner: TEL + DATA
- Testability: **BLOCKED**

### HU-03-05 — operation-state

- Module at SHA: `none`
- Reuse: none — freshness fields exist only as generated_at/observed_at in list envelopes
- Gap: G-24 no telemetry source, no multidimensional state model, no freshness bound (G-05/G-06)
- Dependency: HU-03-04; S05; SEC review
- Owner: TEL + SEC
- Testability: **BLOCKED**

### HU-03-06 — catalog-exceptions

- Module at SHA: `none`
- Reuse: none — no exception/history resource
- Gap: G-25 no exception, duplicate, merge or historical-identity reader; no reconciliation writer (and none authorized)
- Dependency: HU-03-01/02; S05
- Owner: TEL + DATA
- Testability: **BLOCKED**

### HU-04-03 — project-detail

- Module at SHA: `store.mjs + contract.mjs (list only)`
- Reuse: project fields id/code/name/objective/status/priority/owner_principal_id/owner_label/target_date already exist in $defs.project and synthetic doubles
- Gap: G-26 no per-item route: http.mjs accepts only /v1/{projects,tasks} collections, so detail/owner/uncertainty cannot be addressed
- Dependency: HU-04-01/02 (approved), HU-05-01; S05
- Owner: TEL
- Testability: **CONDITIONAL**

### HU-05-02 — commitment-identity

- Module at SHA: `none (tasks id is not an OMS commitment resolver)`
- Reuse: task ids and project_id are the only identifiers projected
- Gap: G-27 no resolver for document-vs-work-item, attempts, project link confirmation or ambiguity handling
- Dependency: HU-05-01, HU-04-02; S05
- Owner: TEL + DATA
- Testability: **BLOCKED**

### HU-05-03 — commitment-detail

- Module at SHA: `store.mjs (list only)`
- Reuse: task fields id/code/title/status/priority/work_type/owner/target_at exist in $defs.task
- Gap: G-28 no per-commitment route, no attempts/acceptance projection, no COMPLETED≠acceptance separation
- Dependency: HU-05-02; EP-05/EP-07 acceptance; S05
- Owner: TEL + TPO
- Testability: **CONDITIONAL**

### HU-08-01 — blocker-list

- Module at SHA: `none`
- Reuse: portal.v1 collection envelope and cursor (shape only)
- Gap: G-29 no blocker/impediment resource, no impact attestation, no coverage semantics
- Dependency: S05; DEC-09 AC-10; Q-08
- Owner: TEL + DATA
- Testability: **BLOCKED**

### HU-08-02 — blocker-identity

- Module at SHA: `none`
- Reuse: none
- Gap: G-30 no blocker identity/resolver; recurrence and duplicate semantics undefined
- Dependency: HU-08-01; S05
- Owner: TEL + DATA
- Testability: **BLOCKED**

### HU-08-03 — blocker-context

- Module at SHA: `none`
- Reuse: none
- Gap: G-31 no cause/symptom/impact/affected-work model, no unknown-cause representation
- Dependency: HU-08-02; EP-05; S05
- Owner: TEL
- Testability: **BLOCKED**

### HU-08-04 — blocker-owner-next

- Module at SHA: `none`
- Reuse: none
- Gap: G-32 no Blocker Owner role separation, no proposed/authorized/executed action lifecycle
- Dependency: HU-08-03; S05
- Owner: TEL + TPO
- Testability: **BLOCKED**

### HU-08-05 — blocker-resolution

- Module at SHA: `none`
- Reuse: none
- Gap: G-33 no confirmed-resolution/status source; silence/autoreport/time cannot be distinguished from closure
- Dependency: HU-08-04; EP-05; S05
- Owner: TEL + QA
- Testability: **BLOCKED**

### HU-09-01 — reference-list

- Module at SHA: `none`
- Reuse: portal.v1 collection envelope (shape only)
- Gap: G-34 no reference/evidence_ref reader, no document-vs-operational identity split
- Dependency: S04; S05; Q-09-01
- Owner: TEL + DATA
- Testability: **BLOCKED**

### HU-09-02 — reference-metadata

- Module at SHA: `none`
- Reuse: none
- Gap: G-35 no provenance/version/vigency metadata; Notion page version and GitHub SHA have no reader
- Dependency: HU-09-01; S04; Q-09-02
- Owner: TEL
- Testability: **BLOCKED**

### HU-09-03 — evidence-value

- Module at SHA: `none`
- Reuse: none
- Gap: G-36 no verified/expert-accepted separation, no hash-or-limitation rule; REQ-011 evidence_ref is metadata only
- Dependency: HU-09-02; EP-05/EP-07; S05
- Owner: TEL + QA
- Testability: **BLOCKED**

### HU-09-04 — source-open

- Module at SHA: `none`
- Reuse: none — no original-source opener exists; L2/L3 have no engine
- Gap: G-37 no authorized-source open path; reference metadata does not grant content permission
- Dependency: HU-09-01/02; HU-27-01/02/03; S04
- Owner: TEL + SEC
- Testability: **BLOCKED**

### HU-10-01 — query-recovery

- Module at SHA: `session.mjs (cookie TTL only)`
- Reuse: session verification and workspace derivation; no query state is stored anywhere
- Gap: G-38 no recoverable query state, no per-resource selective revocation proof (G-02/G-04), no continuity store
- Dependency: HU-27-01/02/03 + HU-10-02 approved; S05; DEC-02
- Owner: TEL + SEC
- Testability: **BLOCKED**

## Trace matrix

| # | AC | Unit | Surface | Class | Module at SHA | Gap | Testability |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | AC-HU03-01-01 | BE-P2-01 | agent-directory | PROVENANCE | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 02 | AC-HU03-01-02 | BE-P2-01 | agent-directory | POSITIVE | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 03 | AC-HU03-01-03 | BE-P2-01 | agent-directory | POSITIVE | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 04 | AC-HU03-01-04 | BE-P2-01 | agent-directory | READ_ONLY | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 05 | AC-HU03-01-05 | BE-P2-01 | agent-directory | POSITIVE | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 06 | AC-HU03-01-06 | BE-P2-01 | agent-directory | COVERAGE | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 07 | AC-HU03-01-07 | BE-P2-01 | agent-directory | EMPTY_CONFIRMED | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 08 | AC-HU03-01-08 | BE-P2-01 | agent-directory | UNAVAILABLE | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 09 | AC-HU03-01-09 | BE-P2-01 | agent-directory | HISTORICAL | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 10 | AC-HU03-01-10 | BE-P2-01 | agent-directory | AUTHZ | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 11 | AC-HU03-01-11 | BE-P2-01 | agent-directory | READ_ONLY | http.mjs + store.mjs (envelope/scope only) | G-20 | BLOCKED |
| 01 | AC-HU03-02-01 | BE-P2-02 | identity-profile | POSITIVE | none | G-21 | BLOCKED |
| 02 | AC-HU03-02-02 | BE-P2-02 | identity-profile | POSITIVE | none | G-21 | BLOCKED |
| 03 | AC-HU03-02-03 | BE-P2-02 | identity-profile | RELATION | none | G-21 | BLOCKED |
| 04 | AC-HU03-02-04 | BE-P2-02 | identity-profile | POSITIVE | none | G-21 | BLOCKED |
| 05 | AC-HU03-02-05 | BE-P2-02 | identity-profile | AUTHZ | none | G-21 | BLOCKED |
| 06 | AC-HU03-02-06 | BE-P2-02 | identity-profile | RELATION | none | G-21 | BLOCKED |
| 07 | AC-HU03-02-07 | BE-P2-02 | identity-profile | PROVENANCE | none | G-21 | BLOCKED |
| 08 | AC-HU03-02-08 | BE-P2-02 | identity-profile | AUTHZ | none | G-21 | BLOCKED |
| 09 | AC-HU03-02-09 | BE-P2-02 | identity-profile | AUTHZ | none | G-21 | BLOCKED |
| 10 | AC-HU03-02-10 | BE-P2-02 | identity-profile | AUTHZ | none | G-21 | BLOCKED |
| 01 | AC-HU03-03-01 | BE-P2-03 | definition-state | PROVENANCE | none | G-22 | BLOCKED |
| 02 | AC-HU03-03-02 | BE-P2-03 | definition-state | POSITIVE | none | G-22 | BLOCKED |
| 03 | AC-HU03-03-03 | BE-P2-03 | definition-state | PROVENANCE | none | G-22 | BLOCKED |
| 04 | AC-HU03-03-04 | BE-P2-03 | definition-state | POSITIVE | none | G-22 | BLOCKED |
| 05 | AC-HU03-03-05 | BE-P2-03 | definition-state | POSITIVE | none | G-22 | BLOCKED |
| 06 | AC-HU03-03-06 | BE-P2-03 | definition-state | PROVENANCE | none | G-22 | BLOCKED |
| 07 | AC-HU03-03-07 | BE-P2-03 | definition-state | UNKNOWN | none | G-22 | BLOCKED |
| 08 | AC-HU03-03-08 | BE-P2-03 | definition-state | POSITIVE | none | G-22 | BLOCKED |
| 09 | AC-HU03-03-09 | BE-P2-03 | definition-state | HISTORICAL | none | G-22 | BLOCKED |
| 10 | AC-HU03-03-10 | BE-P2-03 | definition-state | READ_ONLY | none | G-22 | BLOCKED |
| 01 | AC-HU03-04-01 | BE-P2-04 | deployment | POSITIVE | none | G-23 | BLOCKED |
| 02 | AC-HU03-04-02 | BE-P2-04 | deployment | UNKNOWN | none | G-23 | BLOCKED |
| 03 | AC-HU03-04-03 | BE-P2-04 | deployment | EMPTY_CONFIRMED | none | G-23 | BLOCKED |
| 04 | AC-HU03-04-04 | BE-P2-04 | deployment | UNKNOWN | none | G-23 | BLOCKED |
| 05 | AC-HU03-04-05 | BE-P2-04 | deployment | PROVENANCE | none | G-23 | BLOCKED |
| 06 | AC-HU03-04-06 | BE-P2-04 | deployment | POSITIVE | none | G-23 | BLOCKED |
| 07 | AC-HU03-04-07 | BE-P2-04 | deployment | AUTHZ | none | G-23 | BLOCKED |
| 08 | AC-HU03-04-08 | BE-P2-04 | deployment | HISTORICAL | none | G-23 | BLOCKED |
| 09 | AC-HU03-04-09 | BE-P2-04 | deployment | POSITIVE | none | G-23 | BLOCKED |
| 10 | AC-HU03-04-10 | BE-P2-04 | deployment | AUTHZ | none | G-23 | BLOCKED |
| 11 | AC-HU03-04-11 | BE-P2-04 | deployment | UNAVAILABLE | none | G-23 | BLOCKED |
| 01 | AC-HU03-05-01 | BE-P2-05 | operation-state | POSITIVE | none | G-24 | BLOCKED |
| 02 | AC-HU03-05-02 | BE-P2-05 | operation-state | POSITIVE | none | G-24 | BLOCKED |
| 03 | AC-HU03-05-03 | BE-P2-05 | operation-state | POSITIVE | none | G-24 | BLOCKED |
| 04 | AC-HU03-05-04 | BE-P2-05 | operation-state | POSITIVE | none | G-24 | BLOCKED |
| 05 | AC-HU03-05-05 | BE-P2-05 | operation-state | PROVENANCE | none | G-24 | BLOCKED |
| 06 | AC-HU03-05-06 | BE-P2-05 | operation-state | UNKNOWN | none | G-24 | BLOCKED |
| 07 | AC-HU03-05-07 | BE-P2-05 | operation-state | UNKNOWN | none | G-24 | BLOCKED |
| 08 | AC-HU03-05-08 | BE-P2-05 | operation-state | COVERAGE | none | G-24 | BLOCKED |
| 09 | AC-HU03-05-09 | BE-P2-05 | operation-state | HISTORICAL | none | G-24 | BLOCKED |
| 10 | AC-HU03-05-10 | BE-P2-05 | operation-state | HISTORICAL | none | G-24 | BLOCKED |
| 11 | AC-HU03-05-11 | BE-P2-05 | operation-state | UNAVAILABLE | none | G-24 | BLOCKED |
| 12 | AC-HU03-05-12 | BE-P2-05 | operation-state | AUTHZ | none | G-24 | BLOCKED |
| 01 | AC-HU03-06-01 | BE-P2-01 | catalog-exceptions | POSITIVE | none | G-25 | BLOCKED |
| 02 | AC-HU03-06-02 | BE-P2-01 | catalog-exceptions | POSITIVE | none | G-25 | BLOCKED |
| 03 | AC-HU03-06-03 | BE-P2-01 | catalog-exceptions | RELATION | none | G-25 | BLOCKED |
| 04 | AC-HU03-06-04 | BE-P2-01 | catalog-exceptions | PROVENANCE | none | G-25 | BLOCKED |
| 05 | AC-HU03-06-05 | BE-P2-01 | catalog-exceptions | HISTORICAL | none | G-25 | BLOCKED |
| 06 | AC-HU03-06-06 | BE-P2-01 | catalog-exceptions | UNKNOWN | none | G-25 | BLOCKED |
| 07 | AC-HU03-06-07 | BE-P2-01 | catalog-exceptions | HISTORICAL | none | G-25 | BLOCKED |
| 08 | AC-HU03-06-08 | BE-P2-01 | catalog-exceptions | AUTHZ | none | G-25 | BLOCKED |
| 09 | AC-HU03-06-09 | BE-P2-01 | catalog-exceptions | HISTORICAL | none | G-25 | BLOCKED |
| 10 | AC-HU03-06-10 | BE-P2-01 | catalog-exceptions | HISTORICAL | none | G-25 | BLOCKED |
| 11 | AC-HU03-06-11 | BE-P2-01 | catalog-exceptions | RELATION | none | G-25 | BLOCKED |
| 01 | AC-HU04-03-01 | BE-P2-06 | project-detail | PROVENANCE | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 02 | AC-HU04-03-02 | BE-P2-06 | project-detail | POSITIVE | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 03 | AC-HU04-03-03 | BE-P2-06 | project-detail | POSITIVE | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 04 | AC-HU04-03-04 | BE-P2-06 | project-detail | POSITIVE | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 05 | AC-HU04-03-05 | BE-P2-06 | project-detail | UNAVAILABLE | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 06 | AC-HU04-03-06 | BE-P2-06 | project-detail | UNKNOWN | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 07 | AC-HU04-03-07 | BE-P2-06 | project-detail | POSITIVE | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 08 | AC-HU04-03-08 | BE-P2-06 | project-detail | RELATION | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 09 | AC-HU04-03-09 | BE-P2-06 | project-detail | POSITIVE | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 10 | AC-HU04-03-10 | BE-P2-06 | project-detail | EMPTY_CONFIRMED | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 11 | AC-HU04-03-11 | BE-P2-06 | project-detail | HISTORICAL | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 12 | AC-HU04-03-12 | BE-P2-06 | project-detail | AUTHZ | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 13 | AC-HU04-03-13 | BE-P2-06 | project-detail | READ_ONLY | store.mjs + contract.mjs (list only) | G-26 | CONDITIONAL |
| 01 | AC-HU05-02-01 | BE-P2-06 | commitment-identity | RELATION | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 02 | AC-HU05-02-02 | BE-P2-06 | commitment-identity | POSITIVE | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 03 | AC-HU05-02-03 | BE-P2-06 | commitment-identity | RELATION | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 04 | AC-HU05-02-04 | BE-P2-06 | commitment-identity | POSITIVE | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 05 | AC-HU05-02-05 | BE-P2-06 | commitment-identity | POSITIVE | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 06 | AC-HU05-02-06 | BE-P2-06 | commitment-identity | UNKNOWN | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 07 | AC-HU05-02-07 | BE-P2-06 | commitment-identity | RELATION | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 08 | AC-HU05-02-08 | BE-P2-06 | commitment-identity | AUTHZ | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 09 | AC-HU05-02-09 | BE-P2-06 | commitment-identity | POSITIVE | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 10 | AC-HU05-02-10 | BE-P2-06 | commitment-identity | UNAVAILABLE | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 11 | AC-HU05-02-11 | BE-P2-06 | commitment-identity | UNKNOWN | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 12 | AC-HU05-02-12 | BE-P2-06 | commitment-identity | READ_ONLY | none (tasks id is not an OMS commitment resolver) | G-27 | BLOCKED |
| 01 | AC-HU05-03-01 | BE-P2-06 | commitment-detail | PROVENANCE | store.mjs (list only) | G-28 | CONDITIONAL |
| 02 | AC-HU05-03-02 | BE-P2-06 | commitment-detail | RELATION | store.mjs (list only) | G-28 | CONDITIONAL |
| 03 | AC-HU05-03-03 | BE-P2-06 | commitment-detail | POSITIVE | store.mjs (list only) | G-28 | CONDITIONAL |
| 04 | AC-HU05-03-04 | BE-P2-06 | commitment-detail | POSITIVE | store.mjs (list only) | G-28 | CONDITIONAL |
| 05 | AC-HU05-03-05 | BE-P2-06 | commitment-detail | UNAVAILABLE | store.mjs (list only) | G-28 | CONDITIONAL |
| 06 | AC-HU05-03-06 | BE-P2-06 | commitment-detail | POSITIVE | store.mjs (list only) | G-28 | CONDITIONAL |
| 07 | AC-HU05-03-07 | BE-P2-06 | commitment-detail | POSITIVE | store.mjs (list only) | G-28 | CONDITIONAL |
| 08 | AC-HU05-03-08 | BE-P2-06 | commitment-detail | POSITIVE | store.mjs (list only) | G-28 | CONDITIONAL |
| 09 | AC-HU05-03-09 | BE-P2-06 | commitment-detail | POSITIVE | store.mjs (list only) | G-28 | CONDITIONAL |
| 10 | AC-HU05-03-10 | BE-P2-06 | commitment-detail | POSITIVE | store.mjs (list only) | G-28 | CONDITIONAL |
| 11 | AC-HU05-03-11 | BE-P2-06 | commitment-detail | HISTORICAL | store.mjs (list only) | G-28 | CONDITIONAL |
| 12 | AC-HU05-03-12 | BE-P2-06 | commitment-detail | UNAVAILABLE | store.mjs (list only) | G-28 | CONDITIONAL |
| 13 | AC-HU05-03-13 | BE-P2-06 | commitment-detail | AUTHZ | store.mjs (list only) | G-28 | CONDITIONAL |
| 14 | AC-HU05-03-14 | BE-P2-06 | commitment-detail | HISTORICAL | store.mjs (list only) | G-28 | CONDITIONAL |
| 01 | AC-HU08-01-01 | BE-P2-07 | blocker-list | PROVENANCE | none | G-29 | BLOCKED |
| 02 | AC-HU08-01-02 | BE-P2-07 | blocker-list | POSITIVE | none | G-29 | BLOCKED |
| 03 | AC-HU08-01-03 | BE-P2-07 | blocker-list | POSITIVE | none | G-29 | BLOCKED |
| 04 | AC-HU08-01-04 | BE-P2-07 | blocker-list | POSITIVE | none | G-29 | BLOCKED |
| 05 | AC-HU08-01-05 | BE-P2-07 | blocker-list | POSITIVE | none | G-29 | BLOCKED |
| 06 | AC-HU08-01-06 | BE-P2-07 | blocker-list | POSITIVE | none | G-29 | BLOCKED |
| 07 | AC-HU08-01-07 | BE-P2-07 | blocker-list | RELATION | none | G-29 | BLOCKED |
| 08 | AC-HU08-01-08 | BE-P2-07 | blocker-list | COVERAGE | none | G-29 | BLOCKED |
| 09 | AC-HU08-01-09 | BE-P2-07 | blocker-list | EMPTY_CONFIRMED | none | G-29 | BLOCKED |
| 10 | AC-HU08-01-10 | BE-P2-07 | blocker-list | UNAVAILABLE | none | G-29 | BLOCKED |
| 11 | AC-HU08-01-11 | BE-P2-07 | blocker-list | HISTORICAL | none | G-29 | BLOCKED |
| 12 | AC-HU08-01-12 | BE-P2-07 | blocker-list | AUTHZ | none | G-29 | BLOCKED |
| 01 | AC-HU08-02-01 | BE-P2-07 | blocker-identity | POSITIVE | none | G-30 | BLOCKED |
| 02 | AC-HU08-02-02 | BE-P2-07 | blocker-identity | POSITIVE | none | G-30 | BLOCKED |
| 03 | AC-HU08-02-03 | BE-P2-07 | blocker-identity | RELATION | none | G-30 | BLOCKED |
| 04 | AC-HU08-02-04 | BE-P2-07 | blocker-identity | RELATION | none | G-30 | BLOCKED |
| 05 | AC-HU08-02-05 | BE-P2-07 | blocker-identity | POSITIVE | none | G-30 | BLOCKED |
| 06 | AC-HU08-02-06 | BE-P2-07 | blocker-identity | POSITIVE | none | G-30 | BLOCKED |
| 07 | AC-HU08-02-07 | BE-P2-07 | blocker-identity | AUTHZ | none | G-30 | BLOCKED |
| 08 | AC-HU08-02-08 | BE-P2-07 | blocker-identity | POSITIVE | none | G-30 | BLOCKED |
| 09 | AC-HU08-02-09 | BE-P2-07 | blocker-identity | UNAVAILABLE | none | G-30 | BLOCKED |
| 10 | AC-HU08-02-10 | BE-P2-07 | blocker-identity | RELATION | none | G-30 | BLOCKED |
| 11 | AC-HU08-02-11 | BE-P2-07 | blocker-identity | READ_ONLY | none | G-30 | BLOCKED |
| 01 | AC-HU08-03-01 | BE-P2-07 | blocker-context | PROVENANCE | none | G-31 | BLOCKED |
| 02 | AC-HU08-03-02 | BE-P2-07 | blocker-context | POSITIVE | none | G-31 | BLOCKED |
| 03 | AC-HU08-03-03 | BE-P2-07 | blocker-context | POSITIVE | none | G-31 | BLOCKED |
| 04 | AC-HU08-03-04 | BE-P2-07 | blocker-context | POSITIVE | none | G-31 | BLOCKED |
| 05 | AC-HU08-03-05 | BE-P2-07 | blocker-context | POSITIVE | none | G-31 | BLOCKED |
| 06 | AC-HU08-03-06 | BE-P2-07 | blocker-context | RELATION | none | G-31 | BLOCKED |
| 07 | AC-HU08-03-07 | BE-P2-07 | blocker-context | UNKNOWN | none | G-31 | BLOCKED |
| 08 | AC-HU08-03-08 | BE-P2-07 | blocker-context | POSITIVE | none | G-31 | BLOCKED |
| 09 | AC-HU08-03-09 | BE-P2-07 | blocker-context | UNKNOWN | none | G-31 | BLOCKED |
| 10 | AC-HU08-03-10 | BE-P2-07 | blocker-context | AUTHZ | none | G-31 | BLOCKED |
| 11 | AC-HU08-03-11 | BE-P2-07 | blocker-context | PROVENANCE | none | G-31 | BLOCKED |
| 12 | AC-HU08-03-12 | BE-P2-07 | blocker-context | POSITIVE | none | G-31 | BLOCKED |
| 13 | AC-HU08-03-13 | BE-P2-07 | blocker-context | AUTHZ | none | G-31 | BLOCKED |
| 01 | AC-HU08-04-01 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 02 | AC-HU08-04-02 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 03 | AC-HU08-04-03 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 04 | AC-HU08-04-04 | BE-P2-07 | blocker-owner-next | UNAVAILABLE | none | G-32 | BLOCKED |
| 05 | AC-HU08-04-05 | BE-P2-07 | blocker-owner-next | PROVENANCE | none | G-32 | BLOCKED |
| 06 | AC-HU08-04-06 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 07 | AC-HU08-04-07 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 08 | AC-HU08-04-08 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 09 | AC-HU08-04-09 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 10 | AC-HU08-04-10 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 11 | AC-HU08-04-11 | BE-P2-07 | blocker-owner-next | HISTORICAL | none | G-32 | BLOCKED |
| 12 | AC-HU08-04-12 | BE-P2-07 | blocker-owner-next | POSITIVE | none | G-32 | BLOCKED |
| 01 | AC-HU08-05-01 | BE-P2-07 | blocker-resolution | PROVENANCE | none | G-33 | BLOCKED |
| 02 | AC-HU08-05-02 | BE-P2-07 | blocker-resolution | UNKNOWN | none | G-33 | BLOCKED |
| 03 | AC-HU08-05-03 | BE-P2-07 | blocker-resolution | POSITIVE | none | G-33 | BLOCKED |
| 04 | AC-HU08-05-04 | BE-P2-07 | blocker-resolution | POSITIVE | none | G-33 | BLOCKED |
| 05 | AC-HU08-05-05 | BE-P2-07 | blocker-resolution | POSITIVE | none | G-33 | BLOCKED |
| 06 | AC-HU08-05-06 | BE-P2-07 | blocker-resolution | POSITIVE | none | G-33 | BLOCKED |
| 07 | AC-HU08-05-07 | BE-P2-07 | blocker-resolution | POSITIVE | none | G-33 | BLOCKED |
| 08 | AC-HU08-05-08 | BE-P2-07 | blocker-resolution | POSITIVE | none | G-33 | BLOCKED |
| 09 | AC-HU08-05-09 | BE-P2-07 | blocker-resolution | HISTORICAL | none | G-33 | BLOCKED |
| 10 | AC-HU08-05-10 | BE-P2-07 | blocker-resolution | UNAVAILABLE | none | G-33 | BLOCKED |
| 11 | AC-HU08-05-11 | BE-P2-07 | blocker-resolution | UNKNOWN | none | G-33 | BLOCKED |
| 12 | AC-HU08-05-12 | BE-P2-07 | blocker-resolution | AUTHZ | none | G-33 | BLOCKED |
| 13 | AC-HU08-05-13 | BE-P2-07 | blocker-resolution | READ_ONLY | none | G-33 | BLOCKED |
| 01 | AC-HU09-01-01 | BE-P2-08 | reference-list | POSITIVE | none | G-34 | BLOCKED |
| 02 | AC-HU09-01-02 | BE-P2-08 | reference-list | POSITIVE | none | G-34 | BLOCKED |
| 03 | AC-HU09-01-03 | BE-P2-08 | reference-list | RELATION | none | G-34 | BLOCKED |
| 04 | AC-HU09-01-04 | BE-P2-08 | reference-list | UNKNOWN | none | G-34 | BLOCKED |
| 05 | AC-HU09-01-05 | BE-P2-08 | reference-list | POSITIVE | none | G-34 | BLOCKED |
| 06 | AC-HU09-01-06 | BE-P2-08 | reference-list | POSITIVE | none | G-34 | BLOCKED |
| 07 | AC-HU09-01-07 | BE-P2-08 | reference-list | COVERAGE | none | G-34 | BLOCKED |
| 08 | AC-HU09-01-08 | BE-P2-08 | reference-list | EMPTY_CONFIRMED | none | G-34 | BLOCKED |
| 09 | AC-HU09-01-09 | BE-P2-08 | reference-list | UNAVAILABLE | none | G-34 | BLOCKED |
| 10 | AC-HU09-01-10 | BE-P2-08 | reference-list | AUTHZ | none | G-34 | BLOCKED |
| 11 | AC-HU09-01-11 | BE-P2-08 | reference-list | READ_ONLY | none | G-34 | BLOCKED |
| 01 | AC-HU09-02-01 | BE-P2-08 | reference-metadata | PROVENANCE | none | G-35 | BLOCKED |
| 02 | AC-HU09-02-02 | BE-P2-08 | reference-metadata | POSITIVE | none | G-35 | BLOCKED |
| 03 | AC-HU09-02-03 | BE-P2-08 | reference-metadata | POSITIVE | none | G-35 | BLOCKED |
| 04 | AC-HU09-02-04 | BE-P2-08 | reference-metadata | PROVENANCE | none | G-35 | BLOCKED |
| 05 | AC-HU09-02-05 | BE-P2-08 | reference-metadata | PROVENANCE | none | G-35 | BLOCKED |
| 06 | AC-HU09-02-06 | BE-P2-08 | reference-metadata | POSITIVE | none | G-35 | BLOCKED |
| 07 | AC-HU09-02-07 | BE-P2-08 | reference-metadata | UNKNOWN | none | G-35 | BLOCKED |
| 08 | AC-HU09-02-08 | BE-P2-08 | reference-metadata | POSITIVE | none | G-35 | BLOCKED |
| 09 | AC-HU09-02-09 | BE-P2-08 | reference-metadata | PROVENANCE | none | G-35 | BLOCKED |
| 10 | AC-HU09-02-10 | BE-P2-08 | reference-metadata | HISTORICAL | none | G-35 | BLOCKED |
| 11 | AC-HU09-02-11 | BE-P2-08 | reference-metadata | AUTHZ | none | G-35 | BLOCKED |
| 12 | AC-HU09-02-12 | BE-P2-08 | reference-metadata | READ_ONLY | none | G-35 | BLOCKED |
| 01 | AC-HU09-03-01 | BE-P2-08 | evidence-value | POSITIVE | none | G-36 | BLOCKED |
| 02 | AC-HU09-03-02 | BE-P2-08 | evidence-value | POSITIVE | none | G-36 | BLOCKED |
| 03 | AC-HU09-03-03 | BE-P2-08 | evidence-value | RELATION | none | G-36 | BLOCKED |
| 04 | AC-HU09-03-04 | BE-P2-08 | evidence-value | POSITIVE | none | G-36 | BLOCKED |
| 05 | AC-HU09-03-05 | BE-P2-08 | evidence-value | PROVENANCE | none | G-36 | BLOCKED |
| 06 | AC-HU09-03-06 | BE-P2-08 | evidence-value | POSITIVE | none | G-36 | BLOCKED |
| 07 | AC-HU09-03-07 | BE-P2-08 | evidence-value | POSITIVE | none | G-36 | BLOCKED |
| 08 | AC-HU09-03-08 | BE-P2-08 | evidence-value | PROVENANCE | none | G-36 | BLOCKED |
| 09 | AC-HU09-03-09 | BE-P2-08 | evidence-value | POSITIVE | none | G-36 | BLOCKED |
| 10 | AC-HU09-03-10 | BE-P2-08 | evidence-value | PROVENANCE | none | G-36 | BLOCKED |
| 11 | AC-HU09-03-11 | BE-P2-08 | evidence-value | AUTHZ | none | G-36 | BLOCKED |
| 12 | AC-HU09-03-12 | BE-P2-08 | evidence-value | READ_ONLY | none | G-36 | BLOCKED |
| 01 | AC-HU09-04-01 | BE-P2-08 | source-open | POSITIVE | none | G-37 | BLOCKED |
| 02 | AC-HU09-04-02 | BE-P2-08 | source-open | AUTHZ | none | G-37 | BLOCKED |
| 03 | AC-HU09-04-03 | BE-P2-08 | source-open | AUTHZ | none | G-37 | BLOCKED |
| 04 | AC-HU09-04-04 | BE-P2-08 | source-open | AUTHZ | none | G-37 | BLOCKED |
| 05 | AC-HU09-04-05 | BE-P2-08 | source-open | POSITIVE | none | G-37 | BLOCKED |
| 06 | AC-HU09-04-06 | BE-P2-08 | source-open | UNAVAILABLE | none | G-37 | BLOCKED |
| 07 | AC-HU09-04-07 | BE-P2-08 | source-open | HISTORICAL | none | G-37 | BLOCKED |
| 08 | AC-HU09-04-08 | BE-P2-08 | source-open | POSITIVE | none | G-37 | BLOCKED |
| 09 | AC-HU09-04-09 | BE-P2-08 | source-open | UNKNOWN | none | G-37 | BLOCKED |
| 10 | AC-HU09-04-10 | BE-P2-08 | source-open | READ_ONLY | none | G-37 | BLOCKED |
| 11 | AC-HU09-04-11 | BE-P2-08 | source-open | AUTHZ | none | G-37 | BLOCKED |
| 12 | AC-HU09-04-12 | BE-P2-08 | source-open | POSITIVE | none | G-37 | BLOCKED |
| 01 | AC-HU10-01-01 | BE-P2-09 | query-recovery | POSITIVE | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 02 | AC-HU10-01-02 | BE-P2-09 | query-recovery | POSITIVE | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 03 | AC-HU10-01-03 | BE-P2-09 | query-recovery | POSITIVE | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 04 | AC-HU10-01-04 | BE-P2-09 | query-recovery | AUTHZ | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 05 | AC-HU10-01-05 | BE-P2-09 | query-recovery | AUTHZ | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 06 | AC-HU10-01-06 | BE-P2-09 | query-recovery | AUTHZ | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 07 | AC-HU10-01-07 | BE-P2-09 | query-recovery | AUTHZ | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 08 | AC-HU10-01-08 | BE-P2-09 | query-recovery | AUTHZ | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 09 | AC-HU10-01-09 | BE-P2-09 | query-recovery | POSITIVE | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 10 | AC-HU10-01-10 | BE-P2-09 | query-recovery | HISTORICAL | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 11 | AC-HU10-01-11 | BE-P2-09 | query-recovery | AUTHZ | session.mjs (cookie TTL only) | G-38 | BLOCKED |
| 12 | AC-HU10-01-12 | BE-P2-09 | query-recovery | READ_ONLY | session.mjs (cookie TTL only) | G-38 | BLOCKED |
