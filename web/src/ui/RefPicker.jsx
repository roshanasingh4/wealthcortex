import { useEffect, useId, useRef, useState } from 'react';
import { api, lookup } from '../lib/api.js';
import { Check, ChevronsUpDown, X } from 'lucide-react';
import { cx } from './cx.js';
import { useFieldProps } from './Field.jsx';
import { useFloating } from './overlay.jsx';
import './refpicker.css';

/**
 * Wraps the part of `label` that matches `query` in <mark>, for picker and search lists.
 * <Highlight text="Northfield Broking" query="north" />
 */
export function Highlight({ text, query }) {
  const label = text === null || text === undefined ? '' : String(text);
  const q = (query || '').trim();
  if (!q) return label;
  const at = label.toLowerCase().indexOf(q.toLowerCase());
  if (at === -1) return label;
  return (
    <>
      {label.slice(0, at)}
      <mark className="wc-mark">{label.slice(at, at + q.length)}</mark>
      {label.slice(at + q.length)}
    </>
  );
}

/**
 * Debounced lookup against `GET /api/<resource>?lookup=1&q=`.
 * Returns `{ options, loading, error }`. Pass `enabled: false` to pause it.
 */
export function useLookup(resource, q, { enabled = true, params, delay = 200 } = {}) {
  const [state, setState] = useState({ options: [], loading: false, error: null });
  const paramsKey = JSON.stringify(params || {});

  useEffect(() => {
    if (!enabled || !resource) {
      setState({ options: [], loading: false, error: null });
      return undefined;
    }
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true, error: null }));
    const timer = setTimeout(() => {
      lookup(resource, q, JSON.parse(paramsKey), { signal: controller.signal })
        .then((options) => setState({ options, loading: false, error: null }))
        .catch((error) => {
          if (error && error.name === 'AbortError') return;
          setState({ options: [], loading: false, error });
        });
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [resource, q, enabled, paramsKey, delay]);

  return state;
}

/**
 * Search-as-you-type picker for a row of another resource.
 *
 * <RefPicker resource="brokers" value={brokerId} onChange={(id, option) => setBrokerId(id)} />
 *
 * value     the selected id, or null
 * onChange  (id | null, option | null) where option is `{ id, label }`
 * label     the selected row's label if you already have it; otherwise the picker
 *           fetches `GET /api/<resource>/<id>` and reads `labelField` (default 'name')
 * params    extra query values sent with each lookup, e.g. { active: true }
 *
 * Keys: type to search, Up/Down to move, Enter to choose, Escape to close.
 * The list is a popover under the field (above it when there is no room below), in the
 * top layer so that a dialog or a table frame never clips it; the typed letters are
 * highlighted in each match.
 */
