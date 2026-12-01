import { useEffect, useRef, useState } from 'react';
import { FIRM_LABEL, SCOPE_KINDS, scopeKind, useCoverage } from '../lib/coverage.jsx';
import { Button, Dialog, Spinner, TextInput, useLookup } from '../ui';

/** The dialog behind the context bar's coverage button: pick a kind, then search. */
export function CoveragePicker({ open, onClose }) {
  const coverage = useCoverage();
  const [kind, setKind] = useState(coverage.scope_kind);
  const [q, setQ] = useState('');
  const searchRef = useRef(null);

  useEffect(() => {
    if (open) {
      setKind(coverage.scope_kind);
      setQ('');
    }
  }, [open, coverage.scope_kind]);

  const current = scopeKind(kind) || SCOPE_KINDS[0];
  const { options, loading, error } = useLookup(current.resource, q, { enabled: open && Boolean(current.resource) });

  const choose = (option) => {
    coverage.setScope(current.kind, option.id, option.label);
    onClose();
  };

  const chooseFirm = () => {
    coverage.setScope('firm');
    onClose();
  };

  const selectKind = (next) => {
    setKind(next);
    setQ('');
  };

  // After a kind is picked, move to the search box so kind-then-type is one motion.
  const pickedKind = useRef(false);
  useEffect(() => {
    if (pickedKind.current && searchRef.current) searchRef.current.focus();
    pickedKind.current = false;
  }, [kind]);

  const noun = current.label.toLowerCase();

  return (
    <Dialog open={open} onClose={onClose} title="Change coverage" size="lg">
      <div className="wc-cov">
        <fieldset className="wc-cov__kinds">
          <legend>Cover by</legend>
          {SCOPE_KINDS.map((item) => (
            <label key={item.kind} className={['wc-cov__kind', item.kind === kind && 'is-selected'].filter(Boolean).join(' ')}>
              <input type="radio" name="wc-scope-kind" value={item.kind} checked={item.kind === kind} onChange={() => {
                  pickedKind.current = true;
                  selectKind(item.kind);
                }}
                data-autofocus={item.kind === kind && item.kind === 'firm' ? '' : undefined}
              />
              <span>{item.label}</span>
            </label>
          ))}
        </fieldset>
        <div className="wc-cov__pick">
          {current.kind === 'firm' ? (
            <div className="wc-cov__firm">
              <p>Every account you are allowed to see, across all clients and strategies.</p>
              <Button variant="primary" onClick={chooseFirm}>
                Cover all clients
              </Button>
            </div>
          ) : (
            <>
              <label className="visually-hidden" htmlFor="wc-cov-search">
                Search for a {noun}
              </label>
              <TextInput
                id="wc-cov-search"
                ref={searchRef}
                data-autofocus=""
                type="search"
                autoComplete="off"
                placeholder={`Search for a ${noun} by name or code`}
                value={q}
                onChange={setQ}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && options[0]) {
                    e.preventDefault();
                    choose(options[0]);
                  }
                }}
              />
              <ul className="wc-cov__results" aria-label={`Matching ${noun} records`}>
                {options.map((option) => {
                  const isCurrent = coverage.scope_kind === current.kind && String(coverage.scope_id) === String(option.id);
                  return (
                    <li key={option.id}>
                      <button type="button" className={['wc-cov__result', isCurrent && 'is-current'].filter(Boolean).join(' ')} onClick={() => choose(option)}>
                        <span>{option.label}</span>
                        {isCurrent ? <span className="muted">Current</span> : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {loading && !options.length ? <Spinner label="Searching" /> : null}
              {error ? <p className="wc-cov__note wc-cov__note--error">Could not search. {error.message}</p> : null}
              {!loading && !error && !options.length ? (
                <p className="wc-cov__note">{q ? `No ${noun} matches "${q}". Check the spelling or try the code.` : `No ${noun} records are available to you yet.`}</p>
              ) : null}
            </>
          )}
        </div>
      </div>
      {coverage.scope_kind !== 'firm' ? (
        <p className="wc-cov__foot">
          Now covering {(scopeKind(coverage.scope_kind) || {}).label?.toLowerCase()}: {coverage.scope_label}.{' '}
          <button type="button" className="wc-linkbtn" onClick={chooseFirm}>
            Go back to {FIRM_LABEL.toLowerCase()}
          </button>
        </p>
      ) : null}
    </Dialog>
  );
}
