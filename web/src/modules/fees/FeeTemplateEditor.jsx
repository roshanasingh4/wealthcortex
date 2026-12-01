import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useApproval } from '../../crud/useApproval.jsx';
import {
  Button, Checkbox, DateInput, ErrorState, Field, FormGrid, LinkButton, NumberInput, PageHeader, RefPicker, Select, Spinner, Textarea, TextInput, useToast,
} from '../../ui';
import { slabProblems } from './feeMath.js';
import { SlabTable, WorkedExample } from './SlabTable.jsx';
import { describeTerms, FREQUENCIES, trimNumber, VALUATION_BASES } from './util.js';
import './fees.css';

const NEW_TEMPLATE = {
  name: '', description: '', valid_from: '', valuation_basis: 'average_daily', rate_level: 'portfolio', frequency: 'quarterly', charge_at: 'end',
  slab_mode: 'stepped', min_annual: '0', fixed_annual: '0', tax_rate_pct: '18', day_basis: '365', active: true,
};
const NEW_TERMS = {
  hurdle_rate_pct: '0', hurdle_type: 'none', benchmark_id: null, benchmark_name: null, high_water_mark: true, hwm_reset: 'on_charge', charge_frequency: 'annual',
  catch_up: false, before_expenses: false, first_charge_after_months: '0', partial_withdrawal: 'crystallize_proportionally',
};
const TEMPLATE_KEYS = Object.keys(NEW_TEMPLATE);
const TERM_KEYS = ['hurdle_rate_pct', 'hurdle_type', 'benchmark_id', 'high_water_mark', 'hwm_reset', 'charge_frequency', 'catch_up', 'before_expenses', 'first_charge_after_months', 'partial_withdrawal'];

function fromServer(t) {
  return {
    template: { ...Object.fromEntries(TEMPLATE_KEYS.map((k) => [k, t[k] ?? NEW_TEMPLATE[k]])), valid_from: t.valid_from === '1900-01-01' ? '' : t.valid_from,
      min_annual: trimNumber(t.min_annual), fixed_annual: trimNumber(t.fixed_annual), tax_rate_pct: trimNumber(t.tax_rate_pct), description: t.description ?? '' },
    slabs: (t.slabs ?? []).map((s) => ({
      component: s.component, asset_class_id: s.asset_class_id, asset_class_name: s.asset_class_name ?? null, from_value: trimNumber(s.from_value),
      to_value: trimNumber(s.to_value), rate_pct: trimNumber(s.rate_pct), distributor_share_pct: trimNumber(s.distributor_share_pct),
    })),
    terms: t.performance_terms ? { ...Object.fromEntries(TERM_KEYS.map((k) => [k, t.performance_terms[k]])), hurdle_rate_pct: trimNumber(t.performance_terms.hurdle_rate_pct),
      first_charge_after_months: String(t.performance_terms.first_charge_after_months ?? 0), benchmark_name: t.performance_terms.benchmark_name ?? null } : null,
  };
}

function toServer({ template, slabs, terms }) {
  return {
    ...template,
    valid_from: template.valid_from || '1900-01-01',
    min_annual: template.min_annual || '0', fixed_annual: template.fixed_annual || '0', tax_rate_pct: template.tax_rate_pct || '0',
    slabs: slabs.filter((s) => terms || s.component !== 'performance').map((s) => ({
      component: s.component, asset_class_id: template.rate_level === 'asset_class' && s.component === 'management' ? s.asset_class_id : null,
      from_value: s.from_value || '0', to_value: s.to_value || null, rate_pct: s.rate_pct, distributor_share_pct: s.distributor_share_pct || null,
    })),
    performance_terms: terms ? { ...Object.fromEntries(TERM_KEYS.map((k) => [k, terms[k]])), hurdle_rate_pct: terms.hurdle_rate_pct || '0', first_charge_after_months: Number(terms.first_charge_after_months) || 0 } : null,
  };
}

