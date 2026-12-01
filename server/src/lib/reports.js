// Report registry. Any module can register reports; the reports module runs, exports and lists them.
//
// registerReport({
//   code: 'holdings',                     // unique, kebab-case
//   name: 'Holdings statement',
//   category: 'Appraisal',                // Appraisal | Accounting | Income and gains | Performance |
//                                         // Fixed income | Allocation | Management | Fees | Fund | Compliance | Operations
//   description: 'One line on what it shows',
//   coverage: true,                       // false for reports that are not about a set of accounts
//   params: [                             // same field format as CRUD resources (name, label, type, options, required, default)
//     { name: 'as_of', label: 'As of', type: 'date', required: true, default: 'processing_date' },
//   ],
//   roles: [],                            // optional: restrict to these roles (admin always allowed)
//   referenceData: true,                  // only with coverage: false. A report that is not about a set of accounts is
//                                         // refused (403) to users limited to some clients, unless it says here that it
//                                         // shows reference data only, or `selfScoped: true`: its run() limits what it
//                                         // returns to what `user` may see (lib/access.js) by itself.
//   async run(db, { accountIds, params, user, coverage }) {
//     return {
//       title: 'Holdings statement',
//       subtitle: 'As of 31 Mar 2025',    // optional
//       columns: [{ key: 'name', label: 'Security', type: 'text' }, { key: 'market_value', label: 'Market value', type: 'money' }],
//       rows: [...],                      // plain objects keyed by column key
//       totals: { market_value: '...' },  // optional, keyed by column key
//       sections: [                       // optional alternative to columns/rows for multi-table reports
//         { title: 'Equity', columns, rows, totals },
//       ],
//       notes: ['...'],                   // optional footnotes
//     };
//   },
// });
//
// Column types: text, date, integer, quantity, price, money, percent. Money and quantities are decimal strings.
// Date param defaults may be a literal date or one of: 'processing_date', 'month_start', 'fy_start', 'year_ago'.

const registry = new Map();

export function registerReport(def) {
  if (!def?.code || !def.name || typeof def.run !== 'function') throw new Error('A report needs code, name and run()');
  // Two modules using one code would silently replace each other's report; registering the same definition again is fine.
  const existing = registry.get(def.code);
  if (existing && existing.run !== def.run) throw new Error(`Duplicate report code "${def.code}" ("${existing.name}" and "${def.name}")`);
  registry.set(def.code, { coverage: true, params: [], category: 'Operations', ...def });
}

export const allReports = () => [...registry.values()].sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
export const getReport = (code) => registry.get(code);
