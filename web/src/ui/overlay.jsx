import { cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check } from 'lucide-react';
import { cx } from './cx.js';
import './overlay.css';

// Floating things (tooltips, popovers, menus) are rendered next to their trigger, not in
// a portal, and positioned with `position: fixed`. That way they are never clipped by a
// scrolling table or card, and they still appear above a modal <dialog> they sit inside.

const MARGIN = 8;

function place(anchor, floating, { side = 'bottom', align = 'start', offset = 4 }) {
  const a = anchor.getBoundingClientRect();
  const w = floating.offsetWidth;
  const h = floating.offsetHeight;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let s = side;
  if (s === 'bottom' && a.bottom + offset + h > vh - MARGIN && a.top - offset - h >= MARGIN) s = 'top';
  else if (s === 'top' && a.top - offset - h < MARGIN && a.bottom + offset + h <= vh - MARGIN) s = 'bottom';
  else if (s === 'right' && a.right + offset + w > vw - MARGIN && a.left - offset - w >= MARGIN) s = 'left';
  else if (s === 'left' && a.left - offset - w < MARGIN && a.right + offset + w <= vw - MARGIN) s = 'right';

  let top;
  let left;
  if (s === 'bottom' || s === 'top') {
    top = s === 'bottom' ? a.bottom + offset : a.top - offset - h;
    left = align === 'end' ? a.right - w : align === 'center' ? a.left + a.width / 2 - w / 2 : a.left;
  } else {
    left = s === 'right' ? a.right + offset : a.left - offset - w;
    top = align === 'end' ? a.bottom - h : align === 'center' ? a.top + a.height / 2 - h / 2 : a.top;
  }
  left = Math.max(MARGIN, Math.min(left, vw - w - MARGIN));
  top = Math.max(MARGIN, Math.min(top, vh - h - MARGIN));
  return { top, left, side: s };
}

/** Keeps `floatRef` positioned against `anchorRef` while `open`. */
export function useFloating(open, anchorRef, floatRef, { side, align, offset } = {}) {
  useLayoutEffect(() => {
    if (!open) return undefined;
    const update = () => {
      const anchor = anchorRef.current;
      const floating = floatRef.current;
      if (!anchor || !floating) return;
      const pos = place(anchor, floating, { side, align, offset });
      floating.style.top = `${Math.round(pos.top)}px`;
      floating.style.left = `${Math.round(pos.left)}px`;
      floating.dataset.side = pos.side;
    };
    update();
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update, true);
      window.removeEventListener('resize', update);
    };
  }, [open, anchorRef, floatRef, side, align, offset]);
}

/** Closes on Escape and on a press outside `rootRef`; hands focus back to the trigger on Escape. */
function useDismiss(open, rootRef, close) {
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) close(false);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      // Do not let the same Escape also close a dialog this sits in.
      e.preventDefault();
      e.stopPropagation();
      close(true);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, rootRef, close]);
}

