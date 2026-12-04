// Pure helpers for the PV1-UI-05 work-items table. DOM-free so they are testable offline.

export const WORK_ITEM_PAGE_SIZE = 5;

export function pageWorkItems(rows, visible = WORK_ITEM_PAGE_SIZE) {
  const count = Number.isInteger(visible) ? Math.max(0, Math.min(visible, rows.length)) : 0;
  return { rows: rows.slice(0, count), remaining: rows.length - count, total: rows.length };
}

export function isOverdue(targetAt, now = Date.now()) {
  if (!targetAt) return false;
  const time = Date.parse(targetAt);
  return Number.isFinite(time) && time < now;
}

export function ownerText(owner) {
  return owner ?? "Unknown — no owner recorded";
}
