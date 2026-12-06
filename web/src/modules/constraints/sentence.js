// A constraint rule in plain words. Mirrors ruleSentence in the server's constraints/evaluator.js
// so the editor can show the sentence while the rule is being typed.

/** What each rule kind needs: allowed target kinds and the unit of its limit (null = no limit). */
export const RULE_KINDS = {
  no_buy: { label: 'No buy', targets: ['security', 'sector', 'asset_class', 'security_type', 'issuer'], unit: null },
  no_sell: { label: 'No sell', targets: ['security', 'sector', 'asset_class', 'security_type', 'issuer'], unit: null },
  max_security_pct: { label: 'Maximum per security', targets: ['none', 'security'], unit: 'pct' },
  max_sector_pct: { label: 'Maximum per sector', targets: ['none', 'sector'], unit: 'pct' },
  max_asset_class_pct: { label: 'Maximum in an asset class', targets: ['asset_class'], unit: 'pct' },
  min_asset_class_pct: { label: 'Minimum in an asset class', targets: ['asset_class'], unit: 'pct' },
  max_issuer_pct: { label: 'Maximum per issuer', targets: ['none', 'issuer'], unit: 'pct' },
  max_positions: { label: 'Maximum number of positions', targets: ['none'], unit: 'count' },
  min_cash_pct: { label: 'Minimum cash (%)', targets: ['none'], unit: 'pct' },
  min_cash_amount: { label: 'Minimum cash (amount)', targets: ['none'], unit: 'amount' },
  freeze_quantity: { label: 'Frozen quantity', targets: ['security'], unit: 'count' },
  max_order_value: { label: 'Maximum order value', targets: ['none'], unit: 'amount' },
  max_order_pct: { label: 'Maximum order size (% of portfolio)', targets: ['none'], unit: 'pct' },
  max_security_type_pct: { label: 'Maximum in a security type', targets: ['security_type'], unit: 'pct' },
  min_security_pct: { label: 'Minimum in a security', targets: ['security'], unit: 'pct' },
  min_positions: { label: 'Minimum number of positions', targets: ['none'], unit: 'count' },
  max_cash_pct: { label: 'Maximum cash (%)', targets: ['none'], unit: 'pct' },
};

/** Kinds that only stop a trade: nothing is left in breach afterwards, so they have no period to cure one. */
export const TRADE_ONLY_KINDS = ['no_buy', 'no_sell', 'max_order_value', 'max_order_pct', 'freeze_quantity'];

export const SCOPES = [
  { value: 'firm', label: 'Every account', resource: null },
  { value: 'strategy', label: 'A strategy', resource: 'strategies' },
  { value: 'family_group', label: 'A family group', resource: 'family-groups' },
  { value: 'account', label: 'One account', resource: 'accounts' },
];

export const TARGETS = {
  none: { label: 'Any', resource: null },
  security: { label: 'A security', resource: 'securities' },
  sector: { label: 'A sector', resource: null },
  asset_class: { label: 'An asset class', resource: 'asset-classes' },
  security_type: { label: 'A security type', resource: 'security-types' },
  issuer: { label: 'An issuer', resource: 'issuers' },
};

export const UNIT_LABEL = { pct: 'percent', amount: 'amount', count: 'number' };

/** '10.000000' -> '10', '12.50' -> '12.5'. Works on the digits; no floats. */
export function trimNumber(value) {
  const text = String(value ?? '').trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return text;
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

/** Indian digit grouping on a decimal string: '1500000' -> '15,00,000'. */
export function groupDigits(value) {
  const text = trimNumber(value);
  const match = /^(-?)(\d+)(\.\d+)?$/.exec(text);
  if (!match) return text;
  const int = match[2];
  const head = int.length > 3 ? `${int.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${int.slice(-3)}` : int;
  return `${match[1]}${head}${match[3] || ''}`;
}

function targetPhrase(rule) {
  const t = rule.target_label || rule.target_text || 'the chosen target';
  switch (rule.target_kind) {
    case 'security': return t;
    case 'sector': return `securities in the ${t} sector`;
    case 'asset_class': return `securities in the asset class ${t}`;
    case 'security_type': return `securities of type ${t}`;
    case 'issuer': return `securities issued by ${t}`;
    default: return 'any security';
  }
}

/** "Accounts in Core Equity may hold at most 10% in any one security". Reads scope_label and target_label. */
export function ruleSentence(rule) {
  const scopeName = rule.scope_label || 'the chosen scope';
  const who = { firm: 'Every account', strategy: `Accounts in ${scopeName}`, family_group: `Accounts of ${scopeName}`, account: `Account ${scopeName}` }[rule.scope_kind] || 'Accounts';
  const blank = rule.limit_value === null || rule.limit_value === undefined || rule.limit_value === '';
  const l = blank ? '…' : trimNumber(rule.limit_value);
  const amount = blank ? '…' : groupDigits(rule.limit_value);
  const t = rule.target_label || rule.target_text;
  let text;
  switch (rule.kind) {
    case 'no_buy': text = `${who} may not buy ${targetPhrase(rule)}`; break;
    case 'no_sell': text = `${who} may not sell ${targetPhrase(rule)}`; break;
    case 'max_security_pct': text = `${who} may hold at most ${l}% in ${rule.target_kind === 'security' ? t || 'the chosen security' : 'any one security'}`; break;
    case 'max_sector_pct': text = `${who} may hold at most ${l}% in ${rule.target_kind === 'sector' ? `the ${t || 'chosen'} sector` : 'any one sector'}`; break;
    case 'max_issuer_pct': text = `${who} may hold at most ${l}% in securities of ${rule.target_kind === 'issuer' ? t || 'the chosen issuer' : 'any one issuer'}`; break;
    case 'max_asset_class_pct': text = `${who} may hold at most ${l}% in ${t || 'the chosen asset class'}`; break;
    case 'min_asset_class_pct': text = `${who} must hold at least ${l}% in ${t || 'the chosen asset class'}`; break;
    case 'max_positions': text = `${who} may hold at most ${l} positions`; break;
    case 'min_cash_pct': text = `${who} must keep at least ${l}% in cash`; break;
    case 'min_cash_amount': text = `${who} must keep at least ${amount} in cash`; break;
    case 'freeze_quantity': text = `${who} must keep ${l} units of ${t || 'the chosen security'}; they are frozen and may not be sold`; break;
    case 'max_order_value': text = `${who} may not place a single order above ${amount}`; break;
    default: return 'Choose what the rule limits to see it in words.';
  }
  return rule.severity === 'warning' ? `${text} (warning only)` : text;
}
