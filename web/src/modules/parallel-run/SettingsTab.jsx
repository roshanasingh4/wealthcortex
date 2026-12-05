import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, errorMessage, fieldErrors } from '../../lib/api.js';
import {
  Badge, Banner, Button, Card, CellInput, CellSelect, DataTable, DateInput, ErrorState, Field, FormActions, FormSection, NumberInput, Select, SkeletonText, useToast,
} from '../../ui';
import { lotMethodOptions, typeLabel, unmappedTypes } from './util.js';

const text = (v) => (v === null || v === undefined ? '' : String(v));

/** Settings of a run: how lots are matched, the dates, how close two figures must be, and how the other system's words map to transaction types. */
export function SettingsTab({ run, meta, writer, onSaved }) {
  const toast = useToast();
  const settings = run.settings || {};
  const [lotMethod, setLotMethod] = useState(run.lot_method || 'fifo');
  const [openingDate, setOpeningDate] = useState(text(run.opening_date).slice(0, 10));
  const [values, setValues] = useState({
    as_of: text(settings.as_of), realised_from: text(settings.realised_from), realised_to: text(settings.realised_to),
    fee_rate_pct: text(settings.fee_rate_pct), fee_tax_pct: text(settings.fee_tax_pct),
  });
  const [tolerances, setTolerances] = useState(() => Object.fromEntries(Object.entries(run.tolerances || {}).map(([m, t]) => [m, { abs: text(t?.abs), rel: text(t?.rel) }])));
  const [typeMap, setTypeMap] = useState(() => ({ ...(settings.type_map || {}) }));
  const [errors, setErrors] = useState({});
  const [problem, setProblem] = useState('');
  const set = (key) => (value) => setValues((v) => ({ ...v, [key]: value }));

  const save = useMutation({
    mutationFn: (body) => api.put(`/parallel-runs/${run.id}`, body),
    onSuccess: (next) => {
      toast.success('Settings saved');
      onSaved(next);
    },
    onError: (error) => {
      setErrors(fieldErrors(error));
      setProblem(errorMessage(error));
    },
  });

  if (meta.isPending) return <Card padded><SkeletonText lines={8} /></Card>;
  if (meta.error) return <ErrorState error={meta.error} onRetry={meta.refetch} />;

  // The wordings to map: those already mapped, and those the last comparison could not place.
  const needs = unmappedTypes(run.issues);
  const wordings = [...new Set([...Object.keys(typeMap), ...needs.keys()])].map((key) => ({ key, wording: needs.get(key) || key, needed: needs.has(key) }));
  const typeOptions = (meta.data.txn_types || []).map((code) => ({ value: code, label: typeLabel(code) }));

  const submit = (event) => {
    event.preventDefault();
    setProblem('');
    setErrors({});
    const cleanTolerances = {};
    for (const [metric, t] of Object.entries(tolerances)) {
      const entry = {};
      if (t.abs !== '') entry.abs = t.abs;
      if (t.rel !== '') entry.rel = t.rel;
      if (Object.keys(entry).length) cleanTolerances[metric] = entry;
    }
    const nextSettings = { ...settings };
    for (const [key, value] of Object.entries(values)) {
      if (value === '') delete nextSettings[key];
      else nextSettings[key] = value;
    }
    nextSettings.type_map = Object.fromEntries(Object.entries(typeMap).filter(([, code]) => code));
    save.mutate({ lot_method: lotMethod, opening_date: openingDate || null, tolerances: cleanTolerances, settings: nextSettings });
  };

  const setTolerance = (metric, key) => (value) => setTolerances((all) => ({ ...all, [metric]: { abs: '', rel: '', ...all[metric], [key]: value } }));
  const off = !writer || save.isPending;

  return (
    <>
      <form id="parallel-run-settings" onSubmit={submit} noValidate className="stack">
        {problem ? <Banner tone="error" title="The settings were not saved">{problem}</Banner> : null}
        {!writer ? <Banner tone="neutral">Only operations and administrators can change these settings.</Banner> : null}

        <FormSection title="How the book is rebuilt" description="Use the conventions of the other system, so that what is left over is a real difference." columns={3}>
          <Field label="Lot-matching method" help="How sales are matched to purchases." error={errors.lot_method}>
            <Select value={lotMethod} onChange={setLotMethod} options={lotMethodOptions(meta.data.lot_methods)} disabled={off} />
          </Field>
          <Field label="Opening date" optional help="The date of the opening positions and cash." error={errors.opening_date}>
            <DateInput value={openingDate} onChange={setOpeningDate} disabled={off} />
          </Field>
          <Field label="Comparison date" optional help="Used for reported figures that carry no date of their own. Blank: the last date in the files." error={errors['settings.as_of']}>
            <DateInput value={values.as_of} onChange={set('as_of')} disabled={off} />
          </Field>
        </FormSection>

        <FormSection title="Realised gains and fees" description="The period realised gains are reported for, and how the other system charges fees." columns={4}>
          <Field label="Realised gains from" optional error={errors['settings.realised_from']}>
            <DateInput value={values.realised_from} onChange={set('realised_from')} disabled={off} />
          </Field>
          <Field label="Realised gains to" optional error={errors['settings.realised_to']}>
            <DateInput value={values.realised_to} onChange={set('realised_to')} disabled={off} />
          </Field>
          <Field label="Fee rate" optional help="Percent per year." error={errors['settings.fee_rate_pct']}>
            <NumberInput value={values.fee_rate_pct} onChange={set('fee_rate_pct')} allowNegative={false} disabled={off} />
          </Field>
          <Field label="Tax on fees" optional help="Percent of the fee." error={errors['settings.fee_tax_pct']}>
            <NumberInput value={values.fee_tax_pct} onChange={set('fee_tax_pct')} allowNegative={false} disabled={off} />
          </Field>
        </FormSection>

        <Card
          title="How close is a match"
          description="Two figures match when they differ by no more than the absolute amount, or by no more than the relative share of the figure (0.00001 is one thousandth of a percent). Leave a box blank to use the default."
          flush
        >
          <DataTable
            caption="Tolerance for each figure"
            frame={false}
            density="compact"
            maxHeight="none"
            rowKey="code"
            rows={meta.data.metrics || []}
            columns={[
              { key: 'label', label: 'Figure' },
              {
                key: 'abs', label: 'Absolute', align: 'right', width: 160,
                render: (m) => <CellInput numeric aria-label={`Absolute tolerance for ${m.label}`} value={tolerances[m.code]?.abs ?? ''} placeholder={m.abs} onChange={setTolerance(m.code, 'abs')} invalid={Boolean(errors[`tolerances.${m.code}.abs`])} disabled={off} />,
              },
              {
                key: 'rel', label: 'Relative', align: 'right', width: 160,
                render: (m) => <CellInput numeric aria-label={`Relative tolerance for ${m.label}`} value={tolerances[m.code]?.rel ?? ''} placeholder={m.rel} onChange={setTolerance(m.code, 'rel')} invalid={Boolean(errors[`tolerances.${m.code}.rel`])} disabled={off} />,
              },
              { key: 'defaults', label: 'Default', align: 'right', width: 200, render: (m) => <span className="num parallel-run-quiet">{m.abs} absolute, {m.rel} relative</span> },
            ]}
          />
        </Card>

        <Card
          title="Transaction types"
          description="The other system's wording for each kind of transaction is recognised where it can be. Wordings the last comparison could not place are listed here: choose the type each one means, save, and run the comparison again."
          flush
        >
          <DataTable
            caption="The other system's wordings and the transaction type each one means"
            frame={false}
            density="compact"
            maxHeight="none"
            rowKey="key"
            rows={wordings}
            columns={[
              { key: 'wording', label: 'Wording in the file' },
              {
                key: 'type', label: 'Means', width: 280,
                render: (w) => (
                  <CellSelect
                    aria-label={`Transaction type for ${w.wording}`}
                    value={typeMap[w.key] || ''}
                    onChange={(code) => setTypeMap((map) => ({ ...map, [w.key]: code }))}
                    placeholder="Choose a type"
                    options={typeOptions}
                    disabled={off}
                  />
                ),
              },
              { key: 'state', label: 'Status', width: 160, render: (w) => (typeMap[w.key] ? <Badge tone="positive">Mapped</Badge> : w.needed ? <Badge tone="warning">Needs a type</Badge> : <Badge variant="outline">Not mapped</Badge>) },
            ]}
            empty={{ title: 'Every wording was recognised', description: 'Nothing to map. If a comparison rejects a transaction type, it is listed here.' }}
          />
        </Card>
      </form>
      {writer ? (
        <FormActions start="Saving makes the last comparison out of date until it is run again.">
          <Button type="submit" form="parallel-run-settings" variant="primary" busy={save.isPending}>Save settings</Button>
        </FormActions>
      ) : null}
    </>
  );
}
