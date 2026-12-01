import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { SCOPE_KINDS, scopeKind } from '../../lib/coverage.jsx';
import { Button, RefPicker, Select, useToast } from '../../ui';

const KIND_OPTIONS = SCOPE_KINDS.map((item) => ({ value: item.kind, label: item.label }));

/**
 * The "Access" section of a user: which clients they may see. Each rule is a
 * coverage kind and the record it points at; the whole list is saved at once.
 */
export function AccessRules({ userId, scopes }) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const nextKey = useRef(1);
  const toRules = (list) => list.map((s) => ({ key: nextKey.current++, scope_kind: s.scope_kind, scope_id: s.scope_id ?? null, label: undefined }));
  const [rules, setRules] = useState(() => toRules(scopes));
  const [dirty, setDirty] = useState(false);
  const [problem, setProblem] = useState('');

  // Follow the server's list when it changes, unless there are unsaved edits.
  const version = JSON.stringify(scopes.map((s) => [s.scope_kind, s.scope_id]));
  useEffect(() => {
    if (!dirty) setRules(toRules(scopes));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [version]);

  const change = (key, patch) => {
    setRules((current) => current.map((rule) => (rule.key === key ? { ...rule, ...patch } : rule)));
    setDirty(true);
    setProblem('');
  };

  const save = useMutation({
    mutationFn: () => api.put(`/admin/users/${userId}/scopes`, { scopes: rules.map((r) => ({ scope_kind: r.scope_kind, scope_id: r.scope_kind === 'firm' ? null : Number(r.scope_id) })) }),
    onSuccess: () => {
      setDirty(false);
      queryClient.invalidateQueries({ queryKey: ['admin', 'users'] });
      toast.success('Access saved');
    },
    onError: (error) => setProblem(errorMessage(error)),
  });

  const submit = () => {
    if (rules.some((r) => r.scope_kind !== 'firm' && !r.scope_id)) {
      setProblem('Choose which record each rule covers, or remove the unfinished rule.');
      return;
    }
    save.mutate();
  };

  return (
    <section className="admin-section" aria-labelledby="admin-access-title">
      <h2 id="admin-access-title">Access</h2>
      <p className="admin-section__lede">
        Limit this user to specific clients. A user with no rules sees every client; with rules, they see only the accounts the rules cover.
      </p>

      {rules.length ? (
        <ol className="admin-rules">
          {rules.map((rule, index) => {
            const kind = scopeKind(rule.scope_kind) || SCOPE_KINDS[0];
            const n = index + 1;
            return (
              <li key={rule.key} className="admin-rules__row">
                <Select aria-label={`Rule ${n}: covers`} value={rule.scope_kind} options={KIND_OPTIONS} onChange={(value) => change(rule.key, { scope_kind: value, scope_id: null, label: undefined })} />
                {kind.resource ? (
                  <RefPicker
                    key={kind.kind}
                    aria-label={`Rule ${n}: which ${kind.label.toLowerCase()}`}
                    resource={kind.resource}
                    value={rule.scope_id}
                    label={rule.label}
                    placeholder={`Search for a ${kind.label.toLowerCase()}`}
                    clearable={false}
                    onChange={(id, option) => change(rule.key, { scope_id: id, label: option ? option.label : undefined })}
                  />
                ) : (
                  <span className="muted">Every client of the firm</span>
                )}
                <Button
                  size="sm"
                  variant="quiet"
                  aria-label={`Remove rule ${n}`}
                  onClick={() => {
                    setRules((current) => current.filter((r) => r.key !== rule.key));
                    setDirty(true);
                    setProblem('');
                  }}
                >
                  Remove
                </Button>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="admin-rules__none">No rules. This user sees every client.</p>
      )}

      {problem ? (
        <p className="admin-notice admin-notice--error" role="alert">
          {problem}
        </p>
      ) : null}

      <div className="admin-form__actions admin-form__actions--flush">
        <Button
          onClick={() => {
            setRules((current) => [...current, { key: nextKey.current++, scope_kind: 'account', scope_id: null, label: undefined }]);
            setDirty(true);
          }}
        >
          Add rule
        </Button>
        <Button onClick={submit} busy={save.isPending} disabled={!dirty}>
          Save access
        </Button>
        {dirty ? <span className="muted">Unsaved changes</span> : null}
      </div>
    </section>
  );
}
