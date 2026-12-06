import { useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatDate, formatMoney, formatQty, humanize, today } from '../../lib/format.js';
import { Banner, Button, DateInput, ErrorState, Field, FormActions, FormSection, Kbd, LinkButton, NumberInput, PageHeader, RefPicker, SegmentedControl, Skeleton, SkeletonText, TextInput, Textarea, cx, useFieldProps, useToast } from '../../ui';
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

/**
 * The transaction types of a family as a wrapping row of pills. One radio group: Tab
 * reaches the chosen type, the arrow keys move the choice, so a type is two keys away.
 */
function TypePicker({ options, value, onChange, ...rest }) {
  const props = useFieldProps(rest);
  const refs = useRef({});
  const hasValue = options.some((o) => o.value === value);
  const move = (e, index) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = options[(index + step + options.length) % options.length];
    onChange(next.value);
    const el = refs.current[next.value];
    if (el) el.focus();
  };
  return (
    <div role="radiogroup" className="transactions-types" {...props}>
      {options.map((option, index) => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            ref={(el) => {
              refs.current[option.value] = el;
            }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected || (!hasValue && index === 0) ? 0 : -1}
            className={cx('transactions-types__item', selected && 'is-selected')}
            onClick={() => onChange(option.value)}
            onKeyDown={(e) => move(e, index)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** The entry screen's shape while the types (and, when amending, the original) load. */
function EntrySkeleton() {
  return (
    <div className="transactions-entry" aria-busy="true">
      <span className="visually-hidden" role="status">
        Loading the entry form
      </span>
      <div className="transactions-entry__form" aria-hidden="true">
        {[2, 4, 5].map((lines) => (
          <div key={lines} className="transactions-entry__skeleton">
            <Skeleton width={140} height={16} />
            <SkeletonText lines={lines} />
          </div>
        ))}
      </div>
      <div className="transactions-entry__skeleton" aria-hidden="true">
        <Skeleton width={90} height={16} />
        <SkeletonText lines={5} />
      </div>
    </div>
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
  stt: !isZero(txn.stt) ? formatQty(txn.stt).replace(/,/g, '') : '',
  stamp_duty: !isZero(txn.stamp_duty) ? formatQty(txn.stamp_duty).replace(/,/g, '') : '',
  gst: !isZero(txn.gst) ? formatQty(txn.gst).replace(/,/g, '') : '',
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
  const alertRef = useRef(null);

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

  // A refusal is shown at the top of the form: bring it into view if the user saved from further down.
  useEffect(() => {
    if (formError && alertRef.current?.scrollIntoView) alertRef.current.scrollIntoView({ block: 'nearest' });
  }, [formError]);

  const types = useQuery({ queryKey: ['txn-types'], queryFn: () => api.get('/txn-types'), staleTime: 5 * 60 * 1000 });
  const original = useQuery({ queryKey: ['transaction', amendId], queryFn: () => api.get(`/transactions/${amendId}`), enabled: amending });

  const allTypes = types.data || [];
  const type = allTypes.find((t) => t.code === typeCode) || null;
  const familyTypes = typesForFamily(allTypes, familyId);
  // Changing a field clears the message that was shown under it.
  const set = (patch) => {
    setValues((v) => ({ ...v, ...patch }));
    setErrors((current) => {
      if (!Object.keys(patch).some((key) => current[key])) return current;
      const next = { ...current };
      for (const key of Object.keys(patch)) delete next[key];
      return next;
    });
  };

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

  // The usual settlement date for this instrument, offered while the field is empty; and the closing date of the books.
  const settlement = useQuery({
    queryKey: ['settlement-date', values.trade_date, values.security_id],
    queryFn: () => api.get('/transactions/settlement-date', { trade_date: values.trade_date, security_id: values.security_id || undefined }),
    enabled: Boolean(values.trade_date) && Boolean(show.quantity && show.gross) && !values.settle_date,
    staleTime: 5 * 60 * 1000,
  });
  const booksLock = useQuery({ queryKey: ['books-lock'], queryFn: () => api.get('/transactions/books-lock'), staleTime: 60 * 1000 });
  const lockedThrough = booksLock.data?.locked_through || null;
  const inClosedPeriod = Boolean(lockedThrough && values.trade_date && values.trade_date <= lockedThrough);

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
      const next = formRef.current?.querySelector('.transactions-entry__start input:not(:disabled)');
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

  const title = amending ? `Amend transaction ${amendId}` : 'New transaction';
  const back = amending ? { to: `/transactions/${amendId}`, label: 'the transaction' } : { to: '/transactions', label: 'transactions' };
  if (types.error) {
    return (
      <>
        <PageHeader title={title} back={back} />
        <ErrorState error={types.error} onRetry={types.refetch} title="Transaction types could not be loaded" />
      </>
    );
  }
  if (amending && original.error) {
    return (
      <>
        <PageHeader title={title} back={{ to: '/transactions', label: 'transactions' }} />
        <ErrorState error={original.error} onRetry={original.refetch} title="This transaction could not be loaded" />
      </>
    );
  }
  if (types.isPending || (amending && original.isPending)) {
    return (
      <>
        <PageHeader title={title} back={back} />
        <EntrySkeleton />
      </>
    );
  }
  if (amending && original.data.status !== 'posted') {
    return (
      <>
        <PageHeader title={title} back={back} />
        <ErrorState error="This transaction has been reversed, so it can no longer be amended. Enter a new transaction instead." title="Nothing to amend" />
      </>
    );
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

  const sttHelp = account.data?.stt_treatment === 'expense' ? 'Charged as an expense for this account: not part of cost or of the gain' : 'Part of cost on a buy; reduces proceeds on a sell';

  const number = (key, label, extra = {}) => (
    <Field label={label} error={errors[key]} {...extra.field}>
      <NumberInput value={values[key]} allowNegative={false} onChange={(v) => set({ [key]: v })} {...extra.input} />
    </Field>
  );

  const cancelTo = amending ? `/transactions/${amendId}` : '/transactions';

  return (
    <>
      <PageHeader
        title={title}
        back={back}
        description={amending ? 'Saving reverses the original and posts this in its place. The replacement gets a new number.' : 'Post one transaction. The preview shows its effect on cash, lots and the ledger before you save.'}
      />
      <div className="transactions-entry">
        <div className="transactions-entry__form">
          <div ref={alertRef} className="transactions-entry__alert">
            {formError ? (
              <Banner tone="error" title={amending ? 'The amendment was not saved' : 'The transaction was not saved'}>
                {formError}
              </Banner>
            ) : null}
          </div>
          <form
            id="transaction-entry"
            ref={formRef}
            className="transactions-entry__sections"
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
            <FormSection title="Type" description="The family decides which types and securities are offered." columns={1}>
              <Field label="Family">
                <SegmentedControl className="transactions-entry__families" aria-label="Transaction family" value={familyId} onChange={chooseFamily} options={ENTRY_FAMILIES.map((f) => ({ value: f.id, label: f.label }))} />
              </Field>
              <Field label="Transaction type" required error={errors.type}>
                {familyTypes.length ? (
                  <TypePicker
                    aria-label="Transaction type"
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
              </Field>
            </FormSection>

            <FormSection title="Trade" description="When it happened, in which account, and what was traded." columns={2}>
              {/* Dates come first so the keyboard path from account to figures has no date fields in it. */}
              <Field
                label="Trade date"
                required
                error={errors.trade_date || (inClosedPeriod ? `The books are closed up to ${formatDate(lockedThrough)}. Use a later date` : undefined)}
              >
                <DateInput value={values.trade_date} onChange={(v) => set({ trade_date: v })} />
              </Field>
              <Field
                label="Settle date"
                error={errors.settle_date}
                help={settlement.data?.settle_date && !values.settle_date ? `Usually ${formatDate(settlement.data.settle_date)} for this instrument` : undefined}
                action={
                  settlement.data?.settle_date && !values.settle_date ? (
                    <Button size="sm" variant="ghost" onClick={() => set({ settle_date: settlement.data.settle_date })}>
                      Use usual date
                    </Button>
                  ) : undefined
                }
              >
                <DateInput value={values.settle_date} min={values.trade_date || undefined} onChange={(v) => set({ settle_date: v })} />
              </Field>
              <Field label="Account" required error={errors.account_id} help={accountHelp} span="full">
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
                <Field label="Security" required={show.securityRequired} error={errors.security_id} help={securityHelp} span="full" className="transactions-entry__start">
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
              ) : null}
            </FormSection>

            <FormSection title="Amounts" description={show.grossIsAmount ? 'The amount that moves.' : 'Quantity, price and the charges on the contract note.'} columns={3}>
              {show.quantity ? number('quantity', 'Quantity', { field: { required: true } }) : null}
              {show.price ? number('price', 'Price', { field: { help: 'Per unit' } }) : null}
              {show.gross ? (
                <Field
                  label={labels.gross}
                  required={show.grossIsAmount}
                  error={errors.gross_amount}
                  className={show.security ? undefined : 'transactions-entry__start'}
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
              ) : null}
              {show.brokerage ? number('brokerage', 'Brokerage') : null}
              {show.taxes ? number('taxes', labels.taxes, show.tax_parts ? { field: { help: 'All taxes on the trade. Leave blank to add up the three below' } } : {}) : null}
              {show.tax_parts ? number('stt', 'of which transaction tax (STT)', { field: { help: sttHelp } }) : null}
              {show.tax_parts ? number('stamp_duty', 'of which stamp duty') : null}
              {show.tax_parts ? number('gst', 'of which GST') : null}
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
                <Field label="How the money moves" error={errors.capital_treatment} span="full">
                  <SegmentedControl
                    className="transactions-entry__choice"
                    aria-label="How the money moves"
                    value={treatment}
                    onChange={(v) => set({ capital_treatment: v })}
                    options={[
                      { value: 'cash', label: "Paid from the account's cash" },
                      { value: 'capital', label: 'Brought in by the investor' },
                    ]}
                  />
                </Field>
              ) : null}
            </FormSection>

            <FormSection title="Reference" description={amending ? 'How to find it again, and why it is changing.' : 'How to find it again.'} columns={2}>
              <Field label="External reference" error={errors.external_ref} help="Contract note or bank reference. Must be unique in the account">
                <TextInput value={values.external_ref} onChange={(v) => set({ external_ref: v })} />
              </Field>
              <Field label="Narration" error={errors.narration}>
                <TextInput value={values.narration} onChange={(v) => set({ narration: v })} />
              </Field>
              {amending ? (
                <Field label="Reason for the change" required error={errors.reason} span="full">
                  <Textarea rows={2} value={reason} onChange={setReason} />
                </Field>
              ) : null}
            </FormSection>
          </form>
          <FormActions
            wide
            className="transactions-entry__actions"
            start={
              amending ? undefined : (
                <span className="transactions-entry__keys">
                  <Kbd>Ctrl</Kbd>
                  <Kbd>Enter</Kbd>
                  <span>saves and starts the next entry</span>
                </span>
              )
            }
          >
            <LinkButton to={cancelTo} variant="ghost">
              Cancel
            </LinkButton>
            {!amending ? (
              <Button onClick={() => submit(true)} busy={save.isPending && Boolean(save.variables?.another)}>
                Save and add another
              </Button>
            ) : null}
            <Button type="submit" form="transaction-entry" variant="primary" busy={save.isPending && !save.variables?.another}>
              {amending ? 'Save amendment' : 'Save transaction'}
            </Button>
          </FormActions>
        </div>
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
