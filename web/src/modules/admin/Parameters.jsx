import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { hasRole, useAuth } from '../../lib/auth.jsx';
import { humanize } from '../../lib/format.js';
import { BarChart3, BookOpen, Building2, Check, CirclePlay, FileText, Landmark, Receipt, ShieldCheck, ShoppingCart, SlidersHorizontal } from 'lucide-react';
import { Button, Card, ConfirmDialog, DateInput, Dialog, EmptyState, ErrorState, Field, NumberInput, PageHeader, Select, SkeletonText, Switch, Textarea, TextInput, cx, useToast } from '../../ui';
import { SecurityPosture, useSecurityPosture } from './SecurityPosture.jsx';
import './admin.css';

/** How long the "Saved" mark stays beside a control. */
const SAVED_MS = 2500;

/** `[{ value, label }]` from whatever shape the parameter's options were stored in. */
function selectOptions(options, current) {
  const list = Array.isArray(options) ? options.map((o) => (o !== null && typeof o === 'object' ? { value: String(o.value), label: o.label ?? humanize(o.value) } : { value: String(o), label: humanize(o) })) : [];
  if (current && !list.some((o) => o.value === current)) list.unshift({ value: current, label: humanize(current) });
  return list;
}

/**
 * Settings that weaken a control. `confirm(next, stored, { production })` returns what to ask before the value is
 * saved (or null), `note(stored, { production })` the warning that stays beside the setting while it is that way.
 * Both are advice: the administrator can still save.
 */
const RISKY = {
  second_approval_required: {
    confirm: (next) => (next === 'false' ? {
      title: 'Turn off the second approver?',
      message: 'Fee credit notes, cancelling a posted fee run, superseding a published NAV, deleting a posted import batch and paying a fund distribution will then be done by one person alone, without anyone else approving. Requests already waiting stay as they are. The change is recorded in the audit log with your name.',
      confirmLabel: 'Turn it off', cancelLabel: 'Keep it on', destructive: true,
    } : null),
    note: (stored) => (stored === 'false' ? 'Off: these actions are done by one person alone. Keeping this on is recommended.' : null),
  },
  mfa_required_roles: {
    confirm: (next, stored, { production }) => (production && next === '' && stored !== '' ? {
      title: 'Make two-step sign-in optional for everyone?',
      message: 'This server runs in production mode. With no role listed, nobody has to use two-step sign-in, administrators included. Requiring it at least for admin is recommended. You can still save this.',
      confirmLabel: 'Make it optional', cancelLabel: 'Keep the roles',
    } : null),
    note: (stored, { production }) => (production && stored === '' ? 'No role has to use two-step sign-in. Requiring it at least for admin is recommended in production.' : null),
  },
};

const shownValue = (v) => (v === '' || v === null || v === undefined ? 'empty' : v === 'true' ? 'on' : v === 'false' ? 'off' : v);

