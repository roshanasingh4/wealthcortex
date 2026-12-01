// Test factories for constraint rules (direct inserts; approved and active).
import { insert, query } from '../../db.js';

export const makeRule = (o = {}) => insert({ query }, 'constraint_rule', { scope_kind: 'firm', kind: 'max_security_pct', target_kind: 'none', limit_value: '10', limit_unit: 'pct', ...o });
