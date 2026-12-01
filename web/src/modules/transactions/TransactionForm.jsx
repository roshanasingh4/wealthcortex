import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatQty, humanize, today } from '../../lib/format.js';
import { Button, DateInput, ErrorState, Field, NumberInput, PageHeader, RefPicker, Spinner, TextInput, Textarea, useToast } from '../../ui';
import { AccountPicker } from './AccountPicker.jsx';
import { PreviewPanel } from './PreviewPanel.jsx';
import { SecurityPicker } from './SecurityPicker.jsx';
import { cmp, isZero } from './lib/decimal.js';
import { EMPTY_VALUES, autoGross, buildPayload, fieldLabel, missingFields } from './lib/payload.js';
import { ENTRY_FAMILIES, familyForType, fieldsFor, labelsFor, typesForFamily } from './lib/txnTypes.js';
import './transactions.css';

const KNOWN_FIELDS = new Set(Object.keys(EMPTY_VALUES).concat(['reason', 'type']));

function useDebounced(value, delay) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

/** A row of mutually exclusive choices: native radios, so arrow keys move between them. */
function Segmented({ label, name, options, value, onChange }) {
  return (
    <fieldset className="transactions-segmented">
      <legend className="visually-hidden">{label}</legend>
      {options.map((option) => (
        <label key={option.value} className={['transactions-segmented__item', option.value === value && 'is-selected'].filter(Boolean).join(' ')}>
          <input type="radio" name={name} value={option.value} checked={option.value === value} onChange={() => onChange(option.value)} />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}

const fromTxn = (txn) => ({
  ...EMPTY_VALUES,
  account_id: txn.account_id,
  security_id: txn.security_id,
  trade_date: txn.trade_date || '',
  settle_date: txn.settle_date || '',
  quantity: !isZero(txn.quantity) ? formatQty(txn.quantity, { maxDecimals: 6 }).replace(/,/g, '') : '',
  price: !isZero(txn.price) ? formatQty(txn.price, { maxDecimals: 6 }).replace(/,/g, '') : '',
  gross_amount: formatQty(txn.gross_amount, { maxDecimals: 4 }).replace(/,/g, ''),
  brokerage: !isZero(txn.brokerage) ? formatQty(txn.brokerage).replace(/,/g, '') : '',
  taxes: !isZero(txn.taxes) ? formatQty(txn.taxes).replace(/,/g, '') : '',
  other_charges: !isZero(txn.other_charges) ? formatQty(txn.other_charges).replace(/,/g, '') : '',
  accrued_interest: !isZero(txn.accrued_interest) ? formatQty(txn.accrued_interest).replace(/,/g, '') : '',
  broker_id: txn.broker_id,
  capital_treatment: txn.capital_treatment || null,
  cost_override: txn.cost_override ? formatQty(txn.cost_override).replace(/,/g, '') : '',
  acquired_date: txn.acquired_date || '',
  external_ref: txn.external_ref || '',
  narration: txn.narration || '',
});

/**
 * Transaction entry. `/transactions/new` posts a new transaction (prefill with
 * ?account_id=&security_id=&type=); `/transactions/:id/amend` loads one and
 * saves with PUT, which reverses the original and posts the replacement.
 */
export function TransactionForm() {
  const { id: amendId } = useParams();
  const amending = Boolean(amendId);
  const [search] = useSearchParams();
  const coverage = useCoverage();
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();
  const formRef = useRef(null);

  const prefill = useRef({ account_id: search.get('account_id'), security_id: search.get('security_id'), type: (search.get('type') || '').toUpperCase() }).current;
  const [familyId, setFamilyId] = useState('equity');
  const [typeCode, setTypeCode] = useState(prefill.type || 'BUY');
  const [values, setValues] = useState(() => ({
    ...EMPTY_VALUES,
    account_id: prefill.account_id ? Number(prefill.account_id) : null,
    security_id: prefill.security_id ? Number(prefill.security_id) : null,
    trade_date: coverage.as_of || today(),
  }));
  const [grossEdited, setGrossEdited] = useState(false);
  const [security, setSecurity] = useState(null);
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState({});
  const [formError, setFormError] = useState(null);
  const [savedCount, setSavedCount] = useState(0);
  const familyChosen = useRef(false);

  const types = useQuery({ queryKey: ['txn-types'], queryFn: () => api.get('/txn-types'), staleTime: 5 * 60 * 1000 });
  const original = useQuery({ queryKey: ['transaction', amendId], queryFn: () => api.get(`/transactions/${amendId}`), enabled: amending });

  const allTypes = types.data || [];
  const type = allTypes.find((t) => t.code === typeCode) || null;
  const familyTypes = typesForFamily(allTypes, familyId);
  const set = (patch) => setValues((v) => ({ ...v, ...patch }));

  // Amend: load the original into the form once.
  const loaded = useRef(false);
  useEffect(() => {
    if (!amending || !original.data || loaded.current) return;
    loaded.current = true;
    setValues(fromTxn(original.data));
    setTypeCode(original.data.type_code);
    setGrossEdited(true);
  }, [amending, original.data]);

  // A security that arrived as an id (prefill or amend) is looked up for its family and price.
  const securityInfo = useQuery({
    queryKey: ['security-full', values.security_id],
    queryFn: () => api.get(`/securities/${values.security_id}/full`),
    enabled: Boolean(values.security_id) && (!security || security.id !== values.security_id),
  });
  useEffect(() => {
    const s = securityInfo.data;
    if (s && s.id === values.security_id) setSecurity({ id: s.id, code: s.code, name: s.name, isin: s.isin, family: s.family, price: s.latest_price?.close ?? null, price_date: s.latest_price?.date ?? null });
  }, [securityInfo.data, values.security_id]);

  // Open under the family that fits a prefilled type and security, until the user picks one.
  const wantsFamily = Boolean(prefill.type) || amending;
  useEffect(() => {
    if (familyChosen.current || !wantsFamily || !type) return;
    if (values.security_id && !security) return;
    setFamilyId(familyForType(type, security?.family));
    familyChosen.current = true;
  }, [wantsFamily, type, security, values.security_id]);

  const chooseFamily = (next) => {
    familyChosen.current = true;
    setFamilyId(next);
    const offered = typesForFamily(allTypes, next);
    if (!offered.some((t) => t.code === typeCode)) setTypeCode(offered[0]?.code || '');
    const allowed = ENTRY_FAMILIES.find((f) => f.id === next)?.securities || [];
    if (security && allowed.length && !allowed.includes(security.family)) {
      set({ security_id: null });
      setSecurity(null);
    }
    setErrors({});
  };

  const securityFamily = security && security.id === values.security_id ? security.family : null;
  const show = fieldsFor(type, { familyId, securityFamily });
  const labels = labelsFor(type);
  const family = ENTRY_FAMILIES.find((f) => f.id === familyId);

  const account = useQuery({
    queryKey: ['account-full', values.account_id],
    queryFn: () => api.get(`/accounts/${values.account_id}/full`),
    enabled: Boolean(values.account_id),
  });
  const cash = useQuery({
    queryKey: ['valuation', 'accounts', { scope_kind: 'account', scope_id: values.account_id }, savedCount],
    queryFn: () => api.get('/valuation/accounts', { scope_kind: 'account', scope_id: values.account_id }),
    enabled: Boolean(values.account_id),
  });
  const holding = useQuery({
    queryKey: ['valuation', 'holdings', { scope_kind: 'account', scope_id: values.account_id, group_by: 'none' }, savedCount],
    queryFn: () => api.get('/valuation/holdings', { scope_kind: 'account', scope_id: values.account_id, group_by: 'none' }),
    enabled: Boolean(values.account_id) && Boolean(values.security_id) && show.security,
  });

  const cashBalance = cash.data?.rows?.[0]?.cash ?? null;
  const held = holding.data?.rows?.find((row) => row.security_id === values.security_id)?.quantity ?? (holding.data ? '0' : null);
  const defaultTreatment = account.data?.default_capital_treatment || 'cash';
  const treatment = values.capital_treatment || defaultTreatment;

  const worked = autoGross(type, values);
  const gross = show.grossIsAmount || grossEdited ? values.gross_amount : worked;
  const context = { familyId, securityFamily, grossEdited: grossEdited && values.gross_amount !== '' && (worked === '' || cmp(values.gross_amount, worked) !== 0), defaultTreatment };
  const payload = useMemo(() => buildPayload(type, values, context), [type, values, familyId, securityFamily, grossEdited, worked, defaultTreatment]); // eslint-disable-line react-hooks/exhaustive-deps
  const missing = missingFields(type, values, context);

  const payloadKey = JSON.stringify(payload);
  const settledKey = useDebounced(payloadKey, 300);
  const preview = useQuery({
    queryKey: ['transaction-preview', settledKey, amendId || null],
    // An amendment is previewed as it will be saved: with the original taken out first.
    queryFn: ({ signal }) => api.post('/transactions/preview', amending ? { ...JSON.parse(settledKey), amends_txn_id: Number(amendId) } : JSON.parse(settledKey), { signal }),
    enabled: !missing.length && settledKey !== 'null',
    retry: false,
    gcTime: 0,
    staleTime: 0,
    placeholderData: keepPreviousData,
  });
  const previewPending = !missing.length && (settledKey !== payloadKey || preview.isFetching);

  const resetForNext = () => {
    setValues((v) => ({ ...EMPTY_VALUES, account_id: v.account_id, trade_date: v.trade_date, broker_id: v.broker_id }));
    setSecurity(null);
    setGrossEdited(false);
    setErrors({});
    setFormError(null);
    setSavedCount((n) => n + 1);
    // Back to the first empty field so the next entry starts from the keyboard.
    setTimeout(() => {
      const next = formRef.current?.querySelector('[data-entry-start] input:not(:disabled)');
      if (next) next.focus();
    }, 0);
  };

  const save = useMutation({
    mutationFn: ({ body }) => (amending ? api.put(`/transactions/${amendId}`, { ...body, reason: reason.trim() }) : api.post('/transactions', body)),
    onSuccess: (result, { another }) => {
      for (const key of ['transactions', 'transaction', 'valuation', 'accounting']) queryClient.invalidateQueries({ queryKey: [key] });
      toast.success(amending ? 'Transaction amended' : 'Transaction saved');
      if (another) resetForNext();
      else navigate(`/transactions/${result.txn.id}`);
    },
    onError: (error) => {
      const byField = fieldErrors(error);
      setErrors(byField);
      const unplaced = Object.entries(byField).filter(([path]) => !KNOWN_FIELDS.has(path)).map(([path, message]) => `${fieldLabel(path)}: ${message}`);
      setFormError([errorMessage(error), ...unplaced].join(' '));
      toast.error(errorMessage(error));
    },
  });

  const submit = (another = false) => {
    if (save.isPending) return;
    const local = {};
    if (!type) local.type = 'Choose a transaction type';
    if (!values.account_id) local.account_id = 'Choose an account';
    if (!values.trade_date) local.trade_date = 'Give the trade date';
    if (show.securityRequired && !values.security_id) local.security_id = 'Choose a security';
    if (amending && !reason.trim()) local.reason = 'Say why this is being changed';
    if (Object.keys(local).length) {
      setErrors(local);
      setFormError('Fill in the fields marked below, then save again.');
      return;
    }
    setErrors({});
    setFormError(null);
    save.mutate({ body: payload, another });
  };

  if (types.error) return <ErrorState error={types.error} onRetry={types.refetch} title="Transaction types could not be loaded" />;
  if (amending && original.error) {
    return (
      <>
        <PageHeader title={`Amend transaction ${amendId}`} back={{ to: '/transactions', label: 'transactions' }} />
        <ErrorState error={original.error} onRetry={original.refetch} title="This transaction could not be loaded" />
      </>
    );
  }
  if (types.isPending || (amending && original.isPending)) return <Spinner label="Loading the entry form" />;
  if (amending && original.data.status !== 'posted') {
    return <ErrorState error="This transaction has been reversed, so it can no longer be amended. Enter a new transaction instead." title="Nothing to amend" />;
  }

  const accountHelp = !values.account_id
    ? 'Search by account code or name'
    : account.isPending || cash.isPending
      ? 'Loading status and cash balance'
      : [account.data ? humanize(account.data.status) : null, cashBalance !== null ? `Cash balance ${formatMoney(cashBalance)}` : null].filter(Boolean).join(' · ');
  const securityHelp = !values.security_id || !security
    ? family?.securities.length ? `Showing ${family.label.toLowerCase()} securities` : undefined
    : [
        security.price ? `Latest price ${formatQty(security.price, { minDecimals: 2 })} on ${formatDate(security.price_date)}` : 'No price on record',
        values.account_id && held !== null ? `Holding in this account ${formatQty(held)}` : null,
      ].filter(Boolean).join(' · ');

  const number = (key, label, extra = {}) => (
    <Field label={label} error={errors[key]} {...extra.field}>
      <NumberInput value={values[key]} allowNegative={false} onChange={(v) => set({ [key]: v })} {...extra.input} />
    </Field>
  );

  return (
    <>
      <PageHeader
        title={amending ? `Amend transaction ${amendId}` : 'New transaction'}
        back={amending ? { to: `/transactions/${amendId}`, label: 'the transaction' } : { to: '/transactions', label: 'transactions' }}
        description={amending ? 'Saving reverses the original and posts this in its place. The replacement gets a new number.' : 'Enter saves. Ctrl or Cmd with Enter saves and keeps the account, date and broker for the next entry.'}
      />
      <div className="transactions-entry">
        <form
          ref={formRef}
          className="transactions-entry__form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            submit(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !amending) {
              e.preventDefault();
              submit(true);
            }
          }}
        >
          <Segmented label="Transaction family" name="txn-family" value={familyId} onChange={chooseFamily} options={ENTRY_FAMILIES.map((f) => ({ value: f.id, label: f.label }))} />
          {familyTypes.length ? (
            <Segmented
              label="Transaction type"
              name="txn-type"
              value={typeCode}
              onChange={(code) => {
                setTypeCode(code);
                setErrors({});
              }}
              options={familyTypes.map((t) => ({ value: t.code, label: t.name }))}
            />
          ) : (
            <p className="muted">No transaction types of this family can be entered by hand.</p>
          )}
          {errors.type ? <p className="transactions-entry__alert" role="alert">{errors.type}</p> : null}

          <div className="transactions-entry__grid">
            {/* Dates come first so the keyboard path from account to figures has no date fields in it. */}
            <Field label="Trade date" required error={errors.trade_date}>
              <DateInput value={values.trade_date} onChange={(v) => set({ trade_date: v })} />
            </Field>
            <Field label="Settle date" error={errors.settle_date}>
              <DateInput value={values.settle_date} min={values.trade_date || undefined} onChange={(v) => set({ settle_date: v })} />
            </Field>
            <span className="transactions-entry__gap" aria-hidden="true" />
            <Field label="Account" required error={errors.account_id} help={accountHelp} className="transactions-entry__wide">
              <AccountPicker
                value={values.account_id}
                selected={account.data ? { id: account.data.id, code: account.data.code, name: account.data.name } : undefined}
                onChange={(id) => set({ account_id: id, capital_treatment: null })}
                disabled={amending}
                clearable={false}
                autoFocus={!amending && !values.account_id}
              />
            </Field>
            {show.security ? (
              <div data-entry-start className="transactions-entry__wide">
                <Field label="Security" required={show.securityRequired} error={errors.security_id} help={securityHelp}>
                  <SecurityPicker
                    value={values.security_id}
                    selected={security || undefined}
                    families={family?.securities}
                    onChange={(id, option) => {
                      set({ security_id: id });
                      setSecurity(option);
                    }}
                  />
                </Field>
              </div>
            ) : null}
            {show.quantity ? number('quantity', 'Quantity', { field: { required: true } }) : null}
            {show.price ? number('price', 'Price', { field: { help: 'Per unit' } }) : null}
            {show.gross ? (
              <div data-entry-start={show.security ? undefined : ''}>
                <Field
                  label={labels.gross}
                  required={show.grossIsAmount}
                  error={errors.gross_amount}
                  help={show.grossIsAmount ? undefined : type?.family === 'derivative' ? 'Quantity × price × lot multiplier unless you type a figure' : context.grossEdited ? 'Typed over quantity × price' : 'Quantity × price; type to change it'}
                >
                  <NumberInput
                    value={gross}
                    allowNegative={false}
                    onChange={(v) => {
                      set({ gross_amount: v });
                      setGrossEdited(true);
                    }}
                    // Left empty, the field goes back to quantity × price.
                    onBlur={() => {
                      if (!show.grossIsAmount && values.gross_amount === '') setGrossEdited(false);
                    }}
                  />
                </Field>
              </div>
            ) : null}
            {show.brokerage ? number('brokerage', 'Brokerage') : null}
            {show.taxes ? number('taxes', labels.taxes) : null}
            {show.other_charges ? number('other_charges', labels.other_charges) : null}
            {show.accrued_interest ? number('accrued_interest', 'Accrued interest', { field: { help: 'Paid to the seller on a buy, received on a sell. Not part of cost' } }) : null}
            {show.cost_override ? number('cost_override', 'Total cost', { field: { help: 'Cost of the lot. Left blank, it is quantity × price' } }) : null}
            {show.acquired_date ? (
              <Field label="Original acquisition date" error={errors.acquired_date} help="Sets the holding period of the lot">
                <DateInput value={values.acquired_date} max={values.trade_date || undefined} onChange={(v) => set({ acquired_date: v })} />
              </Field>
            ) : null}
            {show.broker ? (
              <Field label="Broker" error={errors.broker_id}>
                <RefPicker resource="brokers" value={values.broker_id} onChange={(id) => set({ broker_id: id })} />
              </Field>
            ) : null}
            {show.capital_treatment ? (
              <div className="transactions-entry__wide">
                <p className="transactions-entry__label" id="txn-treatment-label">
                  How the money moves
                </p>
                <Segmented
                  label="How the money moves"
                  name="txn-treatment"
                  value={treatment}
                  onChange={(v) => set({ capital_treatment: v })}
                  options={[
                    { value: 'cash', label: "Paid from the account's cash" },
                    { value: 'capital', label: 'Brought in by the investor' },
                  ]}
                />
                {errors.capital_treatment ? <p className="transactions-entry__alert" role="alert">{errors.capital_treatment}</p> : null}
              </div>
            ) : null}
            <Field label="External reference" error={errors.external_ref} help="Contract note or bank reference. Must be unique in the account">
              <TextInput value={values.external_ref} onChange={(v) => set({ external_ref: v })} />
            </Field>
            <Field label="Narration" error={errors.narration}>
              <TextInput value={values.narration} onChange={(v) => set({ narration: v })} />
            </Field>
            {amending ? (
              <Field label="Reason for the change" required error={errors.reason} className="transactions-entry__wide">
                <Textarea rows={2} value={reason} onChange={setReason} />
              </Field>
            ) : null}
          </div>

          {formError ? (
            <p className="transactions-entry__alert" role="alert">
              {formError}
            </p>
          ) : null}
          <div className="transactions-entry__actions">
            <Button type="submit" variant="primary" busy={save.isPending && !save.variables?.another}>
              {amending ? 'Save amendment' : 'Save transaction'}
            </Button>
            {!amending ? (
              <Button onClick={() => submit(true)} busy={save.isPending && Boolean(save.variables?.another)}>
                Save and add another
              </Button>
            ) : null}
            <Button variant="quiet" onClick={() => navigate(amending ? `/transactions/${amendId}` : '/transactions')}>
              Cancel
            </Button>
          </div>
        </form>
        <PreviewPanel
          missing={missing}
          loading={previewPending}
          error={previewPending ? null : preview.error}
          result={preview.error && !previewPending ? null : preview.data}
          cash={cashBalance}
          cashBase={amending ? original.data?.net_amount : null}
          amending={amending}
        />
      </div>
    </>
  );
}
