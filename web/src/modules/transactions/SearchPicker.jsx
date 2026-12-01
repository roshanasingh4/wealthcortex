import { useEffect, useId, useRef, useState } from 'react';
import { useFieldProps } from '../../ui';

/**
 * Search-as-you-type picker over any endpoint. AccountPicker and SecurityPicker
 * are thin wrappers; it looks and behaves like the design system's RefPicker
 * (type to search, Up/Down to move, Enter to choose, Escape to close) but shows
 * more than one line of text per option.
 *
 *   value         selected id, or null
 *   selected      the selected option if the caller has it (skips `resolve`)
 *   onChange      (id | null, option | null)
 *   search        (text, { signal }) => Promise<option[]>; each option has an `id`
 *   resolve       (id) => Promise<option>, used when only an id is known
 *   labelOf       (option) => text shown in the input once chosen
 *   renderOption  (option) => node for the list
 */
export function SearchPicker({ value, selected, onChange, search, resolve, labelOf, renderOption, placeholder = 'Type to search', disabled = false, clearable = true, searchKey = '', className, ...rest }) {
  const props = useFieldProps(rest);
  const listId = useId();
  const inputRef = useRef(null);
  const hasValue = value !== null && value !== undefined && value !== '';

  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [known, setKnown] = useState(null);
  const [state, setState] = useState({ options: [], loading: false, error: null });

  const searchRef = useRef(search);
  searchRef.current = search;
  const resolveRef = useRef(resolve);
  resolveRef.current = resolve;

  useEffect(() => {
    if (!open || disabled) return undefined;
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true, error: null }));
    const timer = setTimeout(() => {
      searchRef
        .current(text, { signal: controller.signal })
        .then((options) => setState({ options: options || [], loading: false, error: null }))
        .catch((error) => {
          if (error && error.name === 'AbortError') return;
          setState({ options: [], loading: false, error });
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, text, disabled, searchKey]);

  const current = !hasValue ? null : selected && String(selected.id) === String(value) ? selected : known && String(known.id) === String(value) ? known : null;

  useEffect(() => {
    if (!hasValue || current || !resolveRef.current) return undefined;
    let cancelled = false;
    resolveRef
      .current(value)
      .then((option) => {
        if (!cancelled && option) setKnown(option);
      })
      .catch(() => {
        if (!cancelled) setKnown({ id: value, unresolved: true });
      });
    return () => {
      cancelled = true;
    };
  }, [value, hasValue, current]);

  useEffect(() => {
    setActive(0);
  }, [state.options]);

  const { options, loading, error } = state;
  const selectedLabel = !current ? '' : current.unresolved ? `#${current.id}` : labelOf(current);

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
        <button type="button" className="wc-ref__clear" tabIndex={-1} onClick={clear} aria-label="Clear selection">
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.5" fill="none" />
          </svg>
        </button>
      ) : null}
      {open ? (
        <ul className="wc-ref__list transactions-picker__list" id={listId} role="listbox" onMouseDown={(e) => e.preventDefault()}>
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
              {renderOption ? renderOption(option) : labelOf(option)}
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
