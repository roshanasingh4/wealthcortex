import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, errorMessage } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { formatMoney, formatQty, signClass, today } from '../../lib/format.js';
import { Button, ErrorState, PageHeader, Spinner, useToast } from '../../ui';
import { BATCH_COLUMNS, BATCH_TYPES, blankRow, isBlankRow, parsePaste, rowAmount, rowPayload } from './lib/batch.js';
import { plainError } from './lib/payload.js';
import './transactions.css';

const START_ROWS = 8;

function useDebounced(value, delay) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return settled;
}

const exact = (rows, code, ...fields) => (Array.isArray(rows) ? rows : []).find((row) => fields.some((f) => String(row[f] ?? '').toUpperCase() === code)) || null;

/** Looks up each distinct code once: { CODE: record | null }, absent while loading. */
function useCodeLookup(kind, codes) {
  const results = useQueries({
    queries: codes.map((code) => ({
      queryKey: ['batch-lookup', kind, code],
      queryFn: async () => {
        if (kind === 'account') return exact((await api.get('/clients/search', { q: code })).filter((r) => r.kind === 'account'), code, 'code');
        return exact(await api.get('/securities/search', { q: code }), code, 'code', 'isin');
      },
      staleTime: 60 * 1000,
      retry: false,
    })),
  });
  const map = {};
  codes.forEach((code, index) => {
    const result = results[index];
    if (result.isSuccess) map[code] = result.data;
    else if (result.isError) map[code] = null;
  });
  return map;
}

const distinct = (rows, key) => [...new Set(rows.map((row) => row[key].trim().toUpperCase()).filter(Boolean))].sort();

/**
 * A spreadsheet-like grid for many simple entries at once. Rows are checked one
 * by one with the preview route, then saved together (all or nothing) through
 * POST /api/transactions/batch.
 */
