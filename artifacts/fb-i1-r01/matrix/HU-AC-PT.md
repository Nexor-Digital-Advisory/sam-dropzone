# Matriz HU/AC/PT — FB-I1-R01

Generada: `2026-12-08T20:42:52.522Z`

Head: `d56383e104260241561ae37f5ed7f28296f515cd` · Base: `4801a15b86d3dbd416cbaa356224bab9a6865be2`

Corpus: `2026-12-06` / `df4db08271f578d85249596048a9454e80de1ce9` · 224 AC · 19 HU

## 1. Agregado

| Métrica | Valor |
|---|---|
| HU | 19 |
| AC | 224 |
| AC con PT que lo afirme | **0** |
| DIRECT | 0 |
| CONDITIONAL | 27 |
| BLOCKED | 197 |
| Superficies del corpus servidas por el head | **0** de 19 |
| Casos PT declarados / ejecutados | 123 / 123 |

## 2. HU

| HU | AC | DIRECT | CONDITIONAL | BLOCKED | Superficies | Brechas | PT |
|---|---|---|---|---|---|---|---|
| HU-03-01 | 11 | 0 | 0 | 11 | agent-directory | G-20 | none |
| HU-03-02 | 10 | 0 | 0 | 10 | identity-profile | G-21 | none |
| HU-03-03 | 10 | 0 | 0 | 10 | definition-state | G-22 | none |
| HU-03-04 | 11 | 0 | 0 | 11 | deployment | G-23 | none |
| HU-03-05 | 12 | 0 | 0 | 12 | operation-state | G-24 | none |
| HU-03-06 | 11 | 0 | 0 | 11 | catalog-exceptions | G-25 | none |
| HU-04-03 | 13 | 0 | 13 | 0 | project-detail | G-26 | none |
| HU-05-02 | 12 | 0 | 0 | 12 | commitment-identity | G-27 | none |
| HU-05-03 | 14 | 0 | 14 | 0 | commitment-detail | G-28 | none |
| HU-08-01 | 12 | 0 | 0 | 12 | blocker-list | G-29 | none |
| HU-08-02 | 11 | 0 | 0 | 11 | blocker-identity | G-30 | none |
| HU-08-03 | 13 | 0 | 0 | 13 | blocker-context | G-31 | none |
| HU-08-04 | 12 | 0 | 0 | 12 | blocker-owner-next | G-32 | none |
| HU-08-05 | 13 | 0 | 0 | 13 | blocker-resolution | G-33 | none |
| HU-09-01 | 11 | 0 | 0 | 11 | reference-list | G-34 | none |
| HU-09-02 | 12 | 0 | 0 | 12 | reference-metadata | G-35 | none |
| HU-09-03 | 12 | 0 | 0 | 12 | evidence-value | G-36 | none |
| HU-09-04 | 12 | 0 | 0 | 12 | source-open | G-37 | none |
| HU-10-01 | 12 | 0 | 0 | 12 | query-recovery | G-38 | none |

## 3. Capacidades implementadas — trazabilidad real

| Capacidad | Operaciones | Módulos | Suites | Casos | HU | AC |
|---|---|---|---|---|---|---|
| Carga y validación del contrato portal.v1 (incluye deltas D1–D4) | contract.load, contract.validate | src/contract.mjs | contract.test.mjs | 10 | — | — |
| Frontera de sesión (workspace derivado en servidor, 401 por defecto) | session.verify | src/session.mjs, src/issue-session.mjs | session.test.mjs | 9 | — | — |
| Emisión de sesiones y servidor emisor | issuer.issue, issuer.serve | src/issuer.mjs, src/issuer-server.mjs | issuer.test.mjs | 12 | — | — |
| Rotación de secreto de sesión en caliente | secret.init, secret.rotate, secret.finalize | src/rotate-secret.mjs, src/rotate-and-restart.mjs | rotate-secret.test.mjs, rotate-and-restart.test.mjs | 18 | — | — |
| Sonda de salud operativa (/healthz, fuera del contrato de datos) | healthz | src/health-probe.mjs, src/server.mjs | health-probe.test.mjs | 10 | — | — |
| Lecturas projects.list / tasks.list con envoltura, cursor y ámbito | projects.list, tasks.list | src/http.mjs, src/store.mjs, src/doubles.mjs | api.test.mjs | 23 | — | — |
| supervision.overview (documento de atención acotado) | supervision.overview | src/store.mjs | supervision.test.mjs | 12 | — | — |
| Arnés HTTP aislado (transporte real sobre app inyectada) | transport | SAM/tests/portal-api/http-harness/harness.mjs | http-contract.test.mjs | 9 | — | — |
| Identidad, ámbito, revocación selectiva y disponibilidad (BE-01..BE-04) | session.verify, session.revoke, resource.resolve | src/session.mjs, src/revocation.mjs, src/revoke-session.mjs, src/http.mjs | authorization.test.mjs | 20 | — | — |

