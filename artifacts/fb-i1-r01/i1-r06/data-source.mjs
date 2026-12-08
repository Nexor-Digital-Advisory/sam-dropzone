/**
 * FB-I1-R06 — frontera aislada Backend–DATA.
 *
 * Este módulo NO forma parte del servicio: es el banco de integración que
 * demuestra dónde encaja una fuente autorizada de DATA y dónde sigue sin haber
 * ninguna. No importa ni modifica el contrato, el pin ni los módulos del
 * gateway; consume `createStore` tal como se publica en `d56383e`.
 *
 * Lo que sí puede hacer hoy, verificado en este banco:
 *
 *   snapshot autorizado (trusted operator) ──► createStore → app → HTTP 200
 *
 * Lo que no puede hacer, y por eso el gate queda BLOCKED:
 *
 *   PostgreSQL OMS vivo ──► lector autorizado ──► (no existe)
 *
 * Contrato de la frontera, en una frase: DATA entrega un documento de snapshot
 * completo y procedente; Backend deriva `{ rows, provenance }` sin inventar
 * campos, sin recalcular procedencia y sin nombrar el ámbito desde la petición.
 */
import { readFileSync } from 'node:fs';

/** Valores fijados por el snapshot de DATA (`snapshot.schema.json`). */
const AUTHORIZATION_BOUNDARY = 'trusted operator snapshot; not database RLS or multiuser authentication';
const SOURCE = 'PostgreSQL OMS';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const fail = (code, detail) => {
  const error = new Error(`${code}: ${detail}`);
  error.code = code;
  return error;
};

/**
 * Invariantes que Backend necesita de DATA para poder publicar sin mentir.
 * No es el esquema completo (18 KB, `snapshot.schema.json`): es el subconjunto
 * que la frontera realmente consume. La validación completa pertenece al
 * adaptador Python de DATA, que no se ejecuta en este host.
 */
export function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') throw fail('not_object', 'snapshot is not an object');
  if (typeof snapshot.schema_version !== 'string') throw fail('schema_version', 'missing schema_version');
  if (snapshot.mode !== 'snapshot') throw fail('mode', `mode must be "snapshot", got ${JSON.stringify(snapshot.mode)}`);
  if (snapshot.read_only !== true) throw fail('read_only', 'snapshot must be read_only=true');
  if (snapshot.source !== SOURCE) throw fail('source', `source must be "${SOURCE}"`);
  if (snapshot.accepted_production !== false) {
    throw fail('accepted_production', 'a snapshot may not claim accepted_production=true');
  }
  if (snapshot.authorization_boundary !== AUTHORIZATION_BOUNDARY) {
    throw fail('authorization_boundary', 'unexpected authorization boundary');
  }
  if (typeof snapshot.captured_at !== 'string' || !DATE_TIME.test(snapshot.captured_at)) {
    throw fail('captured_at', 'captured_at must be an ISO date-time');
  }

  const scope = snapshot.scope ?? {};
  if (!UUID.test(String(scope.workspace_id ?? ''))) throw fail('scope.workspace_id', 'scope workspace is not a UUID');
  if (typeof scope.label !== 'string' || scope.label.length === 0 || scope.label.length > 120) {
    throw fail('scope.label', 'scope label must be 1..120 characters');
  }

  for (const resource of ['projects', 'tasks']) {
    if (!Array.isArray(snapshot[resource])) throw fail(resource, `${resource} must be an array`);
    const seen = new Set();
    for (const row of snapshot[resource]) {
      if (!UUID.test(String(row.id ?? ''))) throw fail(`${resource}.id`, 'row id is not a UUID');
      if (seen.has(row.id)) throw fail(`${resource}.id`, `duplicate id ${row.id}`);
      seen.add(row.id);
      if (row.workspace_id !== scope.workspace_id) {
        throw fail(`${resource}.workspace_id`, 'row workspace differs from the declared scope');
      }
      if (typeof row.updated_at !== 'string' || !DATE_TIME.test(row.updated_at)) {
        throw fail(`${resource}.updated_at`, 'row updated_at must be an ISO date-time');
      }
    }
  }
  return snapshot;
}

/**
 * Proyección de procedencia. Todos los campos son los que el snapshot declara;
 * ninguno se aproxima. `observed_at` es `captured_at`: la observación ocurrió
 * cuando DATA capturó el snapshot, no cuando Backend compone la respuesta.
 */
export function provenanceOf(snapshot) {
  return {
    source: 'postgresql:oms',
    contract_version: 'portal.v1',
    mode: 'snapshot',
    authorization: 'trusted_operator_projection',
    scope: { label: snapshot.scope.label, workspace_id: snapshot.scope.workspace_id },
    observed_at: snapshot.captured_at,
    read_only: true,
  };
}

/**
 * Ausencias declaradas entre el snapshot de DATA y `portal.v1`.
 *
 * `snapshot.schema.json` define `$defs.project` con 9 campos; `portal.v1` exige
 * 12 en `$defs.project`. Tres no tienen origen en el snapshot y se emiten con
 * el valor que el contrato permite para ausencia, nunca con un valor inventado:
 *
 *   portfolio_id      → null   (DATA no publica portafolios)
 *   objective         → ""     (DATA no publica objetivo; el contrato lo admite vacío)
 *   owner_principal_id→ null   (DATA publica `owner_label`, no el principal)
 *
 * Es la brecha de contrato que DATA debe cerrar o el contrato debe aceptar;
 * este banco solo la hace visible y reproducible.
 */
export const DECLARED_ABSENCES = Object.freeze({
  portfolio_id: null,
  objective: '',
  owner_principal_id: null,
});

/** Filas del snapshot en la forma exacta que el contrato del portal exige. */
export function mapRows(snapshot) {
  const projects = snapshot.projects.map((row) => {
    if (typeof row.code !== 'string' || row.code.length === 0) {
      throw fail('project_code_empty', 'portal.v1 requires a non-empty project code; the snapshot allows empty');
    }
    return {
      ...row,
      portfolio_id: DECLARED_ABSENCES.portfolio_id,
      objective: DECLARED_ABSENCES.objective,
      owner_principal_id: DECLARED_ABSENCES.owner_principal_id,
    };
  });
  return { projects, tasks: snapshot.tasks.map((row) => ({ ...row })) };
}

/** Entrada exacta que `createStore({ rows, provenance })` acepta. */
export function toStoreInput(snapshot) {
  validateSnapshot(snapshot);
  return { rows: mapRows(snapshot), provenance: provenanceOf(snapshot) };
}

export function loadSnapshotFile(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (cause) {
    throw fail('snapshot_unreadable', `cannot read ${path}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw fail('snapshot_unparsable', 'snapshot is not valid JSON');
  }
  return validateSnapshot(parsed);
}

/**
 * Lector autorizado de OMS: el gate de I1-R06.
 *
 * No se simula. Si existiera, devolvería lo mismo que `toStoreInput` pero desde
 * una conexión con ámbito aplicado por el servidor de datos, y la procedencia
 * sería `mode: "live"`. Mientras no exista, cualquier intento falla aquí y no
 * más adelante, para que el bloqueo se vea en el punto exacto.
 */
export function createAuthorizedDataSource() {
  throw fail(
    'authorized_reader_absent',
    'no authorized OMS reader is configured; see G-20..G-38 in docs/handoffs/FB-RECON-BE-01.md',
  );
}
