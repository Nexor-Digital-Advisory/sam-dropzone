import { createHash } from 'node:crypto';

/** Deterministic UUID for double data only.
 * The UI fixture uses human-readable ids (PRJ-001); the published contract
 * requires UUIDs. This derives a stable UUIDv5-shaped id from the fixture id
 * so doubles are reproducible without pretending the value came from OMS.
 */
export function stableUuid(namespace, value) {
  const hex = createHash('sha256').update(`${namespace}:${value}`, 'utf8').digest('hex').slice(0, 32).split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}
