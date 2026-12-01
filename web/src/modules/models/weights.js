// Exact arithmetic on weight strings (no floats), for the running total in the model editor.

const SCALE = 6;
const VALID = /^\d+(\.\d+)?$/;

function toScaled(value) {
  const text = String(value ?? '').trim();
  if (!VALID.test(text)) return 0n;
  const [int, frac = ''] = text.split('.');
  return BigInt(int + frac.padEnd(SCALE, '0').slice(0, SCALE));
}

function fromScaled(scaled) {
  const negative = scaled < 0n;
  const digits = (negative ? -scaled : scaled).toString().padStart(SCALE + 1, '0');
  const frac = digits.slice(-SCALE).replace(/0+$/, '');
  return `${negative ? '-' : ''}${digits.slice(0, -SCALE)}${frac ? `.${frac}` : ''}`;
}

/** '40.000000' -> '40'. Leaves anything that is not a plain number alone. */
export function trimWeight(value) {
  const text = String(value ?? '').trim();
  return VALID.test(text) ? fromScaled(toScaled(text)) : text;
}

/** Sum of the weights as a string: sumWeights([{ weight_pct: '33.3333' }, { weight_pct: '66.6667' }]) -> '100'. */
export function sumWeights(lines) {
  return fromScaled((lines || []).reduce((total, line) => total + toScaled(line.weight_pct), 0n));
}

/**
 * Where a version's weights stand against 100%.
 * @returns { total, ok, message } - message says how far off the total is, in plain words
 */
export function totalState(lines) {
  const total = (lines || []).reduce((sum, line) => sum + toScaled(line.weight_pct), 0n);
  const hundred = 100n * 10n ** BigInt(SCALE);
  const text = fromScaled(total);
  if (total === hundred) return { total: text, ok: true, message: 'Weights total 100%' };
  if (total < hundred) return { total: text, ok: false, message: `Weights total ${text}%: ${fromScaled(hundred - total)}% short of 100%` };
  return { total: text, ok: false, message: `Weights total ${text}%: ${fromScaled(total - hundred)}% over 100%` };
}

/** Problems in one version's lines that the server would reject, as a list of sentences (empty when fine). */
export function lineProblems(lines) {
  const problems = [];
  const seen = new Set();
  (lines || []).forEach((line, index) => {
    const n = index + 1;
    if (line.line_kind === 'cash') return;
    const key = line.line_kind === 'asset_class' ? `c${line.asset_class_id}` : line.line_kind === 'sector' ? `x${String(line.sector || '').trim().toLowerCase()}` : `s${line.security_id}`;
    const chosen = line.line_kind === 'asset_class' ? line.asset_class_id : line.line_kind === 'sector' ? String(line.sector || '').trim() : line.security_id;
    if (!chosen) problems.push(`Line ${n}: choose ${line.line_kind === 'asset_class' ? 'an asset class' : line.line_kind === 'sector' ? 'a sector' : 'a security'}`);
    else if (seen.has(key)) problems.push(`Line ${n}: already in this version`);
    seen.add(key);
    if (!VALID.test(String(line.weight_pct ?? '').trim())) problems.push(`Line ${n}: enter a weight`);
    const w = toScaled(line.weight_pct);
    if (VALID.test(String(line.min_pct ?? '').trim()) && toScaled(line.min_pct) > w) problems.push(`Line ${n}: the minimum is above the weight`);
    if (VALID.test(String(line.max_pct ?? '').trim()) && toScaled(line.max_pct) < w) problems.push(`Line ${n}: the maximum is below the weight`);
  });
  return problems;
}

/** a - b on decimal strings, exactly: diffDecimals('10', '5.5') -> '4.5'. Used for the cash drift. */
export function diffDecimals(a, b) {
  const parse = (value) => {
    const text = String(value ?? '').trim();
    return text.startsWith('-') ? -toScaled(text.slice(1)) : toScaled(text);
  };
  return fromScaled(parse(a) - parse(b));
}