export function RefPicker({ resource, value, onChange, label, labelField = 'name', params, placeholder = 'Type to search', disabled = false, clearable = true, className, ...rest }) {
  const props = useFieldProps(rest);
  const listId = useId();
  const rootRef = useRef(null);
  const inputRef = useRef(null);
  const listRef = useRef(null);
  const hasValue = value !== null && value !== undefined && value !== '';

  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [known, setKnown] = useState(null); // { id, label } for the current value

  const { options, loading, error } = useLookup(resource, text, { enabled: open && !disabled, params });

  // The list floats in the top layer, positioned against the field: it is never clipped
  // by a scrolling dialog body or table frame, flips above the field near the bottom of
  // the window, and scrolls inside when there is little room.
  useFloating(open, rootRef, listRef, { side: 'bottom', align: 'start', matchWidth: true });

  // Keep the active option in view while moving with the arrow keys.
  useEffect(() => {
    const el = open && listRef.current ? listRef.current.querySelector('.is-active') : null;
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

  // Resolve a label for a value we were handed without one.
  useEffect(() => {
    if (!hasValue) return undefined;
    if (label) return undefined;
    if (known && String(known.id) === String(value)) return undefined;
    let cancelled = false;
    api
      .get(`/${resource}/${value}`)
      .then((row) => {
        if (cancelled || !row) return;
        const found = row.label ?? row[labelField] ?? row.name ?? row.code;
        setKnown({ id: value, label: found != null ? String(found) : `#${value}` });
      })
      .catch(() => {
        if (!cancelled) setKnown({ id: value, label: `#${value}` });
      });
    return () => {
      cancelled = true;
    };
  }, [resource, value, hasValue, label, labelField, known]);

  useEffect(() => {
    setActive(0);
  }, [options]);

  // Colour the typed letters inside each option. The CSS Custom Highlight API paints
  // ranges without splitting the label's text node, so the option's text stays whole
  // for assistive technology and for tests that look it up. Where the API is missing
  // the list simply has no highlight.
  useEffect(() => {
    const registry = typeof CSS !== 'undefined' ? CSS.highlights : null;
    if (!open || !registry || typeof window.Highlight !== 'function' || !listRef.current) return undefined;
    const q = text.trim().toLowerCase();
    if (!q) return undefined;
    const ranges = [];
    listRef.current.querySelectorAll('.wc-ref__optionlabel').forEach((el) => {
      const node = el.firstChild;
      if (!node || node.nodeType !== 3) return;
      const at = node.data.toLowerCase().indexOf(q);
      if (at === -1) return;
      const range = new Range();
      range.setStart(node, at);
      range.setEnd(node, at + q.length);
      ranges.push(range);
    });
    registry.set('wc-match', new window.Highlight(...ranges));
    return () => registry.delete('wc-match');
  }, [open, text, options]);

  const selectedLabel = !hasValue ? '' : label || (known && String(known.id) === String(value) ? known.label : '');

  const choose = (option) => {
    setKnown(option);
    setOpen(false);
    setText('');
    if (onChange) onChange(option.id, option);
  };

  const clear = () => {
    setKnown(null);
    setText('');
    if (onChange) onChange(null, null);
    if (inputRef.current) inputRef.current.focus();
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      if (!options.length) return;
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setActive((i) => (i + step + options.length) % options.length);
    } else if (e.key === 'Enter') {
      if (open && options[active]) {
        e.preventDefault();
        choose(options[active]);
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setText('');
      }
    }
  };

  const activeId = open && options[active] ? `${listId}-${active}` : undefined;

  return (
    <div ref={rootRef} className={cx('wc-ref', open && 'is-open', className)}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        className={cx('wc-input wc-ref__input', 'has-clear')}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        disabled={disabled}
        placeholder={hasValue && !selectedLabel ? 'Loading' : placeholder}
        value={open ? text : selectedLabel}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onFocus={(e) => e.target.select()}
        onClick={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          setText('');
        }}
        onKeyDown={onKeyDown}
        {...props}
      />
      {hasValue && clearable && !disabled ? (
        <button type="button" className="wc-ref__clear" onClick={clear} aria-label="Clear selection">
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : (
        <ChevronsUpDown className="wc-ref__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
      )}
      {open ? (
        // preventDefault on mousedown keeps focus in the input so a click can land.
        <ul ref={listRef} className="wc-ref__list" id={listId} role="listbox" data-floating="" onMouseDown={(e) => e.preventDefault()}>
          {options.map((option, index) => (
            <li
              key={option.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === active}
              className={cx('wc-ref__option', index === active && 'is-active', hasValue && String(option.id) === String(value) && 'is-current')}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(option)}
            >
              <span className="wc-ref__optionlabel">{option.label}</span>
              {hasValue && String(option.id) === String(value) ? <Check className="wc-ref__tick" size={14} strokeWidth={2} aria-hidden="true" /> : null}
            </li>
          ))}
          {!options.length ? (
            <li className="wc-ref__note" role="presentation">
              {error ? 'Could not load matches. Check your connection and type again.' : loading ? 'Searching' : text ? `Nothing matches "${text}". Try fewer letters.` : 'No records yet.'}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
