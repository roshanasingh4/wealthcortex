import { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronsUpDown, X } from 'lucide-react';
import { TextInput, cx, useFloating } from '../../ui';
import './transactions.css';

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
 *   inline        lays the list out under the input instead of floating it, and keeps it open:
 *                 for a picker that is itself inside a popover (a FilterChip), which would clip a floating list
 */
export function SearchPicker({ value, selected, onChange, search, resolve, labelOf, renderOption, placeholder = 'Type to search', disabled = false, clearable = true, searchKey = '', inline = false, className, ...rest }) {
  const listId = useId();
  const rootRef = useRef(null);
  const listRef = useRef(null);
  const hasValue = value !== null && value !== undefined && value !== '';

  const [isOpen, setOpen] = useState(false);
  const open = isOpen || (inline && !disabled);
  const [text, setText] = useState('');
  const [active, setActive] = useState(0);
  const [known, setKnown] = useState(null);
  const [state, setState] = useState({ options: [], loading: false, error: null });

  // The list floats in the top layer, fixed against the viewport and as wide as the field at
  // least: a dialog body, a table frame or any other scrolling ancestor cannot clip it, and it
  // flips above the field near the bottom of the window. Inline, it is part of the panel.
  useFloating(open && !inline, rootRef, listRef, { side: 'bottom', align: 'start', matchWidth: true });

  // Keep the active option in view while moving with the arrow keys.
  useEffect(() => {
    const el = open && listRef.current ? listRef.current.querySelector('.is-active') : null;
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [open, active]);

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
    const input = rootRef.current?.querySelector('input');
    if (input) input.focus();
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
      // Inline, the list is part of a popover: Escape is left for the popover to close on.
      if (open && !inline) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setText('');
      }
    }
  };

  const activeId = open && options[active] ? `${listId}-${active}` : undefined;

  const showClear = hasValue && clearable && !disabled;

  return (
    <div ref={rootRef} className={cx('transactions-picker', open && 'is-open', inline && 'transactions-picker--inline', className)}>
      {/* TextInput reads the id, described-by and invalid state from the surrounding Field. */}
      <TextInput
        role="combobox"
        autoComplete="off"
        spellCheck={false}
        className="transactions-picker__input"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={activeId}
        disabled={disabled}
        placeholder={hasValue && !selectedLabel ? 'Loading' : placeholder}
        value={open ? text : selectedLabel}
        onChange={(next) => {
          setText(next);
          setOpen(true);
        }}
        onFocus={(e) => e.target.select()}
        onClick={() => setOpen(true)}
        onBlur={() => {
          setOpen(false);
          setText('');
        }}
        onKeyDown={onKeyDown}
        {...rest}
      />
      {showClear ? (
        <button type="button" className="transactions-picker__clear" tabIndex={-1} onClick={clear} aria-label="Clear selection">
          <X size={14} strokeWidth={1.75} aria-hidden="true" />
        </button>
      ) : !disabled ? (
        <ChevronsUpDown className="transactions-picker__chevron" size={14} strokeWidth={1.75} aria-hidden="true" />
      ) : null}
      {open ? (
        // preventDefault on mousedown keeps focus in the input so a click can land.
        <ul ref={listRef} className="transactions-picker__list" id={listId} role="listbox" data-floating={inline ? undefined : ''} onMouseDown={(e) => e.preventDefault()}>
          {options.map((option, index) => {
            const isCurrent = hasValue && String(option.id) === String(value);
            return (
              <li
                key={option.id}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === active}
                className={cx('transactions-picker__option', index === active && 'is-active', isCurrent && 'is-current')}
                onMouseEnter={() => setActive(index)}
                onClick={() => choose(option)}
              >
                <span className="transactions-picker__optionbody">{renderOption ? renderOption(option) : labelOf(option)}</span>
                {isCurrent ? <Check className="transactions-picker__tick" size={14} strokeWidth={2} aria-hidden="true" /> : null}
              </li>
            );
          })}
          {!options.length ? (
            <li className="transactions-picker__note" role="presentation">
              {error ? 'Could not load matches. Check your connection and type again.' : loading ? 'Searching' : text ? `Nothing matches "${text}". Try fewer letters.` : 'Type a few letters to search.'}
            </li>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}
