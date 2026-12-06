import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { FIRM_LABEL, SCOPE_KINDS, scopeKind } from '../../lib/coverage.jsx';
import { formatDate } from '../../lib/format.js';
import { FlaskConical, Trash2, X } from 'lucide-react';
import { Banner, Button, Card, Checkbox, ConfirmDialog, ErrorState, Field, FormActions, FormSection, IconButton, LinkButton, NumberInput, PageHeader, RefPicker, SegmentedControl, Select, SkeletonText, StatusBadge, TextInput, useToast } from '../../ui';
import { ALERT_ROLES, kindIcon } from './Alerts.jsx';
import { FREQUENCIES, KINDS, blankCondition, conditionDef, conditionsFor, describeCondition, describeSchedule, missingFields } from './sentence.js';
import './alerts.css';

const DELIVERY = [{ value: 'none', label: 'Do not e-mail' }, { value: 'immediate', label: 'Each alert at once' }, { value: 'digest', label: 'One summary a day' }];
const ESCALATION_ROLES = [
  { value: 'operations', label: 'Operations' }, { value: 'checker', label: 'Checker' }, { value: 'compliance', label: 'Compliance' }, { value: 'fund_manager', label: 'Fund manager' },
  { value: 'relationship_manager', label: 'Relationship manager' }, { value: 'dealer', label: 'Dealer' }, { value: 'admin', label: 'Administrator' },
];

const NEW_RULE = {
  name: '', kind: 'portfolio', scope_kind: 'firm', scope_id: null, scope_label: FIRM_LABEL,
  condition: blankCondition('position_weight_above'), frequency: 'daily', active: true, notify_email: '', keep_open: false, delivery: 'none', cooldown_days: 0, escalate_after_days: '', escalate_to_role: '',
};

function ConditionField({ field, condition, onChange, error, securityLabel, onSecurityLabel }) {
  const value = condition[field.name];
  const set = (next) => onChange({ ...condition, [field.name]: next === '' || next === null ? undefined : next });
  let control;
  if (field.input === 'select') control = <Select value={value ?? ''} onChange={set} options={field.options} placeholder={field.default === undefined ? 'Choose one' : undefined} />;
  else if (field.input === 'security') {
    control = (
      <RefPicker
        resource="securities"
        value={value ?? null}
        label={securityLabel}
        clearable={Boolean(field.optional)}
        onChange={(id, option) => {
          onSecurityLabel(option ? option.label : '');
          set(id);
        }}
      />
    );
  } else control = <NumberInput value={value ?? ''} onChange={set} integer={field.input === 'integer'} allowNegative={Boolean(field.negative)} />;
  return (
    <Field label={field.label} required={!field.optional && field.default === undefined} help={field.help} error={error}>
      {control}
    </Field>
  );
}

