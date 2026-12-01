import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Plus, UserRound, Users, Wallet, X } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { SCOPE_KINDS, scopeKind } from '../../lib/coverage.jsx';
import { Banner, Button, Card, CardBody, CardFooter, CardHeader, Field, Popover, RefPicker, Select, useToast } from '../../ui';

const KIND_OPTIONS = SCOPE_KINDS.map((item) => ({ value: item.kind, label: item.label }));
const KIND_ICONS = { firm: Building2, account: Wallet, owner: UserRound, family_group: Users };

/** The name of the record a rule points at; rules loaded from the server carry only its id. */
function RuleLabel({ rule, kind }) {
  const known = rule.label;
  const record = useQuery({
    queryKey: ['admin', 'scope-label', kind.resource, rule.scope_id],
    queryFn: () => api.get(`/${kind.resource}/${rule.scope_id}`),
    enabled: !known && Boolean(kind.resource) && Boolean(rule.scope_id),
    staleTime: 300000,
    retry: false,
  });
  if (!kind.resource) return 'Every client';
  return known || record.data?.name || record.data?.label || `${kind.label} ${rule.scope_id}`;
}

/** The small form behind "Add rule": what the rule covers, then which record. */
function AddRule({ onAdd, close }) {
  const [kindKey, setKindKey] = useState('account');
  const [picked, setPicked] = useState(null);
  const kind = scopeKind(kindKey) || SCOPE_KINDS[0];
  const ready = !kind.resource || Boolean(picked);
  return (
    <div className="admin-addrule">
      <Field label="Covers">
        <Select
          value={kindKey}
          options={KIND_OPTIONS}
          onChange={(value) => {
            setKindKey(value || 'firm');
            setPicked(null);
          }}
        />
      </Field>
      {kind.resource ? (
        <Field label={`Which ${kind.label.toLowerCase()}`}>
          <RefPicker key={kind.kind} resource={kind.resource} value={picked ? picked.id : null} label={picked ? picked.label : undefined} placeholder={`Search for a ${kind.label.toLowerCase()}`} clearable={false} onChange={(id, option) => setPicked(id ? { id, label: option ? option.label : undefined } : null)} />
        </Field>
      ) : (
        <p className="admin-quiet">Every client of the firm.</p>
      )}
      <div className="admin-addrule__actions">
        <Button size="sm" variant="ghost" onClick={close}>
          Cancel
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!ready}
          onClick={() => {
            onAdd({ scope_kind: kind.kind, scope_id: kind.resource ? picked.id : null, label: kind.resource ? picked.label : undefined });
            close();
          }}
        >
          Add
        </Button>
      </div>
    </div>
  );
}

/**
 * The "Access" card of a user: which clients they may see. Each rule is a coverage kind and
 * the record it points at, shown as a chip; the whole list is saved at once.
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

  const add = (rule) => {
    const same = rules.some((r) => r.scope_kind === rule.scope_kind && String(r.scope_id ?? '') === String(rule.scope_id ?? ''));
    if (!same) setRules((current) => [...current, { key: nextKey.current++, ...rule }]);
    setDirty(true);
    setProblem('');
  };
  const remove = (key) => {
    setRules((current) => current.filter((r) => r.key !== key));
    setDirty(true);
    setProblem('');
  };

  return (
    <Card as="section" className="admin-access admin-inset" aria-labelledby="admin-access-title">
      <CardHeader id="admin-access-title" title="Access" description="Limit this user to specific clients. A user with no rules sees every client; with rules, only the accounts the rules cover." />
      <CardBody>
        {problem ? (
          <Banner tone="error" className="admin-access__problem">
            {problem}
          </Banner>
        ) : null}
        <div className="admin-rules">
          {rules.length ? (
            <ol className="admin-rules__list">
              {rules.map((rule, index) => {
                const kind = scopeKind(rule.scope_kind) || SCOPE_KINDS[0];
                const Icon = KIND_ICONS[kind.kind] || Users;
                return (
                  <li key={rule.key} className="admin-rule">
                    <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span className="admin-rule__kind">{kind.label}</span>
                    {kind.resource ? (
                      <span className="admin-rule__name">
                        <RuleLabel rule={rule} kind={kind} />
                      </span>
                    ) : null}
                    <button type="button" className="admin-rule__remove" aria-label={`Remove rule ${index + 1}`} onClick={() => remove(rule.key)}>
                      <X size={12} strokeWidth={2} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p className="admin-rules__none">No rules. This user sees every client.</p>
          )}
          <Popover label="Add an access rule" width={300} trigger={<Button size="sm" icon={Plus}>Add rule</Button>}>
            {({ close }) => <AddRule onAdd={add} close={close} />}
          </Popover>
        </div>
      </CardBody>
      <CardFooter className="admin-access__foot">
        <span className="admin-quiet">{dirty ? 'Unsaved changes' : rules.length === 1 ? '1 rule' : `${rules.length} rules`}</span>
        <Button size="sm" onClick={submit} busy={save.isPending} disabled={!dirty}>
          Save access
        </Button>
      </CardFooter>
    </Card>
  );
}
