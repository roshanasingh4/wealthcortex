// Template handlers. A handler is a plain object:
//
//   {
//     code: 'prices',
//     target: 'price',                       // price | benchmark_value | transaction | master | corporate_action | statement
//     columns: [{ key, label, type, required, aliases, example, lookup?, options?, help?, default?, positive? }],
//     postable: true,                        // false for statements, which are compared and never posted
//     requiresApproval: true,                // default when import_template.options has no requires_approval
//     async available(db) {},                // optional: return a sentence when the template cannot be used
//     async prepare(ctx, rows) {},           // optional: bulk-load whatever validateRow needs
//     validateRow(ctx, row) {},              // returns [{ path, message }] (may be async); row = { row_no, raw, parsed }
//     async validateBatch(ctx, rows) {},     // optional: checks across rows; push onto row.errors
//     sortRows(rows) {},                     // optional: posting order (default: file order)
//     async preparePost(ctx, rows) {},       // optional
//     async postRow(ctx, row) {},            // returns { status: 'posted' | 'skipped', created_ref?, message? }
//     async undoRow(ctx, row) {},            // reverse what postRow did; throw to refuse
//     undoOrder(rows) {},                    // optional: order in which rows are undone (default: reverse of file order)
//     async undoBatch(ctx, rows) {},         // optional, instead of undoRow: undo every row at once; return [{ row_no, message }] for rows that cannot be undone
//   }
//
// Column types: text, date, number, integer, boolean, select (with `options`), code (with `lookup`,
// a name from lookups.js). A code column fills `parsed[key]` with the text and `parsed[key + '_id']`
// with the id it resolved to. `ctx.record(lookup, text)` gives the whole record, but only while
// validating: posting reads row.parsed alone, so anything postRow needs must be put there.

const registry = new Map();

export function registerTemplate(handler) {
  if (!handler?.code || !Array.isArray(handler.columns)) throw new Error('An import template needs a code and columns');
  registry.set(handler.code, { postable: true, requiresApproval: true, ...handler });
  return handler;
}

export const getTemplate = (code) => registry.get(code) || null;
export const allTemplates = () => [...registry.values()];

/** Column definition with defaults filled in. */
export const col = (key, label, type = 'text', extra = {}) => ({ key, label, type, required: false, aliases: [], example: '', ...extra });
export const req = (key, label, type = 'text', extra = {}) => col(key, label, type, { ...extra, required: true });

/** What the API and the import_template table show for a column. */
export const publicColumn = ({ key, label, type, required, aliases, example, options, help }) => ({
  key, label, type, required: !!required, aliases: aliases || [], example: example ?? '',
  ...(options ? { options: options.map((o) => (typeof o === 'object' ? o.value : o)) } : {}),
  ...(help ? { help } : {}),
});
