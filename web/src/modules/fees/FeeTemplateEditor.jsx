import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { useApproval } from '../../crud/useApproval.jsx';
import { Copy, MoreHorizontal, Users } from 'lucide-react';
import {
  Banner, Button, Card, Checkbox, DateInput, DropdownMenu, ErrorState, Field, FormActions, FormGrid, FormSection, IconButton, LinkButton, MenuItem, NumberInput, PageHeader,
  RefPicker, SegmentedControl, Select, Skeleton, SkeletonText, Textarea, TextInput, useToast,
} from '../../ui';
import { slabProblems } from './feeMath.js';
import { SlabTable, WorkedExample } from './SlabTable.jsx';
import { describeTerms, FREQUENCIES, trimNumber, VALUATION_BASES } from './util.js';
import './fees-templates.css';

const NEW_TEMPLATE = {
  name: '', description: '', valid_from: '', valuation_basis: 'average_daily', rate_level: 'portfolio', frequency: 'quarterly', charge_at: 'end',
  slab_mode: 'stepped', min_annual: '0', max_annual: '', fixed_annual: '0', tax_rate_pct: '18', day_basis: '365', basis_excludes_cash: false, aggregate_family: false, active: true,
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
      min_annual: trimNumber(t.min_annual), max_annual: trimNumber(t.max_annual), fixed_annual: trimNumber(t.fixed_annual), tax_rate_pct: trimNumber(t.tax_rate_pct), description: t.description ?? '' },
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
    min_annual: template.min_annual || '0', max_annual: template.max_annual || null, fixed_annual: template.fixed_annual || '0', tax_rate_pct: template.tax_rate_pct || '0',
    aggregate_family: template.rate_level === 'portfolio' && Boolean(template.aggregate_family),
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
  const [formError, setFormError] = useState(null);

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
      setFormError(null);
      refresh();
      if (isNew) navigate(`/fees/templates/${saved.id}`, { replace: true });
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setFormError(errorMessage(error));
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
      setFormError('Give the template a name.');
      toast.error('Give the template a name');
      return;
    }
    if (problems.length) {
      setFormError('Fix the slabs marked in the tables, then save again.');
      toast.error('Fix the slabs marked in the tables before saving');
      return;
    }
    save.mutate(toServer(form));
  };

  if (!isNew && loaded.isPending) return <EditorSkeleton />;
  if (!isNew && loaded.error) {
    return (
      <>
        <PageHeader title="Fee template" back={{ to: '/fees/templates', label: 'fee templates' }} />
        <ErrorState error={loaded.error} onRetry={loaded.refetch} />
      </>
    );
  }

  const advance = template.charge_at === 'begin';
  const byAssetClass = template.rate_level === 'asset_class';
  const managementValid = !tableProblems.some((p) => slabs[p.index]?.component === 'management');
  const accountCount = isNew ? 0 : loaded.data.account_count;
  const hwmChoice = terms ? (terms.high_water_mark ? terms.hwm_reset : 'off') : 'off';
  return (
    <>
      <PageHeader
        title={isNew ? 'New fee template' : template.name || 'Fee template'}
        description={isNew ? 'Set the rates, check the worked example, then save to send it for approval.' : `Used by ${accountCount} account${accountCount === 1 ? '' : 's'}.`}
        back={{ to: '/fees/templates', label: 'fee templates' }}
        status={approval.badge}
        actions={!isNew || approval.actions ? (
          <>
            {!isNew && canWrite ? (
              <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="More actions" variant="secondary" />}>
                <MenuItem icon={Copy} disabled={copy.isPending} onSelect={() => copy.mutate()}>Copy template</MenuItem>
              </DropdownMenu>
            ) : null}
            {!isNew ? <LinkButton to={`/fees/assignments?fee_template_id=${id}`} icon={Users}>See accounts on this template</LinkButton> : null}
            {approval.actions}
          </>
        ) : null}
      />
      <div className="fees-editor__notices">
        {approval.notices}
        {formError ? <Banner tone="error" title="The fee template was not saved.">{formError}</Banner> : null}
        {!canWrite ? <Banner tone="neutral">You can read this template. Only operations users and administrators can change it.</Banner> : null}
      </div>
      <form id="fee-template" className="fees-editor" onSubmit={submit} noValidate>
        <FormSection className="fees-editor__section" title="Basics" description="What the template is called and how often it bills.">
          <Field label="Name" required error={errors.name}><TextInput value={template.name} onChange={(name) => setTemplate({ name })} /></Field>
          <Field label="Valid from" help="Leave empty if it applies to any period" error={errors.valid_from}><DateInput value={template.valid_from} onChange={(valid_from) => setTemplate({ valid_from })} /></Field>
          <Field label="Billing frequency">
            <SegmentedControl className="fees-editor__choice" value={template.frequency} onChange={(frequency) => setTemplate({ frequency })} options={FREQUENCIES} />
          </Field>
          <Field label="Charged" help={advance ? 'Billed at the start of the period on the opening value' : 'Billed at the end of the period'}>
            <SegmentedControl className="fees-editor__choice" value={template.charge_at} onChange={(charge_at) => setTemplate({ charge_at })} options={[{ value: 'end', label: 'In arrears' }, { value: 'begin', label: 'In advance' }]} />
          </Field>
          <Field label="Charged on" help={advance ? 'Advance billing always uses the value at the period start' : undefined}>
            <Select value={advance ? 'period_start' : template.valuation_basis} disabled={advance} onChange={(valuation_basis) => setTemplate({ valuation_basis })} options={VALUATION_BASES} />
          </Field>
          <Field label="Days in a year">
            <SegmentedControl className="fees-editor__choice" value={String(template.day_basis)} onChange={(day_basis) => setTemplate({ day_basis })} options={[{ value: '365', label: 'Always 365' }, { value: 'actual', label: 'Actual (366 in a leap year)' }]} />
          </Field>
          <Field label="Description" span="full" optional><Textarea rows={2} value={template.description} onChange={(description) => setTemplate({ description })} /></Field>
          <Field span="full"><Checkbox checked={template.active} onChange={(active) => setTemplate({ active })} label="Active" description="Only active templates can be assigned to accounts." /></Field>
        </FormSection>

        <FormSection className="fees-editor__section" columns={0} title="Management fee" description="Rates are percent a year on the value. Leave the upper limit empty on the last slab.">
          <div className="fees-editor__stack">
            <FormGrid columns={2}>
              <Field label="Rates set for" help={byAssetClass ? 'A slab without an asset class applies to every class that has no slabs of its own' : undefined}>
                <SegmentedControl className="fees-editor__choice" value={template.rate_level} onChange={(rate_level) => setTemplate({ rate_level })} options={[{ value: 'portfolio', label: 'The whole portfolio' }, { value: 'asset_class', label: 'Each asset class' }]} />
              </Field>
              <Field label="Slabs work" help={template.slab_mode === 'stepped' ? 'Each part of the value is charged at the rate of its own slab' : 'The whole value is charged at the rate of the slab it falls in'}>
                <SegmentedControl className="fees-editor__choice" value={template.slab_mode} onChange={(slab_mode) => setTemplate({ slab_mode })} options={[{ value: 'stepped', label: 'Stepped' }, { value: 'flat', label: 'Flat' }]} />
              </Field>
            </FormGrid>
            <SlabTable component="management" slabs={slabs} onChange={setSlabs} problems={visibleProblems} byAssetClass={byAssetClass} disabled={!canWrite} />
            <FormGrid columns={2}>
              <Field label="Minimum fee a year" help="Pro-rated for the period; tops the fee up when the slabs give less" error={errors.min_annual}>
                <NumberInput allowNegative={false} value={template.min_annual} onChange={(min_annual) => setTemplate({ min_annual })} />
              </Field>
              <Field label="Maximum fee a year" optional help="Pro-rated for the period; brings the fee down when the slabs give more. Leave empty for no maximum" error={errors.max_annual}>
                <NumberInput allowNegative={false} value={template.max_annual} onChange={(max_annual) => setTemplate({ max_annual })} />
              </Field>
              <Field label="Fixed charge a year" help="Pro-rated and added to the fee" error={errors.fixed_annual}>
                <NumberInput allowNegative={false} value={template.fixed_annual} onChange={(fixed_annual) => setTemplate({ fixed_annual })} />
              </Field>
            </FormGrid>
            <div className="fees-editor__checks">
              <Checkbox checked={Boolean(template.basis_excludes_cash)} disabled={!canWrite} onChange={(basis_excludes_cash) => setTemplate({ basis_excludes_cash })}
                label="Charge on investments only" description="Cash, margin and application money are left out of the value the fee is charged on." />
              <Checkbox checked={!byAssetClass && Boolean(template.aggregate_family)} disabled={!canWrite || byAssetClass} onChange={(aggregate_family) => setTemplate({ aggregate_family })}
                label="Find the slab from the family's combined assets"
                description={byAssetClass ? 'Available when rates are set for the whole portfolio.' : 'The accounts of one family on this template are added up to find the slab; each pays its share of the fee on the whole.'} />
            </div>
          </div>
        </FormSection>

        <aside className="fees-editor__side">
          <FormSection className="fees-editor__example" columns={0} aria-label="Worked example" title="Worked example" description="What the management fee comes to for one period.">
            <WorkedExample template={template} slabs={slabs} valid={managementValid} />
          </FormSection>
        </aside>

        <FormSection className="fees-editor__section" columns={0} title="Performance fee" description="A share of the gain, charged on top of the management fee.">
          <div className="fees-editor__stack">
            <Checkbox checked={Boolean(terms)} disabled={!canWrite} label="Charge a performance fee"
              onChange={(on) => setForm((f) => ({ ...f, terms: on ? NEW_TERMS : null, slabs: on && !f.slabs.some((s) => s.component === 'performance') ? [...f.slabs, { component: 'performance', asset_class_id: null, from_value: '0', to_value: '', rate_pct: '', distributor_share_pct: '' }] : f.slabs }))} />
            {terms ? (
              <>
                <Banner tone="info" title="In plain words">{describeTerms(terms, slabs)}</Banner>
                <FormGrid columns={2}>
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
                  <Field label="High-water mark">
                    <Select value={hwmChoice} onChange={(choice) => setTerms(choice === 'off' ? { high_water_mark: false } : { high_water_mark: true, hwm_reset: choice })}
                      options={[{ value: 'on_charge', label: 'Moves up after each charge' }, { value: 'never', label: 'Never moves' }, { value: 'off', label: 'No high-water mark' }]} />
                  </Field>
                  <Field label="Charged">
                    <Select value={terms.charge_frequency} onChange={(charge_frequency) => setTerms({ charge_frequency })}
                      options={[{ value: 'annual', label: 'At the financial year end' }, { value: 'quarterly', label: 'At each quarter end' }, { value: 'on_anniversary', label: 'On the account anniversary' }]} />
                  </Field>
                  <Field label="First charge after (months)"><NumberInput integer allowNegative={false} value={terms.first_charge_after_months} onChange={(first_charge_after_months) => setTerms({ first_charge_after_months })} /></Field>
                  <Field label="On a partial withdrawal">
                    <Select value={terms.partial_withdrawal} onChange={(partial_withdrawal) => setTerms({ partial_withdrawal })}
                      options={[{ value: 'crystallize_proportionally', label: 'Charge the accrued fee on the part withdrawn' }, { value: 'none', label: 'Do nothing' }]} />
                  </Field>
                  <div className="fees-editor__checks">
                    {terms.hurdle_type !== 'none' ? <Checkbox checked={terms.catch_up} onChange={(catch_up) => setTerms({ catch_up })} label="Catch up: charge the whole gain once the hurdle is passed" /> : null}
                    <Checkbox checked={terms.before_expenses} onChange={(before_expenses) => setTerms({ before_expenses })} label="Measure returns before fees and expenses" />
                  </div>
                </FormGrid>
                <div className="fees-editor__block">
                  <h3 className="fees-editor__subhead">Share of the gain</h3>
                  <p className="fees-editor__help">Slabs are over the return above the threshold, in percent. One slab from 0 with no upper limit charges a single share of the gain.</p>
                  <SlabTable component="performance" slabs={slabs} onChange={setSlabs} problems={visibleProblems} disabled={!canWrite} />
                </div>
              </>
            ) : <p className="fees-editor__off">This template charges no performance fee.</p>}
          </div>
        </FormSection>

        <FormSection className="fees-editor__section" columns={0} title="Loads" description="One-off charges when money comes in or goes out.">
          <div className="fees-editor__stack">
            <div className="fees-editor__block">
              <h3 className="fees-editor__subhead">Entry load on deposits</h3>
              <p className="fees-editor__help">A percent of each deposit, by the size of the deposit.</p>
              <SlabTable component="entry_load" slabs={slabs} onChange={setSlabs} problems={visibleProblems} disabled={!canWrite} addLabel="Add entry load slab" />
            </div>
            <div className="fees-editor__block">
              <h3 className="fees-editor__subhead">Exit load on withdrawals</h3>
              <p className="fees-editor__help">A percent of each withdrawal, by the days the money was held. The oldest money leaves first.</p>
              <SlabTable component="exit_load" slabs={slabs} onChange={setSlabs} problems={visibleProblems} disabled={!canWrite} addLabel="Add exit load slab" />
            </div>
          </div>
        </FormSection>

        <FormSection className="fees-editor__section" title="Tax" description="Added on top of every fee on the invoice.">
          <Field label="GST %" error={errors.tax_rate_pct}>
            <NumberInput allowNegative={false} value={template.tax_rate_pct} onChange={(tax_rate_pct) => setTemplate({ tax_rate_pct })} />
          </Field>
        </FormSection>
      </form>
      {canWrite ? (
        <FormActions wide start={<span className="fees-editor__savehint">{isNew ? 'A new template is pending until a checker approves it.' : 'Saving a change sends it back for approval.'}</span>}>
          <LinkButton to="/fees/templates" variant="ghost">Cancel</LinkButton>
          <Button type="submit" form="fee-template" variant="primary" busy={save.isPending}>Save fee template</Button>
        </FormActions>
      ) : null}
      {approval.dialog}
    </>
  );
}

function EditorSkeleton() {
  return (
    <>
      <PageHeader title="Fee template" back={{ to: '/fees/templates', label: 'fee templates' }} />
      <div className="fees-editor" role="status" aria-label="Loading fee template">
        {[4, 6].map((lines) => (
          <Card key={lines} padded className="fees-editor__skeleton">
            <Skeleton width={140} height={16} />
            <SkeletonText lines={lines} />
          </Card>
        ))}
        <aside className="fees-editor__side">
          <Card padded className="fees-editor__skeleton">
            <Skeleton width={120} height={16} />
            <SkeletonText lines={4} />
          </Card>
        </aside>
        <Card padded className="fees-editor__skeleton">
          <Skeleton width={140} height={16} />
          <SkeletonText lines={3} />
        </Card>
      </div>
    </>
  );
}
