import { useEffect, useId, useRef, useState } from 'react';
import { api, lookup } from '../lib/api.js';
import { useFieldProps } from './Field.jsx';
import './refpicker.css';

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
 */
export function RefPicker({ resource, value, onChange, label, labelField = 'name', params, placeholder = 'Type to search', disabled = false, clearable = true, className, ...rest }) {
  const props = useFieldProps(rest);
  const listId = useId();
  const inputRef = useRef(null);
  const hasValue = value !== null && value !== undefined && value !== '';

  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [known, setKnown] = useState(null); // { id, label } for the current value

  const { options, loading, error } = useLookup(resource, text, { enabled: open && !disabled, params });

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
    <div className={['wc-ref', className].filter(Boolean).join(' ')}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        className={['wc-input wc-ref__input', hasValue && clearable && !disabled && 'has-clear'].filter(Boolean).join(' ')}
        aria-expanded={open}
        aria-controls={listId}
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
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.5" fill="none" />
          </svg>
        </button>
      ) : null}
      {open ? (
        // preventDefault on mousedown keeps focus in the input so a click can land.
        <ul className="wc-ref__list" id={listId} role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {options.map((option, index) => (
            <li
              key={option.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === active}
              className={['wc-ref__option', index === active && 'is-active', hasValue && String(option.id) === String(value) && 'is-current'].filter(Boolean).join(' ')}
              onMouseEnter={() => setActive(index)}
              onClick={() => choose(option)}
            >
              {option.label}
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
