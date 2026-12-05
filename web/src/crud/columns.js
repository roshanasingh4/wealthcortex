// Which columns a generic list shows, in what order, and how the user's own choice is kept.
// Pure functions (tested in columns.test.js) plus two small hooks.
import { useCallback, useEffect, useState } from 'react';
import { isSensitive } from './sensitive.jsx';

export const APPROVAL_KEY = 'approval_status';

const IDENTIFIER = /^(code|name|short_name|symbol|ticker|isin)$/;
const STATUS = /(^|_)(status|state|stage)$|^active$/;
const TYPE_PRIORITY = { ref: 50, date: 55, decimal: 57, select: 60, integer: 65, text: 70, boolean: 80 };
const TYPE_WIDTH = { ref: 180, date: 116, select: 140, decimal: 124, integer: 110, text: 180, boolean: 84 };

/** Columns with a priority at or under this lead the row (the record's name and its codes). */
export const LEAD_PRIORITY = 20;
/** The room the row menu takes at the right of the table. */
const ACTIONS_WIDTH = 56;
/** However narrow the table, it keeps this many columns (the record's name is no use alone). */
const MIN_COLUMNS = 3;

/**
 * How early a field is kept when the list has more columns than fit: lower is kept first.
 * `priority` on the field (resource metadata) says so outright; otherwise the label field is 10,
 * codes and names 20, a status 30, required fields 40, then by type (reference 50, date 55,
 * amount 57, choice 60, whole number 65, text 70, yes/no 80), and masked values last (90).
 */
export function fieldPriority(field, resource) {
  const given = Number(field.priority);
  if (field.priority !== null && field.priority !== undefined && field.priority !== '' && Number.isFinite(given)) return given;
  if (resource && field.name === resource.labelField) return 10;
  if (IDENTIFIER.test(field.name)) return 20;
  if (STATUS.test(field.name)) return 30;
  if (isSensitive(field)) return 90;
  if (field.required) return 40;
  return TYPE_PRIORITY[field.type] ?? 70;
}

/** Roughly how wide the column is drawn, in px, for working out how many fit: its values, or its heading if that is longer. */
export function fieldWidth(field, resource) {
  // 12px heading text, the cell's padding and the sort arrow.
  const heading = String(field.label || field.name).length * 7 + 44;
  let values = TYPE_WIDTH[field.type] ?? 160;
  if (isSensitive(field)) values = 170;
  else if (resource && field.name === resource.labelField && field.type === 'text') values = 220;
  else if (field.type === 'text' && /^(code|isin|symbol|ticker|tax_id|pan|ifsc|swift|lei)$/.test(field.name)) values = 120;
  return Math.max(values, heading);
}

/**
 * One entry per column a list can show: { key, label, priority, width }, in the order a list
 * shows them by default: the name and codes first, then the rest as the resource lists them,
 * and the approval status last.
 */
export function columnItems(resource, listFields) {
  if (!resource) return [];
  const items = listFields.map((field) => ({ key: field.name, label: field.label || field.name, priority: fieldPriority(field, resource), width: fieldWidth(field, resource) }));
  const lead = items.filter((item) => item.priority <= LEAD_PRIORITY);
  const rest = items.filter((item) => item.priority > LEAD_PRIORITY);
  const out = [...lead, ...rest];
  if (resource.approval) out.push({ key: APPROVAL_KEY, label: 'Approval', priority: 30, width: 130 });
  return out;
}

/** The keys that fit in `available` px, taken in priority order (ties: the default order). */
export function fitColumns(items, available) {
  const ranked = items.map((item, index) => ({ item, index })).sort((a, b) => a.item.priority - b.item.priority || a.index - b.index);
  const room = Number.isFinite(available) && available > 0 ? available - ACTIONS_WIDTH : Infinity;
  const keep = new Set();
  let used = 0;
  for (const { item } of ranked) {
    if (keep.size >= MIN_COLUMNS && used + item.width > room) break;
    keep.add(item.key);
    used += item.width;
  }
  return keep;
}