/** Create or edit one alert rule. The condition is built from dropdowns and read back as a sentence. */
export function AlertRuleForm() {
  const { id } = useParams();
  const isNew = !id || id === 'new';
  const { user } = useAuth();
  const canWrite = hasRole(user, ...ALERT_ROLES);
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const [v, setV] = useState(NEW_RULE);
  const [securityLabel, setSecurityLabel] = useState('');
  const [errors, setErrors] = useState({});
  const [result, setResult] = useState(null);
  const [asking, setAsking] = useState(false);
  const resultRef = useRef(null);
  useEffect(() => {
    if (result && resultRef.current && typeof resultRef.current.scrollIntoView === 'function') resultRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [result]);

  const existing = useQuery({ queryKey: ['alerts', 'rule', id], queryFn: () => api.get(`/alert-rules/${id}`), enabled: !isNew });
  useEffect(() => {
    if (existing.data) setV({ ...NEW_RULE, ...existing.data, notify_email: existing.data.notify_email || '', delivery: existing.data.delivery || 'none', cooldown_days: existing.data.cooldown_days ?? 0, escalate_after_days: existing.data.escalate_after_days ?? '', escalate_to_role: existing.data.escalate_to_role || '' });
  }, [existing.data]);

  // A security chosen in an earlier session: fetch its name for the sentence.
  const securityId = v.condition.security_id;
  const security = useQuery({ queryKey: ['securities', securityId], queryFn: () => api.get(`/securities/${securityId}`), enabled: Boolean(securityId) && !securityLabel });
  const shownSecurity = securityLabel || security.data?.name || '';

  const body = () => ({
    name: v.name.trim(), kind: v.kind, scope_kind: v.scope_kind, scope_id: v.scope_kind === 'firm' ? null : v.scope_id,
    condition: v.condition, frequency: v.frequency, active: v.active, notify_email: v.notify_email.trim() || null, keep_open: v.keep_open,
    delivery: v.delivery, cooldown_days: Number(v.cooldown_days) || 0, escalate_after_days: v.escalate_to_role ? Number(v.escalate_after_days) || null : null, escalate_to_role: v.escalate_to_role || null,
  });
  const onError = (error) => {
    setErrors(fieldErrors(error));
    toast.error(errorMessage(error));
  };

  const save = useMutation({
    mutationFn: () => (isNew ? api.post('/alert-rules', body()) : api.put(`/alert-rules/${id}`, body())),
    onSuccess: () => {
      toast.success('Alert rule saved');
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      navigate('/alerts/rules');
    },
    onError,
  });
  const test = useMutation({
    mutationFn: () => api.post('/alert-rules/test', { ...body(), name: v.name.trim() || 'Untitled' }),
    onSuccess: (data) => {
      setErrors({});
      setResult(data);
    },
    onError: (error) => {
      setResult(null);
      onError(error);
    },
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/alert-rules/${id}`),
    onSuccess: () => {
      toast.success('Alert rule deleted');
      queryClient.invalidateQueries({ queryKey: ['alerts'] });
      navigate('/alerts/rules');
    },
    onError: (error) => {
      setAsking(false);
      toast.error(errorMessage(error));
    },
  });

  const title = isNew ? 'New alert rule' : v.name || 'Alert rule';
  const back = { to: '/alerts/rules', label: 'alert rules' };
  if (!isNew && existing.isPending) {
    return (
      <>
        <PageHeader title="Alert rule" back={back} />
        <FormSection title="What to watch for" columns={0} role="status">
          <span className="visually-hidden">Loading alert rule</span>
          <SkeletonText lines={5} />
        </FormSection>
      </>
    );
  }
  if (!isNew && existing.error) return <><PageHeader title="Alert rule" back={back} /><ErrorState error={existing.error} title="The alert rule could not be loaded" onRetry={existing.refetch} /></>;

  const def = conditionDef(v.condition.type);
  const change = (patch) => {
    setV((current) => ({ ...current, ...patch }));
    setResult(null);
  };
  const changeKind = (kind) => {
    if (!kind || kind === v.kind) return;
    setSecurityLabel('');
    change({ kind, condition: blankCondition(conditionsFor(kind)[0].type) });
  };
  const changeType = (type) => {
    if (!type) return;
    setSecurityLabel('');
    change({ condition: blankCondition(type) });
  };
  const scope = scopeKind(v.scope_kind) || SCOPE_KINDS[0];
  const coverageLabel = v.scope_kind === 'firm' ? FIRM_LABEL : v.scope_label || `the chosen ${scope.label.toLowerCase()}`;
  const incomplete = missingFields(v.condition).length > 0 || (v.scope_kind !== 'firm' && !v.scope_id);

  const submit = (e) => {
    e.preventDefault();
    if (!v.name.trim()) {
      setErrors({ name: 'Give the rule a name.' });
      return;
    }
    setErrors({});
    save.mutate();
  };

  const KindIcon = kindIcon(v.kind);
  return (
    <>
      <PageHeader title={title} back={back} status={!isNew ? <StatusBadge status={v.active ? 'active' : 'inactive'} /> : null} />
      {!canWrite ? <Banner tone="neutral" className="alerts-form__notice">Your role can read alert rules but not change them.</Banner> : null}
      <form id="alerts-rule-form" onSubmit={submit} noValidate>
        <FormSection title="What to watch for" description="Pick a kind of alert and a condition, then fill in its values." columns={3}>
          <Field label="Name" required error={errors.name} span="full">
            <TextInput value={v.name} onChange={(name) => change({ name })} />
          </Field>
          <Field label="Kind of alert" help={KINDS.find((k) => k.value === v.kind)?.help} error={errors.kind} span="full" className="alerts-form__kind">
            <SegmentedControl aria-label="Kind of alert" value={v.kind} onChange={changeKind} options={KINDS.map((k) => ({ value: k.value, label: k.label, icon: kindIcon(k.value) }))} />
          </Field>
          <Field label="Condition" span="full" error={errors['condition.type']}>
            <Select value={v.condition.type} onChange={changeType} options={conditionsFor(v.kind).map((c) => ({ value: c.type, label: c.label }))} />
          </Field>
          {(def ? def.fields : []).map((field) => (
            <ConditionField
              key={`${v.condition.type}.${field.name}`}
              field={field}
              condition={v.condition}
              onChange={(condition) => change({ condition })}
              error={errors[`condition.${field.name}`]}
              securityLabel={shownSecurity}
              onSecurityLabel={setSecurityLabel}
            />
          ))}
          <Field span="full" className="alerts-form__flush">
            <Banner tone="info" icon={KindIcon} role="status" aria-live="polite" data-testid="alert-sentence">
              <span className="alerts-sentence">{describeCondition(v.condition, { securityLabel: shownSecurity })}.</span>{' '}
              <span className="alerts-sentence__when">{describeSchedule(v.frequency, coverageLabel)}</span>
            </Banner>
          </Field>
        </FormSection>

        <FormSection title="Coverage and schedule" description="Which accounts the rule looks at, and how often." columns={3}>
          <Field label="Cover" error={errors.scope_kind}>
            <Select
              value={v.scope_kind}
              onChange={(kind) => change({ scope_kind: kind || 'firm', scope_id: null, scope_label: kind === 'firm' || !kind ? FIRM_LABEL : '' })}
              options={SCOPE_KINDS.map((k) => ({ value: k.kind, label: k.label }))}
            />
          </Field>
          {v.scope_kind !== 'firm' ? (
            <Field label={`Which ${scope.label.toLowerCase()}`} required error={errors.scope_id}>
              <RefPicker resource={scope.resource} value={v.scope_id} label={v.scope_label} clearable={false} onChange={(scope_id, option) => change({ scope_id, scope_label: option ? option.label : '' })} />
            </Field>
          ) : null}
          <Field label="Check" error={errors.frequency}>
            <Select value={v.frequency} onChange={(frequency) => change({ frequency: frequency || 'daily' })} options={FREQUENCIES} />
          </Field>
          <Field label="Email" error={errors.delivery} help="Alerts are only ever e-mailed to a user of this system, and only those that user may see.">
            <Select value={v.delivery} onChange={(delivery) => change({ delivery: delivery || 'none' })} options={DELIVERY} />
          </Field>
          <Field label="Email address" optional={v.delivery === 'none'} required={v.delivery !== 'none'} help={v.delivery === 'none' ? 'Stored with each alert. Nothing is sent.' : 'The address of an active user. Mail leaves only when a mail server is set up.'} error={errors.notify_email} span={2} className="alerts-form__email">
            <TextInput type="email" value={v.notify_email} onChange={(notify_email) => change({ notify_email })} />
          </Field>
          <Field span="full" className="alerts-form__flush">
            <Checkbox checked={v.keep_open} onChange={(keep_open) => change({ keep_open })} label="Keep one alert open instead of raising a new one each time" description="While an alert about the same account or security is still open, later checks do not raise another." />
          </Field>
          <Field span="full" className="alerts-form__flush">
            <Checkbox checked={v.active} onChange={(active) => change({ active })} label="Active" description="An inactive rule is kept but never checked." />
          </Field>
        </FormSection>

        <FormSection title="Repeats and escalation" description="How often the same thing may be raised again, and who is told when nobody acknowledges an alert." columns={3}>
          <Field label="Quiet period" help="Days before the same account or security is raised again. 0 raises it every time." error={errors.cooldown_days}>
            <NumberInput value={String(v.cooldown_days ?? 0)} onChange={(cooldown_days) => change({ cooldown_days })} allowNegative={false} integer />
          </Field>
          <Field label="Escalate to" optional help="The role that is told when an alert stays unacknowledged." error={errors.escalate_to_role}>
            <Select value={v.escalate_to_role} onChange={(escalate_to_role) => change({ escalate_to_role: escalate_to_role || '', escalate_after_days: escalate_to_role ? v.escalate_after_days || 2 : '' })} placeholder="Nobody" options={ESCALATION_ROLES} />
          </Field>
          {v.escalate_to_role ? (
            <Field label="Escalate after" required help="Days an alert may wait without being acknowledged." error={errors.escalate_after_days}>
              <NumberInput value={String(v.escalate_after_days ?? '')} onChange={(escalate_after_days) => change({ escalate_after_days })} allowNegative={false} integer />
            </Field>
          ) : null}
        </FormSection>

        {result ? (
          <div ref={resultRef} className="alerts-test">
          <Card
            icon={FlaskConical}
            title={result.count === 0 ? `Nothing would fire on ${formatDate(result.date)}` : `${result.count === 1 ? '1 alert' : `${result.count} alerts`} would fire on ${formatDate(result.date)}`}
            description={result.count === 0 ? undefined : `${result.count > 50 ? 'Showing the first 50. ' : ''}This was a trial: no alerts were stored.`}
            actions={<IconButton icon={X} label="Dismiss test result" size="sm" onClick={() => setResult(null)} />}
            flush={result.count > 0}
          >
            {result.count === 0 ? (
              <p className="alerts-quiet">The rule is valid; no account or security in the coverage meets it on that date. Nothing was saved.</p>
            ) : (
              <ul className="alerts-test__list">
                {result.would_fire.slice(0, 50).map((f, i) => (
                  <li key={i}>
                    <KindIcon size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>{f.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          </div>
        ) : null}

        {canWrite && !isNew ? (
          <FormSection
            tone="danger"
            title="Delete this alert rule"
            description="Removes the rule and every alert it has raised. This cannot be undone."
            actions={<Button variant="danger" icon={Trash2} onClick={() => setAsking(true)}>Delete alert rule</Button>}
          />
        ) : null}
      </form>

      {canWrite ? (
        <FormActions start={incomplete ? 'Fill in the condition to test it' : undefined}>
          <LinkButton to="/alerts/rules" variant="ghost">Cancel</LinkButton>
          <Button icon={FlaskConical} busy={test.isPending} disabled={incomplete} onClick={() => test.mutate()}>
            Test now
          </Button>
          <Button type="submit" form="alerts-rule-form" variant="primary" busy={save.isPending}>
            Save alert rule
          </Button>
        </FormActions>
      ) : null}

      <ConfirmDialog
        open={asking}
        title="Delete this alert rule?"
        message="The rule and every alert it has raised are removed. This cannot be undone."
        confirmLabel="Delete alert rule"
        cancelLabel="Keep alert rule"
        destructive
        busy={remove.isPending}
        onConfirm={() => remove.mutate()}
        onCancel={() => setAsking(false)}
      />
    </>
  );
}