/** Ask for a parameter change that a second person approves (when parameter changes need approval). */
function ChangeRequestDialog({ parameter, value, onClose, onSent }) {
  const toast = useToast();
  const [reason, setReason] = useState('');
  const ask = useMutation({
    mutationFn: () => api.post(`/admin/parameters/${parameter.id}/change-request`, { value, reason: reason.trim() }),
    onSuccess: (out) => {
      toast.success(out?.pending_approval ? 'Change sent for approval' : 'Parameter saved');
      onSent(out);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  return (
    <Dialog
      open
      onClose={onClose}
      size="md"
      title="Ask for this change"
      description={`Changes to parameters need a second approver. A checker or another administrator approves it in the approvals inbox; until then ${parameter.key} stays ${shownValue(parameter.value ?? '')}.`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => ask.mutate()} disabled={!reason.trim()} busy={ask.isPending}>Send for approval</Button>
        </>
      )}
    >
      <div className="stack">
        <p>Change <strong>{parameter.description || parameter.key}</strong> from {shownValue(parameter.value ?? '')} to <strong>{shownValue(value)}</strong>.</p>
        <Field label="Reason" required help="Why the change is needed. The approver sees it.">
          <Textarea value={reason} onChange={setReason} rows={3} />
        </Field>
      </div>
    </Dialog>
  );
}

function ParameterRow({ parameter, canEdit, production = false }) {
  const queryClient = useQueryClient();
  const risky = RISKY[parameter.key];
  const [confirming, setConfirming] = useState(null); // { value, ...what to ask }
  const stored = parameter.value ?? '';
  const [draft, setDraft] = useState(stored);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const [asking, setAsking] = useState(null); // the value to ask approval for
  const [waiting, setWaiting] = useState(null); // the value sent for approval
  const savedTimer = useRef(null);
  useEffect(() => () => clearTimeout(savedTimer.current), []);
  const labelId = `admin-param-${parameter.id}`;

  // What was last sent, so Enter followed by the blur it causes saves only once.
  const sent = useRef(stored);

  useEffect(() => {
    setDraft(stored);
    sent.current = stored;
  }, [stored]);

  const save = useMutation({
    mutationFn: (value) => api.put(`/parameters/${parameter.id}`, { value }),
    onSuccess: (saved, value) => {
      setError('');
      // Put the saved row in the list at once so the editor does not flicker back.
      queryClient.setQueryData(['admin', 'parameters'], (data) => (data && Array.isArray(data.rows) ? { ...data, rows: data.rows.map((r) => (r.id === parameter.id ? { ...r, ...(saved || {}), value: saved && saved.value !== undefined ? saved.value : value } : r)) } : data));
      queryClient.invalidateQueries({ queryKey: ['resource', 'parameters'] });
      queryClient.invalidateQueries({ queryKey: ['admin', 'security-posture'] });
      // Said beside the control, where the eye already is, rather than in a toast.
      setSaved(true);
      clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setSaved(false), SAVED_MS);
    },
    onError: (err, value) => {
      setSaved(false);
      sent.current = stored;
      // Changes need a second approver: ask for this one instead of saving it.
      if (err?.code === 'needs_second_approval') {
        setError('');
        setAsking(value);
        return;
      }
      // The server checks the value against the parameter's type; its message says what is wrong ("Must be a whole number").
      setError(errorMessage(err));
    },
  });

  const send = (next) => {
    sent.current = next;
    save.mutate(next);
  };
  const commit = (value) => {
    const next = String(value).trim();
    if (next === sent.current) return;
    // A change that weakens a control is asked about first; nothing is sent until it is confirmed.
    const ask = risky?.confirm(next, stored, { production });
    if (ask) setConfirming({ ...ask, value: next });
    else send(next);
  };
  const note = !error && risky ? risky.note(stored, { production }) : null;

  const common = { 'aria-labelledby': labelId, 'aria-invalid': error ? true : undefined, disabled: !canEdit || save.isPending };
  const typing = {
    ...common,
    value: draft,
    onChange: (value) => {
      setDraft(value);
      setError('');
    },
    onBlur: () => commit(draft),
    onKeyDown: (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commit(draft);
      } else if (e.key === 'Escape' && draft !== stored) {
        e.stopPropagation();
        setDraft(stored);
        setError('');
      }
    },
  };
  // Choices save the moment they are made; there is nothing to finish typing.
  const choose = (value) => {
    setDraft(value);
    commit(value);
  };

  let editor;
  const options = parameter.data_type === 'select' ? selectOptions(parameter.options, stored) : [];
  const long = parameter.data_type === 'text' && String(stored).length > 60;
  switch (parameter.data_type) {
    case 'boolean':
      editor = <Switch {...common} checked={draft === 'true'} onChange={(checked) => choose(checked ? 'true' : 'false')} />;
      break;
    case 'integer':
      editor = <NumberInput {...typing} integer />;
      break;
    case 'decimal':
      editor = <NumberInput {...typing} />;
      break;
    case 'date':
      editor = <DateInput {...typing} />;
      break;
    case 'select':
      editor = options.length > 1 ? <Select {...common} value={draft} options={options} onChange={choose} /> : <TextInput {...typing} />;
      break;
    default:
      // A paragraph (a disclaimer, a footer) gets room to be read; Enter adds a line there, so it saves on leaving.
      editor = long ? <Textarea {...typing} onKeyDown={(e) => e.key === 'Escape' && typing.onKeyDown(e)} rows={4} /> : <TextInput {...typing} />;
  }

  const compact = parameter.data_type === 'boolean';
  return (
    <li className={cx('admin-param', long && 'admin-param--wide')}>
      <div className="admin-param__label">
        <span id={labelId}>{parameter.description || humanize(parameter.key)}</span>
        {parameter.description ? <span className="admin-param__key">{parameter.key}</span> : null}
      </div>
      <div className={cx('admin-param__editor', compact && 'admin-param__editor--inline')}>
        <span className="admin-param__state" aria-live="polite">
          {saved && !error ? (
            <span className="admin-param__saved">
              <Check size={12} strokeWidth={2.25} aria-hidden="true" />
              Saved
            </span>
          ) : null}
        </span>
        {editor}
        {error ? (
          <p className="admin-param__error" role="alert">
            Not saved. {error}
          </p>
        ) : null}
        {note ? <p className="admin-param__warning" role="note">{note}</p> : null}
        {waiting !== null && !error ? <p className="admin-param__warning" role="note">Waiting for approval: {shownValue(waiting)}</p> : null}
      </div>
      {asking !== null ? (
        <ChangeRequestDialog
          parameter={parameter}
          value={asking}
          onClose={() => { setAsking(null); setDraft(stored); }}
          onSent={(out) => {
            setAsking(null);
            setDraft(stored);
            if (out?.pending_approval) setWaiting(asking);
            else queryClient.invalidateQueries({ queryKey: ['admin', 'parameters'] });
          }}
        />
      ) : null}
      {risky ? (
        <ConfirmDialog
          open={Boolean(confirming)} title={confirming?.title || ''} message={confirming?.message || ''} destructive={Boolean(confirming?.destructive)}
          confirmLabel={confirming?.confirmLabel || 'Save'} cancelLabel={confirming?.cancelLabel || 'Cancel'}
          onConfirm={() => {
            send(confirming.value);
            setConfirming(null);
          }}
          onCancel={() => {
            setDraft(stored);
            setConfirming(null);
          }}
        />
      ) : null}
    </li>
  );
}