/**
 * The columns to draw. Without a choice of the user's (`prefs` null) it is the default order
 * cut down to what fits. With one it is exactly what they chose, however wide: fields added
 * to the resource since then go to the end, hidden, and fields that no longer exist are dropped.
 * Returns { order: [key], visible: Set<key>, custom, overflowing }.
 */
export function resolveColumns(items, prefs, available) {
  const known = new Set(items.map((item) => item.key));
  const chosen = prefs && Array.isArray(prefs.visible) ? prefs.visible.filter((key) => known.has(key)) : [];
  if (!chosen.length) return { order: items.map((item) => item.key), visible: fitColumns(items, available), custom: false, overflowing: false };
  const saved = (Array.isArray(prefs.order) ? prefs.order : []).filter((key) => known.has(key));
  const order = [...new Set([...saved, ...items.map((item) => item.key)])];
  const visible = new Set(chosen);
  const width = items.filter((item) => visible.has(item.key)).reduce((sum, item) => sum + item.width, ACTIONS_WIDTH);
  return { order, visible, custom: true, overflowing: Number.isFinite(available) && available > 0 && width > available };
}

/** `order` with the key moved one place up (-1) or down (+1). */
export function moveKey(order, key, delta) {
  const from = order.indexOf(key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= order.length) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(to, 0, key);
  return next;
}

const storageKey = (resource, userId) => `wc_columns:${userId ?? 'anon'}:${resource}`;

/** The saved choice for this resource and user, or null. Never throws (private windows, blocked storage, old data). */
export function readColumnPrefs(resource, userId) {
  try {
    const raw = window.localStorage.getItem(storageKey(resource, userId));
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.visible) || !Array.isArray(data.order)) return null;
    return { order: data.order.filter((key) => typeof key === 'string'), visible: data.visible.filter((key) => typeof key === 'string') };
  } catch {
    return null;
  }
}

/** Saves the choice, or forgets it when `prefs` is null. */
export function writeColumnPrefs(resource, userId, prefs) {
  try {
    if (prefs) window.localStorage.setItem(storageKey(resource, userId), JSON.stringify({ order: prefs.order, visible: prefs.visible }));
    else window.localStorage.removeItem(storageKey(resource, userId));
  } catch {
    // The choice still holds for this visit; it is just not remembered.
  }
}

/** [prefs, setPrefs] for one resource and user, kept in localStorage. `setPrefs(null)` goes back to the default. */
export function useColumnPrefs(resource, userId) {
  const [state, setState] = useState(() => ({ resource, userId, prefs: readColumnPrefs(resource, userId) }));
  // Another resource (the same screen serves them all) or another user: read that one's choice.
  const current = state.resource === resource && state.userId === userId ? state : { resource, userId, prefs: readColumnPrefs(resource, userId) };
  if (current !== state) setState(current);
  const setPrefs = useCallback(
    (prefs) => {
      writeColumnPrefs(resource, userId, prefs);
      setState({ resource, userId, prefs });
    },
    [resource, userId],
  );
  return [current.prefs, setPrefs];
}

/** Sidebar and page padding, for the moment before the table has been measured. */
const CHROME = 288;

/**
 * [ref, width]: the width in px of the element the ref is put on, kept up to date as the
 * window or the sidebar changes. Before it is measured (and where nothing is laid out, as in
 * tests) it is the window's width less the sidebar and the page padding.
 */
export function useAvailableWidth() {
  const [element, setElement] = useState(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!element) return undefined;
    // In steps of 24px, so that dragging the window does not redraw the table on every pixel.
    const measure = () => setWidth(Math.floor(element.clientWidth / 24) * 24);
    measure();
    if (typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  const fallback = typeof window === 'undefined' ? 1152 : Math.max(320, window.innerWidth - (window.innerWidth >= 900 ? CHROME : 32));
  return [setElement, width > 0 ? width : fallback];
}
