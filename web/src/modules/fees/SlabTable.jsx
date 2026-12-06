import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CircleCheck, Plus, Trash2, TriangleAlert } from 'lucide-react';
import { api } from '../../lib/api.js';
import { formatMoney } from '../../lib/format.js';
import { Button, Field, IconButton, NumberInput, RefPicker } from '../../ui';
import { workedExample } from './feeMath.js';
import { rupees } from './util.js';
import './fees-templates.css';

const HEADINGS = {
  management: { from: 'From value', to: 'To value', rate: 'Rate % a year' },
  performance: { from: 'From excess return %', to: 'To excess return %', rate: 'Share of gain %' },
  entry_load: { from: 'From deposit', to: 'To deposit', rate: 'Load %' },
  exit_load: { from: 'Held from (days)', to: 'Held to (days)', rate: 'Load %' },
};

export const blankSlab = (component) => ({ component, asset_class_id: null, asset_class_name: null, from_value: '', to_value: '', rate_pct: '', distributor_share_pct: '' });

/**
 * Editable slab rows of one fee component.
 * `slabs` is the template's whole slab list; this table shows and edits the rows of `component`
 * and reports changes through onChange(nextWholeList). `problems` come from feeMath.slabProblems.
 */
export function SlabTable({ component, slabs, onChange, problems = [], byAssetClass = false, disabled = false, addLabel = 'Add slab' }) {
  const head = HEADINGS[component];
  const rows = slabs.map((slab, index) => ({ slab, index })).filter((r) => r.slab.component === component);
  const set = (index, patch) => onChange(slabs.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  const remove = (index) => onChange(slabs.filter((_, i) => i !== index));
  const add = () => {
    const last = rows[rows.length - 1]?.slab;
    onChange([...slabs, { ...blankSlab(component), from_value: last?.to_value || (rows.length ? '' : '0'), asset_class_id: last?.asset_class_id ?? null, asset_class_name: last?.asset_class_name ?? null }]);
  };
  const errorOf = (index, field) => problems.find((p) => p.index === index && p.field === field)?.message;
  const numberOf = (index) => rows.findIndex((r) => r.index === index) + 1;
  const cell = (index, field, label, slab, extra = {}) => (
    <td>
      <NumberInput aria-label={`${label}, slab ${numberOf(index)}`} allowNegative={false} value={slab[field] ?? ''} disabled={disabled}
        onChange={(v) => set(index, { [field]: v })} invalid={Boolean(errorOf(index, field))} {...extra} />
      {errorOf(index, field) ? <p className="fees-slabs__error" role="alert">{errorOf(index, field)}</p> : null}
    </td>
  );
  return (
    <div className={`fees-slabs${rows.length ? '' : ' fees-slabs--empty'}`}>
      <div className="fees-slabs__scroll">
        <table className={`fees-slabs__table${byAssetClass ? ' fees-slabs__table--classes' : ''}`}>
          <thead>
            <tr>
              {byAssetClass ? <th scope="col">Asset class</th> : null}
              <th scope="col" className="fees-slabs__num">{head.from}</th>
              <th scope="col" className="fees-slabs__num">{head.to}</th>
              <th scope="col" className="fees-slabs__num">{head.rate}</th>
              <th scope="col" className="fees-slabs__num">Distributor share %</th>
              <th scope="col" className="fees-slabs__actions"><span className="visually-hidden">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td className="fees-slabs__empty" colSpan={byAssetClass ? 6 : 5}>No slabs. Add one to charge this fee.</td></tr>
            ) : rows.map(({ slab, index }) => (
              <tr key={index}>
                {byAssetClass ? (
                  <td className="fees-slabs__class">
                    <RefPicker resource="asset-classes" aria-label={`Asset class, slab ${numberOf(index)}`} value={slab.asset_class_id} label={slab.asset_class_name ?? undefined} disabled={disabled}
                      onChange={(id, option) => set(index, { asset_class_id: id, asset_class_name: option?.label ?? null })} />
                  </td>
                ) : null}
                {cell(index, 'from_value', head.from, slab)}
                {cell(index, 'to_value', head.to, slab, { placeholder: 'No limit' })}
                {cell(index, 'rate_pct', head.rate, slab)}
                {cell(index, 'distributor_share_pct', 'Distributor share %', slab, { placeholder: 'Account default' })}
                <td className="fees-slabs__actions">
                  {disabled ? null : <IconButton icon={Trash2} size="sm" label={`Remove slab ${numberOf(index)}`} onClick={() => remove(index)} />}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {disabled ? null : (
        <div className="fees-slabs__foot">
          <Button variant="ghost" size="sm" icon={Plus} onClick={add}>{addLabel}</Button>
        </div>
      )}
    </div>
  );
}

function useDebounced(value, ms) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

/** Whether the (debounced, serialised) example can be worked out by the server: at least one slab, every rate a number. */
function askable(key) {
  try {
    const { slabs } = JSON.parse(key);
    return Array.isArray(slabs) && slabs.length > 0 && slabs.every((s) => /^\d+(\.\d+)?$/.test(String(s.rate_pct ?? '').trim()));
  } catch {
    return false;
  }
}

/**
 * "On ₹5,00,00,000 for 91 days this charges ₹…": worked out in the browser as the user types
 * (feeMath mirrors the server rules) and then checked against POST /api/fees/example.
 */
export function WorkedExample({ template, slabs, valid = true, debounceMs = 500 }) {
  const [basis, setBasis] = useState('50000000');
  const [days, setDays] = useState('91');
  const input = {
    basis, days: Number(days), slab_mode: template.slab_mode, day_basis: template.day_basis, min_annual: template.min_annual, max_annual: template.max_annual || null, fixed_annual: template.fixed_annual,
    tax_rate_pct: template.tax_rate_pct, slabs: slabs.filter((s) => s.component === 'management').map(({ component, asset_class_id, from_value, to_value, rate_pct }) => ({ component, asset_class_id, from_value, to_value, rate_pct })),
  };
  const local = valid ? workedExample(input) : null;
  const key = useDebounced(JSON.stringify(input), debounceMs);
  const server = useQuery({
    queryKey: ['fees', 'example', key],
    queryFn: () => api.post('/fees/example', JSON.parse(key)),
    // Not while a rate is still blank or half typed: the server would only answer 400. Judged on
    // the debounced values, which are the ones that are sent.
    enabled: Boolean(local) && askable(key),
    retry: false,
    staleTime: 60000,
  });
  const settled = key === JSON.stringify(input) && server.data;
  const agrees = settled && local && server.data.subtotal === local.subtotal && server.data.tax === local.tax;
  const assetClassOnly = template.rate_level === 'asset_class';
  return (
    <div className="fees-example" aria-live="polite">
      <div className="fees-example__inputs">
        <Field label="Example portfolio value"><NumberInput allowNegative={false} value={basis} onChange={setBasis} /></Field>
        <Field label="Days in the period"><NumberInput integer allowNegative={false} value={days} onChange={setDays} /></Field>
      </div>
      {local ? (
        <>
          <p className="fees-example__sentence">
            On {rupees(basis)} for {days} days this charges <strong>{rupees(local.subtotal)}</strong> plus GST of {rupees(local.tax)}: <strong>{rupees(local.total)}</strong> in all.
          </p>
          <dl className="fees-example__parts">
            <div><dt>Slab fee</dt><dd>{formatMoney(local.fee)}</dd></div>
            {local.top_up !== '0.00' ? <div><dt>Top-up to the minimum</dt><dd>{formatMoney(local.top_up)}</dd></div> : null}
            {local.reduction !== '0.00' ? <div><dt>Reduction to the maximum</dt><dd>{formatMoney(`-${local.reduction}`)}</dd></div> : null}
            {local.fixed !== '0.00' ? <div><dt>Fixed charge</dt><dd>{formatMoney(local.fixed)}</dd></div> : null}
            <div><dt>GST</dt><dd>{formatMoney(local.tax)}</dd></div>
            <div className="fees-example__total"><dt>Total</dt><dd>{formatMoney(local.total)}</dd></div>
          </dl>
          <p className="fees-example__note">
            {String(template.day_basis) === 'actual'
              ? 'Fee for a year on the value, times days, divided by the days in the year (365 in this example; 366 in a leap year).'
              : 'Fee for a year on the value, times days, divided by 365.'}
            {assetClassOnly ? ' Uses the slabs without an asset class.' : ''}
          </p>
          {settled ? (
            <p className={`fees-example__check${agrees ? '' : ' fees-example__check--differs'}`}>
              {agrees ? <CircleCheck size={14} strokeWidth={1.75} aria-hidden="true" /> : <TriangleAlert size={14} strokeWidth={1.75} aria-hidden="true" />}
              <span>{agrees ? 'Checked against the server calculation.' : `The server works this out as ${formatMoney(server.data.subtotal)} plus tax ${formatMoney(server.data.tax)}; the server figure is the one billed.`}</span>
            </p>
          ) : null}
        </>
      ) : (
        <p className="fees-example__note">{valid ? 'Enter a value and between 1 and 365 days to see what this template charges.' : 'Fix the slabs above to see what this template charges.'}</p>
      )}
    </div>
  );
}
