import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useApproval } from '../../crud/useApproval.jsx';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { Quote } from 'lucide-react';
import { Button, Checkbox, DateInput, Dialog, Field, FormGrid, NumberInput, RefPicker, Select, Textarea, TextInput, useToast } from '../../ui';
import { RULE_KINDS, SCOPES, TARGETS, UNIT_LABEL, ruleSentence, trimNumber } from './sentence.js';
import './constraints.css';

const BLANK = {
  scope_kind: 'firm', scope_id: null, scope_label: '', kind: 'max_security_pct', target_kind: 'none', target_id: null, target_text: '', target_label: '',
  limit_value: '', severity: 'error', valid_from: '', valid_to: '', note: '', active: true,
};

const fromRow = (row) => ({
  ...BLANK, ...row, limit_value: row.limit_value === null || row.limit_value === undefined ? '' : trimNumber(row.limit_value),
  target_text: row.target_text || '', valid_from: row.valid_from || '', valid_to: row.valid_to || '', note: row.note || '',
  scope_label: row.scope_kind === 'firm' ? '' : row.scope_label || '', target_label: row.target_label || '',
});

/**
 * Create or edit one constraint rule. The sentence under the title restates the rule in
 * plain words as it is typed. `rule` is a row from GET /constraints/rules, or null for a new one.
 */
export function RuleEditor({ rule, canWrite, onClose, onSaved }) {
  const toast = useToast();
  const [v, setV] = useState(() => (rule ? fromRow(rule) : BLANK));
  const [errors, setErrors] = useState({});
  const set = (patch) => setV((current) => ({ ...current, ...patch }));
  const def = RULE_KINDS[v.kind];
  const scope = SCOPES.find((s) => s.value === v.scope_kind);
  const target = TARGETS[v.target_kind] || TARGETS.none;
  const approval = useApproval({ resource: 'constraint-rules', row: rule, label: 'Rule', onDone: onSaved });

  const changeKind = (kind) => {
    const next = RULE_KINDS[kind];
    const keep = next.targets.includes(v.target_kind);
    set({ kind, ...(keep ? {} : { target_kind: next.targets[0], target_id: null, target_text: '', target_label: '' }), ...(next.unit ? {} : { limit_value: '' }) });
  };

  const save = useMutation({
    mutationFn: () => {
      const body = {
        scope_kind: v.scope_kind, scope_id: v.scope_kind === 'firm' ? null : v.scope_id, kind: v.kind, target_kind: v.target_kind,
        target_id: target.resource ? v.target_id : null, target_text: v.target_kind === 'sector' ? v.target_text : null,
        limit_value: def.unit ? v.limit_value : null, severity: v.severity, valid_from: v.valid_from || null, valid_to: v.valid_to || null, note: v.note || null, active: v.active,
      };
      return rule ? api.put(`/constraint-rules/${rule.id}`, body) : api.post('/constraint-rules', body);
    },
    onSuccess: () => {
      toast.success(rule ? 'Rule saved. It is waiting for approval' : 'Rule created. It is waiting for approval');
      onSaved();
      onClose();
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      toast.error(errorMessage(error));
    },
  });

  return (
    <Dialog
      open
      onClose={onClose}
      title={rule ? 'Constraint rule' : 'New constraint rule'}
      description="A checker approves the rule before it applies."
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>{canWrite ? 'Cancel' : 'Close'}</Button>
          {approval.actions}
          {canWrite ? (
            <Button variant="primary" type="submit" form="constraints-rule" busy={save.isPending}>
              Save rule
            </Button>
          ) : null}
        </>
      }
    >
      {rule ? approval.notices : null}
      <p className="constraints-sentence">
        <Quote size={16} strokeWidth={1.75} aria-hidden="true" />
        <span data-testid="rule-sentence">{ruleSentence(v)}</span>
      </p>
      <form
        id="constraints-rule"
        onSubmit={(e) => {
          e.preventDefault();
          setErrors({});
          save.mutate();
        }}
      >
        <FormGrid columns={2}>
          <Field label="Applies to" required error={errors.scope_kind}>
            <Select value={v.scope_kind} onChange={(scope_kind) => set({ scope_kind, scope_id: null, scope_label: '' })} options={SCOPES} />
          </Field>
          {scope?.resource ? (
            <Field label={`Which ${scope.label.replace(/^(A|One) /, '')}`} required error={errors.scope_id}>
              <RefPicker resource={scope.resource} value={v.scope_id} label={v.scope_label || undefined} onChange={(id, option) => set({ scope_id: id, scope_label: option?.label || '' })} />
            </Field>
          ) : (
            <span />
          )}
          <Field label="Rule" required error={errors.kind}>
            <Select value={v.kind} onChange={changeKind} options={Object.entries(RULE_KINDS).map(([value, k]) => ({ value, label: k.label }))} />
          </Field>
          {def.unit ? (
            <Field label={`Limit (${UNIT_LABEL[def.unit]})`} required error={errors.limit_value}>
              <NumberInput value={v.limit_value} onChange={(limit_value) => set({ limit_value })} allowNegative={false} integer={v.kind === 'max_positions'} />
            </Field>
          ) : (
            <span />
          )}
          {def.targets.length > 1 ? (
            <Field label="Target" error={errors.target_kind}>
              <Select
                value={v.target_kind}
                onChange={(target_kind) => set({ target_kind, target_id: null, target_text: '', target_label: '' })}
                options={def.targets.map((value) => ({ value, label: TARGETS[value].label }))}
              />
            </Field>
          ) : null}
          {v.target_kind === 'sector' ? (
            <Field label="Sector" required error={errors.target_text} help="As written on the security master">
              <TextInput value={v.target_text} onChange={(target_text) => set({ target_text, target_label: target_text })} />
            </Field>
          ) : target.resource ? (
            <Field label={`Which ${target.label.replace(/^An? /, '')}`} required error={errors.target_id}>
              <RefPicker resource={target.resource} value={v.target_id} label={v.target_label || undefined} onChange={(id, option) => set({ target_id: id, target_label: option?.label || '' })} />
            </Field>
          ) : null}
          {(def.targets.length > 1) !== (v.target_kind === 'sector' || Boolean(target.resource)) ? <span /> : null}
          <Field label="When broken" help="An error stops an order until compliance overrides it. A warning only tells the user." error={errors.severity}>
            <Select value={v.severity} onChange={(severity) => set({ severity })} options={[{ value: 'error', label: 'Error: stop the order' }, { value: 'warning', label: 'Warning only' }]} />
          </Field>
          <Field className="constraints-editor__active">
            <Checkbox checked={v.active} onChange={(active) => set({ active })} label="Active" description="Clear to keep the rule on file without applying it." />
          </Field>
          <Field label="Valid from" optional error={errors.valid_from}>
            <DateInput value={v.valid_from} onChange={(valid_from) => set({ valid_from })} />
          </Field>
          <Field label="Valid to" optional error={errors.valid_to}>
            <DateInput value={v.valid_to} onChange={(valid_to) => set({ valid_to })} />
          </Field>
          <Field label="Note" span="full" optional help="Shown beside the rule when it stops a trade, for example the reason for a freeze.">
            <Textarea value={v.note} onChange={(note) => set({ note })} rows={2} />
          </Field>
        </FormGrid>
      </form>
      {approval.dialog}
    </Dialog>
  );
}