> Ninguna capacidad implementada corresponde a una HU del corpus. No es un defecto de las pruebas: el corpus de 19 HU describe catálogo, perfiles, despliegues, telemetría, compromisos, bloqueos, referencias y continuidad de consulta; el head sirve tres lecturas de proyectos, tareas y supervisión.

## 4. AC

| AC | HU | Superficie | Clase | Testabilidad | Dueño | PT |
|---|---|---|---|---|---|---|
| AC-HU03-01-01 | HU-03-01 | agent-directory | PROVENANCE | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-02 | HU-03-01 | agent-directory | POSITIVE | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-03 | HU-03-01 | agent-directory | POSITIVE | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-04 | HU-03-01 | agent-directory | READ_ONLY | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-05 | HU-03-01 | agent-directory | POSITIVE | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-06 | HU-03-01 | agent-directory | COVERAGE | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-07 | HU-03-01 | agent-directory | EMPTY_CONFIRMED | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-08 | HU-03-01 | agent-directory | UNAVAILABLE | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-09 | HU-03-01 | agent-directory | HISTORICAL | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-10 | HU-03-01 | agent-directory | AUTHZ | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-01-11 | HU-03-01 | agent-directory | READ_ONLY | BLOCKED | TEL (contract) + DATA (source) | none |
| AC-HU03-02-01 | HU-03-02 | identity-profile | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-02-02 | HU-03-02 | identity-profile | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-02-03 | HU-03-02 | identity-profile | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU03-02-04 | HU-03-02 | identity-profile | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-02-05 | HU-03-02 | identity-profile | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU03-02-06 | HU-03-02 | identity-profile | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU03-02-07 | HU-03-02 | identity-profile | PROVENANCE | BLOCKED | TEL + DATA | none |
| AC-HU03-02-08 | HU-03-02 | identity-profile | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU03-02-09 | HU-03-02 | identity-profile | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU03-02-10 | HU-03-02 | identity-profile | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU03-03-01 | HU-03-03 | definition-state | PROVENANCE | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-02 | HU-03-03 | definition-state | POSITIVE | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-03 | HU-03-03 | definition-state | PROVENANCE | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-04 | HU-03-03 | definition-state | POSITIVE | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-05 | HU-03-03 | definition-state | POSITIVE | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-06 | HU-03-03 | definition-state | PROVENANCE | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-07 | HU-03-03 | definition-state | UNKNOWN | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-08 | HU-03-03 | definition-state | POSITIVE | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-09 | HU-03-03 | definition-state | HISTORICAL | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-03-10 | HU-03-03 | definition-state | READ_ONLY | BLOCKED | TPO/Director (policy) + TEL | none |
| AC-HU03-04-01 | HU-03-04 | deployment | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-04-02 | HU-03-04 | deployment | UNKNOWN | BLOCKED | TEL + DATA | none |
| AC-HU03-04-03 | HU-03-04 | deployment | EMPTY_CONFIRMED | BLOCKED | TEL + DATA | none |
| AC-HU03-04-04 | HU-03-04 | deployment | UNKNOWN | BLOCKED | TEL + DATA | none |
| AC-HU03-04-05 | HU-03-04 | deployment | PROVENANCE | BLOCKED | TEL + DATA | none |
| AC-HU03-04-06 | HU-03-04 | deployment | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-04-07 | HU-03-04 | deployment | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU03-04-08 | HU-03-04 | deployment | HISTORICAL | BLOCKED | TEL + DATA | none |
| AC-HU03-04-09 | HU-03-04 | deployment | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-04-10 | HU-03-04 | deployment | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU03-04-11 | HU-03-04 | deployment | UNAVAILABLE | BLOCKED | TEL + DATA | none |
| AC-HU03-05-01 | HU-03-05 | operation-state | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU03-05-02 | HU-03-05 | operation-state | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU03-05-03 | HU-03-05 | operation-state | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU03-05-04 | HU-03-05 | operation-state | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU03-05-05 | HU-03-05 | operation-state | PROVENANCE | BLOCKED | TEL + SEC | none |
| AC-HU03-05-06 | HU-03-05 | operation-state | UNKNOWN | BLOCKED | TEL + SEC | none |
| AC-HU03-05-07 | HU-03-05 | operation-state | UNKNOWN | BLOCKED | TEL + SEC | none |
| AC-HU03-05-08 | HU-03-05 | operation-state | COVERAGE | BLOCKED | TEL + SEC | none |
| AC-HU03-05-09 | HU-03-05 | operation-state | HISTORICAL | BLOCKED | TEL + SEC | none |
| AC-HU03-05-10 | HU-03-05 | operation-state | HISTORICAL | BLOCKED | TEL + SEC | none |
| AC-HU03-05-11 | HU-03-05 | operation-state | UNAVAILABLE | BLOCKED | TEL + SEC | none |
| AC-HU03-05-12 | HU-03-05 | operation-state | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU03-06-01 | HU-03-06 | catalog-exceptions | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-06-02 | HU-03-06 | catalog-exceptions | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU03-06-03 | HU-03-06 | catalog-exceptions | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU03-06-04 | HU-03-06 | catalog-exceptions | PROVENANCE | BLOCKED | TEL + DATA | none |
| AC-HU03-06-05 | HU-03-06 | catalog-exceptions | HISTORICAL | BLOCKED | TEL + DATA | none |
| AC-HU03-06-06 | HU-03-06 | catalog-exceptions | UNKNOWN | BLOCKED | TEL + DATA | none |
| AC-HU03-06-07 | HU-03-06 | catalog-exceptions | HISTORICAL | BLOCKED | TEL + DATA | none |
| AC-HU03-06-08 | HU-03-06 | catalog-exceptions | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU03-06-09 | HU-03-06 | catalog-exceptions | HISTORICAL | BLOCKED | TEL + DATA | none |
| AC-HU03-06-10 | HU-03-06 | catalog-exceptions | HISTORICAL | BLOCKED | TEL + DATA | none |
| AC-HU03-06-11 | HU-03-06 | catalog-exceptions | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU04-03-01 | HU-04-03 | project-detail | PROVENANCE | CONDITIONAL | TEL | none |
| AC-HU04-03-02 | HU-04-03 | project-detail | POSITIVE | CONDITIONAL | TEL | none |
| AC-HU04-03-03 | HU-04-03 | project-detail | POSITIVE | CONDITIONAL | TEL | none |
| AC-HU04-03-04 | HU-04-03 | project-detail | POSITIVE | CONDITIONAL | TEL | none |
| AC-HU04-03-05 | HU-04-03 | project-detail | UNAVAILABLE | CONDITIONAL | TEL | none |
| AC-HU04-03-06 | HU-04-03 | project-detail | UNKNOWN | CONDITIONAL | TEL | none |
| AC-HU04-03-07 | HU-04-03 | project-detail | POSITIVE | CONDITIONAL | TEL | none |
| AC-HU04-03-08 | HU-04-03 | project-detail | RELATION | CONDITIONAL | TEL | none |
| AC-HU04-03-09 | HU-04-03 | project-detail | POSITIVE | CONDITIONAL | TEL | none |
| AC-HU04-03-10 | HU-04-03 | project-detail | EMPTY_CONFIRMED | CONDITIONAL | TEL | none |
| AC-HU04-03-11 | HU-04-03 | project-detail | HISTORICAL | CONDITIONAL | TEL | none |
| AC-HU04-03-12 | HU-04-03 | project-detail | AUTHZ | CONDITIONAL | TEL | none |
| AC-HU04-03-13 | HU-04-03 | project-detail | READ_ONLY | CONDITIONAL | TEL | none |
| AC-HU05-02-01 | HU-05-02 | commitment-identity | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU05-02-02 | HU-05-02 | commitment-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU05-02-03 | HU-05-02 | commitment-identity | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU05-02-04 | HU-05-02 | commitment-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU05-02-05 | HU-05-02 | commitment-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU05-02-06 | HU-05-02 | commitment-identity | UNKNOWN | BLOCKED | TEL + DATA | none |
| AC-HU05-02-07 | HU-05-02 | commitment-identity | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU05-02-08 | HU-05-02 | commitment-identity | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU05-02-09 | HU-05-02 | commitment-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU05-02-10 | HU-05-02 | commitment-identity | UNAVAILABLE | BLOCKED | TEL + DATA | none |
| AC-HU05-02-11 | HU-05-02 | commitment-identity | UNKNOWN | BLOCKED | TEL + DATA | none |
| AC-HU05-02-12 | HU-05-02 | commitment-identity | READ_ONLY | BLOCKED | TEL + DATA | none |
| AC-HU05-03-01 | HU-05-03 | commitment-detail | PROVENANCE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-02 | HU-05-03 | commitment-detail | RELATION | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-03 | HU-05-03 | commitment-detail | POSITIVE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-04 | HU-05-03 | commitment-detail | POSITIVE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-05 | HU-05-03 | commitment-detail | UNAVAILABLE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-06 | HU-05-03 | commitment-detail | POSITIVE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-07 | HU-05-03 | commitment-detail | POSITIVE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-08 | HU-05-03 | commitment-detail | POSITIVE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-09 | HU-05-03 | commitment-detail | POSITIVE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-10 | HU-05-03 | commitment-detail | POSITIVE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-11 | HU-05-03 | commitment-detail | HISTORICAL | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-12 | HU-05-03 | commitment-detail | UNAVAILABLE | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-13 | HU-05-03 | commitment-detail | AUTHZ | CONDITIONAL | TEL + TPO | none |
| AC-HU05-03-14 | HU-05-03 | commitment-detail | HISTORICAL | CONDITIONAL | TEL + TPO | none |
| AC-HU08-01-01 | HU-08-01 | blocker-list | PROVENANCE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-02 | HU-08-01 | blocker-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-03 | HU-08-01 | blocker-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-04 | HU-08-01 | blocker-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-05 | HU-08-01 | blocker-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-06 | HU-08-01 | blocker-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-07 | HU-08-01 | blocker-list | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU08-01-08 | HU-08-01 | blocker-list | COVERAGE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-09 | HU-08-01 | blocker-list | EMPTY_CONFIRMED | BLOCKED | TEL + DATA | none |
| AC-HU08-01-10 | HU-08-01 | blocker-list | UNAVAILABLE | BLOCKED | TEL + DATA | none |
| AC-HU08-01-11 | HU-08-01 | blocker-list | HISTORICAL | BLOCKED | TEL + DATA | none |
| AC-HU08-01-12 | HU-08-01 | blocker-list | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU08-02-01 | HU-08-02 | blocker-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-02-02 | HU-08-02 | blocker-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-02-03 | HU-08-02 | blocker-identity | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU08-02-04 | HU-08-02 | blocker-identity | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU08-02-05 | HU-08-02 | blocker-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-02-06 | HU-08-02 | blocker-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-02-07 | HU-08-02 | blocker-identity | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU08-02-08 | HU-08-02 | blocker-identity | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU08-02-09 | HU-08-02 | blocker-identity | UNAVAILABLE | BLOCKED | TEL + DATA | none |
| AC-HU08-02-10 | HU-08-02 | blocker-identity | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU08-02-11 | HU-08-02 | blocker-identity | READ_ONLY | BLOCKED | TEL + DATA | none |
| AC-HU08-03-01 | HU-08-03 | blocker-context | PROVENANCE | BLOCKED | TEL | none |
| AC-HU08-03-02 | HU-08-03 | blocker-context | POSITIVE | BLOCKED | TEL | none |
| AC-HU08-03-03 | HU-08-03 | blocker-context | POSITIVE | BLOCKED | TEL | none |
| AC-HU08-03-04 | HU-08-03 | blocker-context | POSITIVE | BLOCKED | TEL | none |
| AC-HU08-03-05 | HU-08-03 | blocker-context | POSITIVE | BLOCKED | TEL | none |
| AC-HU08-03-06 | HU-08-03 | blocker-context | RELATION | BLOCKED | TEL | none |
| AC-HU08-03-07 | HU-08-03 | blocker-context | UNKNOWN | BLOCKED | TEL | none |
| AC-HU08-03-08 | HU-08-03 | blocker-context | POSITIVE | BLOCKED | TEL | none |
| AC-HU08-03-09 | HU-08-03 | blocker-context | UNKNOWN | BLOCKED | TEL | none |
| AC-HU08-03-10 | HU-08-03 | blocker-context | AUTHZ | BLOCKED | TEL | none |
| AC-HU08-03-11 | HU-08-03 | blocker-context | PROVENANCE | BLOCKED | TEL | none |
| AC-HU08-03-12 | HU-08-03 | blocker-context | POSITIVE | BLOCKED | TEL | none |
| AC-HU08-03-13 | HU-08-03 | blocker-context | AUTHZ | BLOCKED | TEL | none |
| AC-HU08-04-01 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-02 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-03 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-04 | HU-08-04 | blocker-owner-next | UNAVAILABLE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-05 | HU-08-04 | blocker-owner-next | PROVENANCE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-06 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-07 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-08 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-09 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-10 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-04-11 | HU-08-04 | blocker-owner-next | HISTORICAL | BLOCKED | TEL + TPO | none |
| AC-HU08-04-12 | HU-08-04 | blocker-owner-next | POSITIVE | BLOCKED | TEL + TPO | none |
| AC-HU08-05-01 | HU-08-05 | blocker-resolution | PROVENANCE | BLOCKED | TEL + QA | none |
| AC-HU08-05-02 | HU-08-05 | blocker-resolution | UNKNOWN | BLOCKED | TEL + QA | none |
| AC-HU08-05-03 | HU-08-05 | blocker-resolution | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU08-05-04 | HU-08-05 | blocker-resolution | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU08-05-05 | HU-08-05 | blocker-resolution | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU08-05-06 | HU-08-05 | blocker-resolution | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU08-05-07 | HU-08-05 | blocker-resolution | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU08-05-08 | HU-08-05 | blocker-resolution | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU08-05-09 | HU-08-05 | blocker-resolution | HISTORICAL | BLOCKED | TEL + QA | none |
| AC-HU08-05-10 | HU-08-05 | blocker-resolution | UNAVAILABLE | BLOCKED | TEL + QA | none |
| AC-HU08-05-11 | HU-08-05 | blocker-resolution | UNKNOWN | BLOCKED | TEL + QA | none |
| AC-HU08-05-12 | HU-08-05 | blocker-resolution | AUTHZ | BLOCKED | TEL + QA | none |
| AC-HU08-05-13 | HU-08-05 | blocker-resolution | READ_ONLY | BLOCKED | TEL + QA | none |
| AC-HU09-01-01 | HU-09-01 | reference-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU09-01-02 | HU-09-01 | reference-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU09-01-03 | HU-09-01 | reference-list | RELATION | BLOCKED | TEL + DATA | none |
| AC-HU09-01-04 | HU-09-01 | reference-list | UNKNOWN | BLOCKED | TEL + DATA | none |
| AC-HU09-01-05 | HU-09-01 | reference-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU09-01-06 | HU-09-01 | reference-list | POSITIVE | BLOCKED | TEL + DATA | none |
| AC-HU09-01-07 | HU-09-01 | reference-list | COVERAGE | BLOCKED | TEL + DATA | none |
| AC-HU09-01-08 | HU-09-01 | reference-list | EMPTY_CONFIRMED | BLOCKED | TEL + DATA | none |
| AC-HU09-01-09 | HU-09-01 | reference-list | UNAVAILABLE | BLOCKED | TEL + DATA | none |
| AC-HU09-01-10 | HU-09-01 | reference-list | AUTHZ | BLOCKED | TEL + DATA | none |
| AC-HU09-01-11 | HU-09-01 | reference-list | READ_ONLY | BLOCKED | TEL + DATA | none |
| AC-HU09-02-01 | HU-09-02 | reference-metadata | PROVENANCE | BLOCKED | TEL | none |
| AC-HU09-02-02 | HU-09-02 | reference-metadata | POSITIVE | BLOCKED | TEL | none |
| AC-HU09-02-03 | HU-09-02 | reference-metadata | POSITIVE | BLOCKED | TEL | none |
| AC-HU09-02-04 | HU-09-02 | reference-metadata | PROVENANCE | BLOCKED | TEL | none |
| AC-HU09-02-05 | HU-09-02 | reference-metadata | PROVENANCE | BLOCKED | TEL | none |
| AC-HU09-02-06 | HU-09-02 | reference-metadata | POSITIVE | BLOCKED | TEL | none |
| AC-HU09-02-07 | HU-09-02 | reference-metadata | UNKNOWN | BLOCKED | TEL | none |
| AC-HU09-02-08 | HU-09-02 | reference-metadata | POSITIVE | BLOCKED | TEL | none |
| AC-HU09-02-09 | HU-09-02 | reference-metadata | PROVENANCE | BLOCKED | TEL | none |
| AC-HU09-02-10 | HU-09-02 | reference-metadata | HISTORICAL | BLOCKED | TEL | none |
| AC-HU09-02-11 | HU-09-02 | reference-metadata | AUTHZ | BLOCKED | TEL | none |
| AC-HU09-02-12 | HU-09-02 | reference-metadata | READ_ONLY | BLOCKED | TEL | none |
| AC-HU09-03-01 | HU-09-03 | evidence-value | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU09-03-02 | HU-09-03 | evidence-value | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU09-03-03 | HU-09-03 | evidence-value | RELATION | BLOCKED | TEL + QA | none |
| AC-HU09-03-04 | HU-09-03 | evidence-value | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU09-03-05 | HU-09-03 | evidence-value | PROVENANCE | BLOCKED | TEL + QA | none |
| AC-HU09-03-06 | HU-09-03 | evidence-value | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU09-03-07 | HU-09-03 | evidence-value | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU09-03-08 | HU-09-03 | evidence-value | PROVENANCE | BLOCKED | TEL + QA | none |
| AC-HU09-03-09 | HU-09-03 | evidence-value | POSITIVE | BLOCKED | TEL + QA | none |
| AC-HU09-03-10 | HU-09-03 | evidence-value | PROVENANCE | BLOCKED | TEL + QA | none |
| AC-HU09-03-11 | HU-09-03 | evidence-value | AUTHZ | BLOCKED | TEL + QA | none |
| AC-HU09-03-12 | HU-09-03 | evidence-value | READ_ONLY | BLOCKED | TEL + QA | none |
| AC-HU09-04-01 | HU-09-04 | source-open | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU09-04-02 | HU-09-04 | source-open | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU09-04-03 | HU-09-04 | source-open | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU09-04-04 | HU-09-04 | source-open | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU09-04-05 | HU-09-04 | source-open | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU09-04-06 | HU-09-04 | source-open | UNAVAILABLE | BLOCKED | TEL + SEC | none |
| AC-HU09-04-07 | HU-09-04 | source-open | HISTORICAL | BLOCKED | TEL + SEC | none |
| AC-HU09-04-08 | HU-09-04 | source-open | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU09-04-09 | HU-09-04 | source-open | UNKNOWN | BLOCKED | TEL + SEC | none |
| AC-HU09-04-10 | HU-09-04 | source-open | READ_ONLY | BLOCKED | TEL + SEC | none |
| AC-HU09-04-11 | HU-09-04 | source-open | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU09-04-12 | HU-09-04 | source-open | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU10-01-01 | HU-10-01 | query-recovery | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU10-01-02 | HU-10-01 | query-recovery | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU10-01-03 | HU-10-01 | query-recovery | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU10-01-04 | HU-10-01 | query-recovery | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU10-01-05 | HU-10-01 | query-recovery | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU10-01-06 | HU-10-01 | query-recovery | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU10-01-07 | HU-10-01 | query-recovery | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU10-01-08 | HU-10-01 | query-recovery | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU10-01-09 | HU-10-01 | query-recovery | POSITIVE | BLOCKED | TEL + SEC | none |
| AC-HU10-01-10 | HU-10-01 | query-recovery | HISTORICAL | BLOCKED | TEL + SEC | none |
| AC-HU10-01-11 | HU-10-01 | query-recovery | AUTHZ | BLOCKED | TEL + SEC | none |
| AC-HU10-01-12 | HU-10-01 | query-recovery | READ_ONLY | BLOCKED | TEL + SEC | none |