export function FeeTemplateEditor() {
  const { id } = useParams();
  const isNew = !id;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { user } = useAuth();
  const canWrite = hasRole(user, 'admin', 'operations');
  const [form, setForm] = useState({ template: NEW_TEMPLATE, slabs: [{ component: 'management', asset_class_id: null, asset_class_name: null, from_value: '0', to_value: '', rate_pct: '', distributor_share_pct: '' }], terms: null });
  const [errors, setErrors] = useState({});
  const [showProblems, setShowProblems] = useState(false);

  const loaded = useQuery({ queryKey: ['fees', 'template', id], queryFn: () => api.get(`/fees/templates/${id}`), enabled: !isNew });
  useEffect(() => {
    if (loaded.data) setForm(fromServer(loaded.data));
  }, [loaded.data]);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['fees', 'templates'] });
    queryClient.invalidateQueries({ queryKey: ['fees', 'template', id] });
  };
  const approval = useApproval({ resource: 'fee-templates', row: loaded.data ?? null, label: 'Fee template', onDone: refresh });

  const { template, slabs, terms } = form;
  const setTemplate = (patch) => setForm((f) => ({ ...f, template: { ...f.template, ...patch } }));
  const setSlabs = (next) => setForm((f) => ({ ...f, slabs: next }));
  const setTerms = (patch) => setForm((f) => ({ ...f, terms: { ...f.terms, ...patch } }));
  const problems = slabProblems(slabs.filter((s) => terms || s.component !== 'performance').map((s) => ({ ...s, asset_class_id: template.rate_level === 'asset_class' && s.component === 'management' ? s.asset_class_id : null })));
  // Problem indexes refer to the filtered list; map them back to the full list for the tables.
  const kept = slabs.map((s, index) => ({ s, index })).filter(({ s }) => terms || s.component !== 'performance');
  const tableProblems = problems.map((p) => ({ ...p, index: kept[p.index].index }));
  const visibleProblems = showProblems ? tableProblems : tableProblems.filter((p) => p.message.startsWith('Overlaps') || p.message.startsWith('Must be more') || p.message.startsWith('Only the last'));

  const save = useMutation({
    mutationFn: (body) => (isNew ? api.post('/fees/templates', body) : api.put(`/fees/templates/${id}`, body)),
    onSuccess: (saved) => {
      toast.success('Fee template saved');
      setErrors({});
      refresh();
      if (isNew) navigate(`/fees/templates/${saved.id}`, { replace: true });
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });
  const copy = useMutation({
    mutationFn: () => api.post(`/fees/templates/${id}/clone`, {}),
    onSuccess: (created) => {
      toast.success('Fee template copied');
      refresh();
      navigate(`/fees/templates/${created.id}`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const submit = (event) => {
    event.preventDefault();
    setShowProblems(true);
    if (!template.name.trim()) {
      setErrors({ name: 'Give the template a name' });
      toast.error('Give the template a name');
      return;
    }
    if (problems.length) {
      toast.error('Fix the slabs marked in the tables before saving');
      return;
    }
    save.mutate(toServer(form));
  };

  if (!isNew && loaded.isPending) return <Spinner label="Loading fee template" />;
  if (!isNew && loaded.error) return <ErrorState error={loaded.error} onRetry={loaded.refetch} />;

  const advance = template.charge_at === 'begin';
  const managementValid = !tableProblems.some((p) => slabs[p.index]?.component === 'management');
  return (
    <form onSubmit={submit} noValidate>
      <PageHeader
        title={isNew ? 'New fee template' : template.name || 'Fee template'}
        description={isNew ? 'A new template is pending until a checker approves it.' : `Used by ${loaded.data.account_count} account${loaded.data.account_count === 1 ? '' : 's'}. Saving a change sends it back for approval.`}
        back={{ to: '/fees/templates', label: 'fee templates' }}
        status={approval.badge}
        actions={(
          <>
            {approval.actions}
            {!isNew && canWrite ? <Button onClick={() => copy.mutate()} busy={copy.isPending}>Copy template</Button> : null}
            {canWrite ? <Button type="submit" variant="primary" busy={save.isPending}>Save fee template</Button> : null}
          </>
        )}
      />
      {approval.notices}
      <div className="stack-lg">
        <section className="fees-section" aria-labelledby="fees-basics">
          <h2 id="fees-basics">Basics</h2>
          <FormGrid columns={3}>
            <Field label="Name" required error={errors.name}><TextInput value={template.name} onChange={(name) => setTemplate({ name })} /></Field>
            <Field label="Valid from" help="Leave empty if it applies to any period" error={errors.valid_from}><DateInput value={template.valid_from} onChange={(valid_from) => setTemplate({ valid_from })} /></Field>
            <Field><Checkbox checked={template.active} onChange={(active) => setTemplate({ active })} label="Active" /></Field>
            <Field label="Billing frequency"><Select value={template.frequency} onChange={(frequency) => setTemplate({ frequency })} options={FREQUENCIES} /></Field>
            <Field label="Charged" help={advance ? 'Billed at the start of the period on the opening value' : 'Billed at the end of the period'}>
              <Select value={template.charge_at} onChange={(charge_at) => setTemplate({ charge_at })} options={[{ value: 'end', label: 'In arrears' }, { value: 'begin', label: 'In advance' }]} />
            </Field>
            <Field label="Charged on" help={advance ? 'Advance billing always uses the value at the period start' : undefined}>
              <Select value={advance ? 'period_start' : template.valuation_basis} disabled={advance} onChange={(valuation_basis) => setTemplate({ valuation_basis })} options={VALUATION_BASES} />
            </Field>
            <Field label="Rates set for">
              <Select value={template.rate_level} onChange={(rate_level) => setTemplate({ rate_level })} options={[{ value: 'portfolio', label: 'The whole portfolio' }, { value: 'asset_class', label: 'Each asset class' }]} />
            </Field>
            <Field label="Slabs work" help={template.slab_mode === 'stepped' ? 'Each part of the value is charged at the rate of its own slab' : 'The whole value is charged at the rate of the slab it falls in'}>
              <Select value={template.slab_mode} onChange={(slab_mode) => setTemplate({ slab_mode })} options={[{ value: 'stepped', label: 'Stepped' }, { value: 'flat', label: 'Flat' }]} />
            </Field>
            <Field label="Days in a year">
              <Select value={String(template.day_basis)} onChange={(day_basis) => setTemplate({ day_basis })} options={[{ value: '365', label: 'Always 365' }, { value: 'actual', label: 'Actual (366 in a leap year)' }]} />
            </Field>
            <Field label="Description" span="full"><Textarea rows={2} value={template.description} onChange={(description) => setTemplate({ description })} /></Field>
          </FormGrid>
        </section>

        <section className="fees-section stack" aria-labelledby="fees-management">
          <h2 id="fees-management">Management fee</h2>
          <p className="fees-section__help">
            Rates are percent a year on the value. Leave "to value" empty on the last slab.
            {template.rate_level === 'asset_class' ? ' A slab without an asset class applies to every class that has no slabs of its own.' : ''}
          </p>
          <SlabTable component="management" slabs={slabs} onChange={setSlabs} problems={visibleProblems} byAssetClass={template.rate_level === 'asset_class'} disabled={!canWrite} />
          <FormGrid columns={3}>
            <Field label="Minimum fee a year" help="Pro-rated for the period; tops the fee up when the slabs give less" error={errors.min_annual}>
              <NumberInput allowNegative={false} value={template.min_annual} onChange={(min_annual) => setTemplate({ min_annual })} />
            </Field>
            <Field label="Fixed charge a year" help="Pro-rated and added to the fee" error={errors.fixed_annual}>
              <NumberInput allowNegative={false} value={template.fixed_annual} onChange={(fixed_annual) => setTemplate({ fixed_annual })} />
            </Field>
          </FormGrid>
          <h3 className="fees-subhead">Worked example</h3>
          <WorkedExample template={template} slabs={slabs} valid={managementValid} />
        </section>

        <section className="fees-section stack" aria-labelledby="fees-performance">
          <h2 id="fees-performance">Performance fee</h2>
          <Checkbox checked={Boolean(terms)} disabled={!canWrite} label="Charge a performance fee"
            onChange={(on) => setForm((f) => ({ ...f, terms: on ? NEW_TERMS : null, slabs: on && !f.slabs.some((s) => s.component === 'performance') ? [...f.slabs, { component: 'performance', asset_class_id: null, from_value: '0', to_value: '', rate_pct: '', distributor_share_pct: '' }] : f.slabs }))} />
          {terms ? (
            <>
              <p className="fees-plain">{describeTerms(terms, slabs)}</p>
              <FormGrid columns={3}>
                <Field label="Hurdle">
                  <Select value={terms.hurdle_type} onChange={(hurdle_type) => setTerms({ hurdle_type })}
                    options={[{ value: 'none', label: 'No hurdle' }, { value: 'fixed', label: 'A fixed rate a year' }, { value: 'benchmark', label: 'A benchmark return' }]} />
                </Field>
                {terms.hurdle_type === 'fixed' ? (
                  <Field label="Hurdle rate % a year"><NumberInput allowNegative={false} value={terms.hurdle_rate_pct} onChange={(hurdle_rate_pct) => setTerms({ hurdle_rate_pct })} /></Field>
                ) : null}
                {terms.hurdle_type === 'benchmark' ? (
                  <Field label="Benchmark" error={errors['performance_terms.benchmark_id']}>
                    <RefPicker resource="benchmarks" value={terms.benchmark_id} label={terms.benchmark_name ?? undefined} onChange={(benchmark_id, option) => setTerms({ benchmark_id, benchmark_name: option?.label ?? null })} />
                  </Field>
                ) : null}
                <Field label="Charged">
                  <Select value={terms.charge_frequency} onChange={(charge_frequency) => setTerms({ charge_frequency })}
                    options={[{ value: 'annual', label: 'At the financial year end' }, { value: 'quarterly', label: 'At each quarter end' }, { value: 'on_anniversary', label: 'On the account anniversary' }]} />
                </Field>
                <Field><Checkbox checked={terms.high_water_mark} onChange={(high_water_mark) => setTerms({ high_water_mark })} label="Use a high-water mark" /></Field>
                {terms.high_water_mark ? (
                  <Field label="High-water mark">
                    <Select value={terms.hwm_reset} onChange={(hwm_reset) => setTerms({ hwm_reset })}
                      options={[{ value: 'on_charge', label: 'Moves up after each charge' }, { value: 'never', label: 'Never moves' }]} />
                  </Field>
                ) : null}
                {terms.hurdle_type !== 'none' ? <Field><Checkbox checked={terms.catch_up} onChange={(catch_up) => setTerms({ catch_up })} label="Catch up: charge the whole gain once the hurdle is passed" /></Field> : null}
                <Field><Checkbox checked={terms.before_expenses} onChange={(before_expenses) => setTerms({ before_expenses })} label="Measure returns before fees and expenses" /></Field>
                <Field label="First charge after (months)"><NumberInput integer allowNegative={false} value={terms.first_charge_after_months} onChange={(first_charge_after_months) => setTerms({ first_charge_after_months })} /></Field>
                <Field label="On a partial withdrawal">
                  <Select value={terms.partial_withdrawal} onChange={(partial_withdrawal) => setTerms({ partial_withdrawal })}
                    options={[{ value: 'crystallize_proportionally', label: 'Charge the accrued fee on the part withdrawn' }, { value: 'none', label: 'Do nothing' }]} />
                </Field>
              </FormGrid>
              <p className="fees-section__help">Slabs are over the return above the threshold, in percent. One slab from 0 with no upper limit charges a single share of the gain.</p>
              <SlabTable component="performance" slabs={slabs} onChange={setSlabs} problems={visibleProblems} disabled={!canWrite} />
            </>
          ) : <p className="muted">This template charges no performance fee.</p>}
        </section>

        <section className="fees-section stack" aria-labelledby="fees-loads">
          <h2 id="fees-loads">Loads</h2>
          <h3 className="fees-subhead">Entry load on deposits</h3>
          <p className="fees-section__help">A percent of each deposit, by the size of the deposit.</p>
          <SlabTable component="entry_load" slabs={slabs} onChange={setSlabs} problems={visibleProblems} disabled={!canWrite} addLabel="Add entry load slab" />
          <h3 className="fees-subhead">Exit load on withdrawals</h3>
          <p className="fees-section__help">A percent of each withdrawal, by the days the money was held. The oldest money leaves first.</p>
          <SlabTable component="exit_load" slabs={slabs} onChange={setSlabs} problems={visibleProblems} disabled={!canWrite} addLabel="Add exit load slab" />
        </section>

        <section className="fees-section" aria-labelledby="fees-tax">
          <h2 id="fees-tax">Tax</h2>
          <FormGrid columns={3}>
            <Field label="GST %" help="Added on top of every fee on the invoice" error={errors.tax_rate_pct}>
              <NumberInput allowNegative={false} value={template.tax_rate_pct} onChange={(tax_rate_pct) => setTemplate({ tax_rate_pct })} />
            </Field>
          </FormGrid>
        </section>
        {!isNew ? <p><LinkButton to={`/fees/assignments?fee_template_id=${id}`}>See accounts on this template</LinkButton></p> : null}
      </div>
      {approval.dialog}
    </form>
  );
}
