import { useEffect, useRef, useState } from 'react';
import { Check, History } from 'lucide-react';
import { FIRM_LABEL, SCOPE_KINDS, scopeKind, useCoverage } from '../lib/coverage.jsx';
import { Button, Dialog, Highlight, SearchInput, Spinner, cx, useLookup } from '../ui';

/**
 * The body of the coverage picker: choose what to cover by on the left, then search
 * for the record on the right, with the coverages chosen lately one click away under
 * both. `onDone` is called after a choice.
 */
export function CoveragePanel({ onDone, active = true }) {
  const coverage = useCoverage();
  const [kind, setKind] = useState(coverage.scope_kind);
  const [q, setQ] = useState('');
  const searchRef = useRef(null);

  useEffect(() => {
    if (active) {
      setKind(coverage.scope_kind);
      setQ('');
    }
  }, [active, coverage.scope_kind]);

  const current = scopeKind(kind) || SCOPE_KINDS[0];
  const { options, loading, error } = useLookup(current.resource, q, { enabled: active && Boolean(current.resource) });

  const choose = (option) => {
    coverage.setScope(current.kind, option.id, option.label);
    onDone();
  };

  const chooseFirm = () => {
    coverage.setScope('firm');
    onDone();
  };

  // After a kind is picked, move to the search box so kind-then-type is one motion.
  const pickedKind = useRef(false);
  useEffect(() => {
    if (pickedKind.current && searchRef.current) searchRef.current.focus();
    pickedKind.current = false;
  }, [kind]);

  const noun = current.label.toLowerCase();
  // The coverages chosen lately, other than the one in force.
  const recent = (coverage.recent || []).filter((item) => !(item.scope_kind === coverage.scope_kind && String(item.scope_id) === String(coverage.scope_id)));

  return (
    <>
      <div className="wc-cov">
        <fieldset className="wc-cov__kinds">
          <legend>Cover by</legend>
          {SCOPE_KINDS.map((item) => (
            <label key={item.kind} className={cx('wc-cov__kind', item.kind === kind && 'is-selected')}>
              <input
                type="radio"
                name="wc-scope-kind"
                className="visually-hidden"
                value={item.kind}
                checked={item.kind === kind}
                onChange={() => {
                  pickedKind.current = true;
                  setKind(item.kind);
                  setQ('');
                }}
                data-autofocus={item.kind === kind && item.kind === 'firm' ? '' : undefined}
              />
              <span>{item.label}</span>
              {coverage.scope_kind === item.kind ? <Check size={14} strokeWidth={2} aria-hidden="true" /> : null}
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
              <SearchInput
                inputRef={searchRef}
                data-autofocus=""
                className="wc-cov__search"
                aria-label={`Search for a ${noun}`}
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
                      <button type="button" className={cx('wc-cov__result', isCurrent && 'is-current')} onClick={() => choose(option)}>
                        <span className="truncate">
                          <Highlight text={option.label} query={q} />
                        </span>
                        {isCurrent ? <span className="wc-cov__current">Current</span> : null}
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
      {recent.length ? (
        <div className="wc-cov__recent">
          <h3 id="wc-cov-recent">
            <History size={12} strokeWidth={2} aria-hidden="true" />
            Recent
          </h3>
          <ul aria-labelledby="wc-cov-recent">
            {recent.map((item) => (
              <li key={`${item.scope_kind}:${item.scope_id}`}>
                <button
                  type="button"
                  className="wc-cov__recentitem"
                  onClick={() => {
                    coverage.setScope(item.scope_kind, item.scope_id, item.scope_label);
                    onDone();
                  }}
                >
                  <span className="truncate">{item.scope_label}</span>
                  <span className="wc-cov__recentkind">{(scopeKind(item.scope_kind) || {}).label}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {coverage.scope_kind !== 'firm' ? (
        <p className="wc-cov__foot">
          Now covering {(scopeKind(coverage.scope_kind) || {}).label?.toLowerCase()}: {coverage.scope_label}.{' '}
          <button type="button" className="wc-linkbtn" onClick={chooseFirm}>
            Go back to {FIRM_LABEL.toLowerCase()}
          </button>
        </p>
      ) : null}
    </>
  );
}

/** The coverage picker as a dialog, for callers outside the top bar: <CoveragePicker open onClose /> */
export function CoveragePicker({ open, onClose }) {
  return (
    <Dialog open={open} onClose={onClose} title="Change coverage" size="lg">
      <CoveragePanel onDone={onClose} active={open} />
    </Dialog>
  );
}
