import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { FIRM_LABEL, SCOPE_KINDS, scopeKind } from '../../lib/coverage.jsx';
import { formatDate } from '../../lib/format.js';
import { Button, Checkbox, ConfirmDialog, ErrorState, Field, FormGrid, NumberInput, PageHeader, RefPicker, Select, Spinner, TextInput, useToast } from '../../ui';
import { ALERT_ROLES } from './Alerts.jsx';
import { FREQUENCIES, KINDS, blankCondition, conditionDef, conditionsFor, describeCondition, describeSchedule, missingFields } from './sentence.js';
import './alerts.css';

const NEW_RULE = {
  name: '', kind: 'portfolio', scope_kind: 'firm', scope_id: null, scope_label: FIRM_LABEL,
  condition: blankCondition('position_weight_above'), frequency: 'daily', active: true, notify_email: '', keep_open: false,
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

  const existing = useQuery({ queryKey: ['alerts', 'rule', id], queryFn: () => api.get(`/alert-rules/${id}`), enabled: !isNew });
  useEffect(() => {
    if (existing.data) setV({ ...NEW_RULE, ...existing.data, notify_email: existing.data.notify_email || '' });
  }, [existing.data]);

  // A security chosen in an earlier session: fetch its name for the sentence.
  const securityId = v.condition.security_id;
  const security = useQuery({ queryKey: ['securities', securityId], queryFn: () => api.get(`/securities/${securityId}`), enabled: Boolean(securityId) && !securityLabel });
  const shownSecurity = securityLabel || security.data?.name || '';

  const body = () => ({
    name: v.name.trim(), kind: v.kind, scope_kind: v.scope_kind, scope_id: v.scope_kind === 'firm' ? null : v.scope_id,
    condition: v.condition, frequency: v.frequency, active: v.active, notify_email: v.notify_email.trim() || null, keep_open: v.keep_open,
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
  if (!isNew && existing.isPending) return <><PageHeader title="Alert rule" back={back} /><Spinner label="Loading alert rule" /></>;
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

  return (
    <form onSubmit={submit} className="stack-lg alerts-form">
      <PageHeader title={title} back={back} />

      <section aria-labelledby="alerts-form-what" className="stack">
        <h2 id="alerts-form-what">What to watch for</h2>
        <FormGrid columns={3}>
          <Field label="Name" required error={errors.name} span="full">
            <TextInput value={v.name} onChange={(name) => change({ name })} />
          </Field>
          <Field label="Kind of alert" help={KINDS.find((k) => k.value === v.kind)?.help} error={errors.kind}>
            <Select value={v.kind} onChange={changeKind} options={KINDS} />
          </Field>
          <Field label="Condition" span={2} error={errors['condition.type']}>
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
        </FormGrid>
        <p className="alerts-sentence" aria-live="polite" data-testid="alert-sentence">
          {describeCondition(v.condition, { securityLabel: shownSecurity })}. <span className="muted">{describeSchedule(v.frequency, coverageLabel)}</span>
        </p>
      </section>

      <section aria-labelledby="alerts-form-where" className="stack">
        <h2 id="alerts-form-where">Coverage and schedule</h2>
        <FormGrid columns={3}>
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
          <Field label="E-mail address" help="Stored with each alert. This system does not send e-mail itself." error={errors.notify_email}>
            <TextInput type="email" value={v.notify_email} onChange={(notify_email) => change({ notify_email })} />
          </Field>
          <Field help="While an alert about the same account or security is still open, later checks do not raise another.">
            <Checkbox checked={v.keep_open} onChange={(keep_open) => change({ keep_open })} label="Keep one alert open instead of raising a new one each time" />
          </Field>
          <Field help="An inactive rule is kept but never checked.">
            <Checkbox checked={v.active} onChange={(active) => change({ active })} label="Active" />
          </Field>
        </FormGrid>
      </section>

      {canWrite ? (
        <div className="alerts-formactions">
          <Button type="submit" variant="primary" busy={save.isPending}>
            Save alert rule
          </Button>
          <Button busy={test.isPending} disabled={incomplete} onClick={() => test.mutate()}>
            Test now
          </Button>
          {!isNew ? (
            <Button variant="danger" onClick={() => setAsking(true)}>
              Delete alert rule
            </Button>
          ) : null}
        </div>
      ) : (
        <p className="muted">Your role can read alert rules but not change them.</p>
      )}

      {result ? (
        <section aria-labelledby="alerts-form-test" className="alerts-test">
          <h2 id="alerts-form-test">
            {result.count === 0 ? `Nothing would fire on ${formatDate(result.date)}` : `${result.count === 1 ? '1 alert' : `${result.count} alerts`} would fire on ${formatDate(result.date)}`}
          </h2>
          {result.count === 0 ? (
            <p className="muted">The rule is valid; no account or security in the coverage meets it on that date. Nothing was saved.</p>
          ) : (
            <>
              <ul>
                {result.would_fire.slice(0, 50).map((f, i) => (
                  <li key={i}>{f.message}</li>
                ))}
              </ul>
              <p className="muted">{result.count > 50 ? `Showing the first 50. ` : ''}This was a trial: no alerts were stored.</p>
            </>
          )}
        </section>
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
    </form>
  );
}