const AREA_ICONS = { General: Building2, Accounting: BookOpen, Compliance: ShieldCheck, Security: ShieldCheck, Fees: Receipt, Funds: Landmark, Performance: BarChart3, Processing: CirclePlay, Reports: FileText, Trading: ShoppingCart };

/** System parameters by area, each edited in place. */
export function Parameters() {
  const { user } = useAuth();
  const canEdit = hasRole(user, 'admin');
  // The server gives the posture to administrators only, so nobody else asks for it.
  const posture = useSecurityPosture(canEdit);
  const production = Boolean(posture.data?.production);
  const parameters = useQuery({
    queryKey: ['admin', 'parameters'],
    queryFn: () => api.get('/parameters', { pageSize: 500, sort: 'category', dir: 'asc' }),
  });

  const groups = useMemo(() => {
    const byArea = new Map();
    for (const row of parameters.data?.rows || []) {
      const area = row.category || 'General';
      if (!byArea.has(area)) byArea.set(area, []);
      byArea.get(area).push(row);
    }
    return [...byArea.entries()].map(([area, rows]) => ({ area, rows: [...rows].sort((a, b) => a.id - b.id) }));
  }, [parameters.data]);

  const header = (
    <PageHeader
      title="Parameters"
      description={canEdit ? 'Settings for the whole firm. A change saves when you leave the field or press Enter, and applies at once.' : 'Settings for the whole firm. Only an administrator can change them.'}
    />
  );

  if (parameters.isPending) {
    return (
      <>
        {header}
        <div className="admin-params" role="status">
          <span className="visually-hidden">Loading parameters</span>
          {[3, 2].map((n, i) => (
            <Card key={i} padded aria-hidden="true">
              <SkeletonText lines={n + 1} />
            </Card>
          ))}
        </div>
      </>
    );
  }
  if (parameters.error) {
    return (
      <>
        {header}
        <ErrorState error={parameters.error} title="The parameters could not be loaded" onRetry={parameters.refetch} />
      </>
    );
  }
  if (!groups.length) {
    return (
      <>
        {header}
        <EmptyState icon={SlidersHorizontal} title="No parameters are defined" description="Parameters are created when the database is set up. Run the migrations, then reload this page." />
      </>
    );
  }

  return (
    <>
      {header}
      <div className="admin-params">
        {canEdit ? <SecurityPosture posture={posture} /> : null}
        {groups.map(({ area, rows }) => (
          <Card key={area} title={area} icon={AREA_ICONS[area] || SlidersHorizontal} description={rows.length === 1 ? '1 setting' : `${rows.length} settings`} flush>
            <ul className="admin-params__list">
              {rows.map((parameter) => (
                <ParameterRow key={parameter.id} parameter={parameter} canEdit={canEdit} production={production} />
              ))}
            </ul>
          </Card>
        ))}
      </div>
    </>
  );
}