function useOpenState(controlled, onOpenChange, defaultOpen = false) {
  const [inner, setInner] = useState(defaultOpen);
  const isControlled = controlled !== undefined;
  const open = isControlled ? controlled : inner;
  const setOpen = useCallback(
    (next) => {
      if (!isControlled) setInner(next);
      if (onOpenChange) onOpenChange(next);
    },
    [isControlled, onOpenChange],
  );
  return [open, setOpen];
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * A short label that appears on hover or keyboard focus.
 * <Tooltip content="Collapse sidebar" shortcut="["><button>…</button></Tooltip>
 * side: 'top' | 'bottom' (default) | 'left' | 'right'. The child must be one element.
 * The tooltip is a description, never the only name: give icon-only controls an aria-label
 * (IconButton does both for you).
 */
export function Tooltip({ content, children, side = 'bottom', align = 'center', shortcut, disabled = false, delay = 350 }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef(null);
  const tipRef = useRef(null);
  const timer = useRef(null);
  const id = useId();

  const show = (wait) => {
    clearTimeout(timer.current);
    if (disabled || !content) return;
    if (wait) timer.current = setTimeout(() => setOpen(true), delay);
    else setOpen(true);
  };
  const hide = () => {
    clearTimeout(timer.current);
    setOpen(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  // The wrapper has no box of its own (display: contents); measure the child.
  const target = useRef(null);
  useLayoutEffect(() => {
    target.current = anchorRef.current ? anchorRef.current.firstElementChild : null;
  });
  useFloating(open, target, tipRef, { side, align, offset: 6 });

  return (
    <span
      ref={anchorRef}
      className="wc-tip"
      onMouseEnter={() => show(true)}
      onMouseLeave={hide}
      onMouseDown={hide}
      onFocus={(e) => {
        if (typeof e.target.matches === 'function' && e.target.matches(':focus-visible')) show(false);
      }}
      onBlur={hide}
      onKeyDown={(e) => e.key === 'Escape' && hide()}
    >
      {children}
      {open ? (
        <span ref={tipRef} id={id} role="tooltip" className="wc-tooltip">
          {content}
          {shortcut ? <kbd className="wc-tooltip__kbd">{shortcut}</kbd> : null}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A small panel anchored to its trigger. Closes on Escape or a click outside.
 *
 * <Popover trigger={<Button>Columns</Button>} label="Choose columns" align="end" width={260}>
 *   {({ close }) => <ColumnChooser onDone={close} />}
 * </Popover>
 *
 * trigger   one element; it gets onClick, aria-expanded and aria-haspopup
 * open / onOpenChange   optional, to control it yourself
 * side: 'bottom' | 'top' | 'right' | 'left', align: 'start' | 'end' | 'center'
 * Focus moves to the element marked `data-autofocus`, else the first control, and
 * returns to the trigger when the panel closes with Escape.
 */
export function Popover({ trigger, children, label, open: controlled, onOpenChange, side = 'bottom', align = 'start', width, className, role = 'dialog', padded = true }) {
  const [open, setOpen] = useOpenState(controlled, onOpenChange);
  const rootRef = useRef(null);
  const panelRef = useRef(null);

  const close = useCallback(
    (refocus) => {
      setOpen(false);
      if (refocus && rootRef.current) {
        const el = rootRef.current.querySelector('[aria-expanded]');
        if (el) el.focus();
      }
    },
    [setOpen],
  );

  useFloating(open, rootRef, panelRef, { side, align });
  useDismiss(open, rootRef, close);

  useEffect(() => {
    if (!open || !panelRef.current) return;
    const el = panelRef.current.querySelector('[data-autofocus]') || panelRef.current.querySelector(FOCUSABLE) || panelRef.current;
    el.focus({ preventScroll: true });
  }, [open]);

  const anchor = isValidElement(trigger)
    ? cloneElement(trigger, {
        'aria-expanded': open,
        'aria-haspopup': role === 'dialog' ? 'dialog' : role,
        onClick: (e) => {
          if (trigger.props.onClick) trigger.props.onClick(e);
          setOpen(!open);
        },
      })
    : trigger;

  return (
    <span ref={rootRef} className="wc-popover-anchor">
      {anchor}
      {open ? (
        <div ref={panelRef} role={role} aria-label={label} tabIndex={-1} className={cx('wc-popover', padded && 'wc-popover--padded', className)} style={width ? { width: typeof width === 'number' ? `${width}px` : width } : undefined}>
          {typeof children === 'function' ? children({ close: () => close(true) }) : children}
        </div>
      ) : null}
    </span>
  );
}

const MenuContext = createContext({ close: () => {} });

function menuItems(el) {
  return el ? [...el.querySelectorAll('[role^="menuitem"]:not([aria-disabled="true"])')] : [];
}

/**
 * A menu of actions on a button.
 *
 * <DropdownMenu trigger={<IconButton icon={MoreHorizontal} label="Row actions" />} align="end">
 *   <MenuItem icon={Pencil} onSelect={edit} shortcut="E">Edit</MenuItem>
 *   <MenuSeparator />
 *   <MenuItem icon={Trash2} danger onSelect={ask}>Delete</MenuItem>
 * </DropdownMenu>
 *
 * Up/Down move, Home/End jump, Enter or Space chooses, Escape closes and returns focus
 * to the trigger, typing a letter jumps to the next item starting with it.
 */
export function DropdownMenu({ trigger, children, label, open: controlled, onOpenChange, side = 'bottom', align = 'start', width, className }) {
  const [open, setOpen] = useOpenState(controlled, onOpenChange);
  const rootRef = useRef(null);
  const menuRef = useRef(null);

  const close = useCallback(
    (refocus) => {
      setOpen(false);
      if (refocus && rootRef.current) {
        const el = rootRef.current.querySelector('[aria-haspopup="menu"]');
        if (el) el.focus();
      }
    },
    [setOpen],
  );

  useFloating(open, rootRef, menuRef, { side, align });
  useDismiss(open, rootRef, close);

  useEffect(() => {
    if (!open) return;
    const items = menuItems(menuRef.current);
    const start = items.find((el) => el.getAttribute('aria-checked') === 'true') || items[0];
    if (start) start.focus({ preventScroll: true });
    else if (menuRef.current) menuRef.current.focus({ preventScroll: true });
  }, [open]);

  const onKeyDown = (e) => {
    const items = menuItems(menuRef.current);
    const index = items.indexOf(document.activeElement);
    let next = null;
    if (e.key === 'ArrowDown') next = items[(index + 1) % items.length];
    else if (e.key === 'ArrowUp') next = items[(index - 1 + items.length) % items.length];
    else if (e.key === 'Home') next = items[0];
    else if (e.key === 'End') next = items[items.length - 1];
    else if (e.key === 'Tab') {
      close(false);
      return;
    } else if (e.key.length === 1 && /\S/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const letter = e.key.toLowerCase();
      const ordered = [...items.slice(index + 1), ...items.slice(0, index + 1)];
      next = ordered.find((el) => el.textContent.trim().toLowerCase().startsWith(letter)) || null;
      if (!next) return;
    }
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };

  const anchor = isValidElement(trigger)
    ? cloneElement(trigger, {
        'aria-expanded': open,
        'aria-haspopup': 'menu',
        onClick: (e) => {
          if (trigger.props.onClick) trigger.props.onClick(e);
          setOpen(!open);
        },
        onKeyDown: (e) => {
          if (trigger.props.onKeyDown) trigger.props.onKeyDown(e);
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault();
            setOpen(true);
          }
        },
      })
    : trigger;

  return (
    <span ref={rootRef} className="wc-popover-anchor">
      {anchor}
      {open ? (
        <div ref={menuRef} role="menu" aria-label={label} tabIndex={-1} className={cx('wc-menu', className)} style={width ? { width: typeof width === 'number' ? `${width}px` : width } : undefined} onKeyDown={onKeyDown}>
          <MenuContext.Provider value={{ close }}>{children}</MenuContext.Provider>
        </div>
      ) : null}
    </span>
  );
}

/**
 * One row of a DropdownMenu.
 * icon      a lucide icon component
 * shortcut  shown at the right as a key hint ("⌘K", "E")
 * danger    red, for destructive actions
 * checked   true/false turns it into a radio item with a tick (for "one of" choices)
 * to        renders a router link instead of a button
 * onSelect  called on click or Enter; the menu then closes (pass keepOpen to stop that)
 */
export function MenuItem({ icon: Icon, shortcut, danger = false, disabled = false, checked, to, onSelect, keepOpen = false, hint, children, ...rest }) {
  const menu = useContext(MenuContext);
  const radio = checked !== undefined;
  const props = {
    role: radio ? 'menuitemradio' : 'menuitem',
    'aria-checked': radio ? Boolean(checked) : undefined,
    'aria-disabled': disabled || undefined,
    tabIndex: -1,
    className: cx('wc-menu__item', danger && 'is-danger', disabled && 'is-disabled'),
    onMouseEnter: (e) => !disabled && e.currentTarget.focus({ preventScroll: true }),
    onClick: (e) => {
      if (disabled) {
        e.preventDefault();
        return;
      }
      if (onSelect) onSelect(e);
      if (!keepOpen) menu.close(!to);
    },
    ...rest,
  };
  const body = (
    <>
      {Icon ? <Icon className="wc-menu__icon" size={16} strokeWidth={1.75} aria-hidden="true" /> : null}
      <span className="wc-menu__label">{children}</span>
      {hint ? <span className="wc-menu__hint">{hint}</span> : null}
      {shortcut ? <kbd className="wc-menu__kbd">{shortcut}</kbd> : null}
      {radio ? <Check className="wc-menu__check" size={14} strokeWidth={2} aria-hidden="true" style={{ visibility: checked ? 'visible' : 'hidden' }} /> : null}
    </>
  );
  if (to && !disabled) {
    return (
      <Link to={to} {...props}>
        {body}
      </Link>
    );
  }
  return (
    <button type="button" {...props}>
      {body}
    </button>
  );
}

/** A hairline between groups of menu items. */
export function MenuSeparator() {
  return <div className="wc-menu__sep" role="separator" />;
}

/** A small heading above a group of menu items, or any non-interactive block (pass children). */
export function MenuLabel({ children }) {
  return (
    <div className="wc-menu__grouplabel" role="presentation">
      {children}
    </div>
  );
}

/** For building a custom menu body: `{ close(refocus) }` of the surrounding DropdownMenu. */
export function useMenu() {
  return useContext(MenuContext);
}