export function BatchEntry() {
  const coverage = useCoverage();
  const toast = useToast();
  const queryClient = useQueryClient();
  const defaultDate = coverage.as_of || today();
  const [rows, setRows] = useState(() => Array.from({ length: START_ROWS }, () => blankRow()));
  const [saveErrors, setSaveErrors] = useState({ rows: {}, general: null });

  const typesQuery = useQuery({ queryKey: ['txn-types'], queryFn: () => api.get('/txn-types'), staleTime: 5 * 60 * 1000 });
  const types = useMemo(() => (typesQuery.data || []).filter((t) => t.manual_entry && BATCH_TYPES.includes(t.code)), [typesQuery.data]);

  const settled = useDebounced(rows, 350);
  const accounts = useCodeLookup('account', distinct(settled, 'account'));
  const securities = useCodeLookup('security', distinct(settled, 'security'));
  const checks = settled.map((row) => rowPayload(row, types, { accounts, securities }));

  const previews = useQueries({
    queries: checks.map((check, index) => ({
      queryKey: ['transaction-preview', settled[index].key, check.body ? JSON.stringify(check.body) : null],
      queryFn: () => api.post('/transactions/preview', check.body),
      enabled: check.state === 'ready',
      retry: false,
      staleTime: 30 * 1000,
    })),
  });

  // Status per row key, from the debounced copy the checks were made on.
  const status = {};
  settled.forEach((row, index) => {
    const check = checks[index];
    const preview = previews[index];
    if (check.state === 'blank') status[row.key] = { state: 'blank' };
    else if (check.state === 'incomplete') status[row.key] = { state: 'incomplete', message: check.message };
    else if (check.state === 'checking' || preview.isPending) status[row.key] = { state: 'checking' };
    else if (preview.error) {
      const problem = plainError(preview.error);
      status[row.key] = { state: 'error', message: [problem.title, ...problem.lines].join('. ') };
    } else status[row.key] = { state: 'valid', body: check.body, net: preview.data?.txn?.net_amount };
  });
  const pendingEdit = settled !== rows;
  const validKeys = rows.filter((row) => !pendingEdit && status[row.key]?.state === 'valid').map((row) => row.key);
  const filledCount = rows.filter((row) => !isBlankRow(row)).length;

  const setCell = (key, column, value) => {
    setSaveErrors({ rows: {}, general: null });
    setRows((list) => list.map((row) => (row.key === key ? { ...row, [column]: value } : row)));
  };

  const paste = (event, rowIndex, columnIndex) => {
    const text = event.clipboardData?.getData('text') ?? '';
    if (!/[\t\n]/.test(text.trim())) return; // a single value pastes into the cell as usual
    event.preventDefault();
    const pasted = parsePaste(text, types, columnIndex);
    if (!pasted.length) return;
    setSaveErrors({ rows: {}, general: null });
    setRows((list) => {
      const next = [...list];
      pasted.forEach((cells, offset) => {
        const at = rowIndex + offset;
        next[at] = { ...(next[at] || blankRow()), ...cells };
      });
      if (!isBlankRow(next[next.length - 1])) next.push(blankRow());
      return next;
    });
    toast.info(`Pasted ${pasted.length} ${pasted.length === 1 ? 'row' : 'rows'}`);
  };

  const save = useMutation({
    mutationFn: (keys) => api.post('/transactions/batch', { transactions: keys.map((key) => status[key].body) }),
    onSuccess: (result, keys) => {
      for (const key of ['transactions', 'valuation', 'accounting']) queryClient.invalidateQueries({ queryKey: [key] });
      queryClient.removeQueries({ queryKey: ['transaction-preview'] });
      const count = result?.rows?.length ?? keys.length;
      toast.success(`${count} ${count === 1 ? 'transaction' : 'transactions'} saved`);
      setRows((list) => {
        const left = list.filter((row) => !keys.includes(row.key));
        while (left.length < START_ROWS) left.push(blankRow());
        return left;
      });
    },
    onError: (error, keys) => {
      // The server names the failing row as "Row N: ..." (N counts the rows sent) when it can.
      const byRow = {};
      const fromMessage = /^Row (\d+):\s*(.*)$/.exec(error.message || '');
      const n = (error.details || []).find((d) => d && d.row)?.row ?? (fromMessage ? Number(fromMessage[1]) : null);
      if (n && keys[n - 1]) byRow[keys[n - 1]] = fromMessage ? fromMessage[2] : error.message;
      setSaveErrors({ rows: byRow, general: n ? 'Nothing was saved: one row was refused. Fix or clear it and save again.' : `Nothing was saved. ${errorMessage(error)}` });
      toast.error('Nothing was saved');
    },
  });

  if (typesQuery.error) return <ErrorState error={typesQuery.error} onRetry={typesQuery.refetch} title="Transaction types could not be loaded" />;
  if (typesQuery.isPending) return <Spinner label="Loading the grid" />;

  const statusCell = (row) => {
    const refused = saveErrors.rows[row.key];
    if (refused) return <span className="num-neg">Refused: {refused}</span>;
    const s = pendingEdit ? (isBlankRow(row) ? { state: 'blank' } : { state: 'checking' }) : status[row.key] || { state: 'checking' };
    if (s.state === 'blank') return null;
    if (s.state === 'checking') return <span className="muted">Checking</span>;
    if (s.state === 'incomplete') return <span className="muted">{s.message}</span>;
    if (s.state === 'error') return <span className="num-neg">{s.message}</span>;
    return (
      <span>
        Ready, net cash <span className={signClass(s.net)}>{formatMoney(s.net, { sign: true })}</span>
      </span>
    );
  };

  return (
    <>
      <PageHeader
        title="Quick batch entry"
        back={{ to: '/transactions', label: 'transactions' }}
        description="Type or paste rows copied from a spreadsheet (tab-separated, in the column order below). Each row is checked on its own against what is already posted; all ready rows are saved together or not at all."
        actions={
          <Button variant="primary" busy={save.isPending} disabled={!validKeys.length} onClick={() => save.mutate(validKeys)}>
            {validKeys.length ? `Save all valid rows (${validKeys.length})` : 'Save all valid rows'}
          </Button>
        }
      />
      {saveErrors.general ? (
        <p className="transactions-entry__alert" role="alert">
          {saveErrors.general}
        </p>
      ) : null}
      <div className="wc-table-wrap transactions-batch">
        <table className="wc-table">
          <caption className="visually-hidden">Batch of transactions</caption>
          <thead>
            <tr>
              <th scope="col" className="is-right" style={{ width: 40 }}>
                Row
              </th>
              {BATCH_COLUMNS.map((c) => (
                <th key={c.key} scope="col" className={c.numeric ? 'is-right' : undefined} style={{ width: c.width }}>
                  {c.label}
                </th>
              ))}
              <th scope="col">Check</th>
              <th scope="col" aria-label="Row actions" style={{ width: 70 }} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rowIndex) => (
              <tr key={row.key}>
                <td className="is-right muted">{rowIndex + 1}</td>
                {BATCH_COLUMNS.map((c, columnIndex) => {
                  const label = `${c.label}, row ${rowIndex + 1}`;
                  const common = { 'aria-label': label, onPaste: (e) => paste(e, rowIndex, columnIndex) };
                  if (c.key === 'type') {
                    return (
                      <td key={c.key}>
                        <select className="wc-input wc-select" value={row.type} onChange={(e) => setCell(row.key, 'type', e.target.value)} {...common}>
                          <option value="" />
                          {types.map((t) => (
                            <option key={t.code} value={t.code}>
                              {t.name}
                            </option>
                          ))}
                          {row.type && !types.some((t) => t.code === row.type) ? <option value={row.type}>{row.type}</option> : null}
                        </select>
                      </td>
                    );
                  }
                  if (c.key === 'date') {
                    return (
                      <td key={c.key}>
                        <input type="date" className="wc-input" value={/^\d{4}-\d{2}-\d{2}$/.test(row.date) ? row.date : ''} onChange={(e) => setCell(row.key, 'date', e.target.value)} onFocus={() => !row.date && !isBlankRow(row) && setCell(row.key, 'date', defaultDate)} {...common} />
                      </td>
                    );
                  }
                  const hint = c.key === 'amount' && !row.amount ? rowAmount(row) : '';
                  return (
                    <td key={c.key}>
                      <input
                        type="text"
                        inputMode={c.numeric ? 'decimal' : undefined}
                        autoComplete="off"
                        spellCheck={false}
                        className={['wc-input', c.numeric && 'wc-input--num'].filter(Boolean).join(' ')}
                        placeholder={hint ? formatQty(hint, { minDecimals: 2 }) : undefined}
                        value={row[c.key]}
                        onChange={(e) => setCell(row.key, c.key, c.numeric ? e.target.value.replace(/[^\d.]/g, '') : e.target.value)}
                        {...common}
                      />
                    </td>
                  );
                })}
                <td className="transactions-batch__status">{statusCell(row)}</td>
                <td className="is-right">
                  {!isBlankRow(row) ? (
                    <Button variant="quiet" size="sm" aria-label={`Clear row ${rowIndex + 1}`} onClick={() => setRows((list) => list.map((r) => (r.key === row.key ? blankRow() : r)))}>
                      Clear
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="transactions-batch__foot">
        <Button onClick={() => setRows((list) => [...list, ...Array.from({ length: 5 }, () => blankRow())])}>Add five rows</Button>
        <span className="muted">
          {filledCount ? `${filledCount} ${filledCount === 1 ? 'row' : 'rows'} filled, ${validKeys.length} ready to save.` : 'Types offered here: buy, sell, capital deposit and withdrawal, dividend and interest. Use New transaction for anything else.'}
        </span>
      </div>
    </>
  );
}
