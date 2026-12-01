import { cloneElement, createContext, isValidElement, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, ChevronRight } from 'lucide-react';
import { cx } from './cx.js';
import './overlay.css';

// Floating things (tooltips, popovers, menus, picker lists) are rendered next to their
// trigger, not in a portal, positioned with `position: fixed` against the viewport and
// promoted to the browser's top layer with the Popover API (a manual popover). In the
// top layer nothing can clip them or paint over them: not a scrolling table, not a sticky
// cell, not a transformed ancestor; and because they stay inside their trigger's DOM
// subtree they keep working inside a modal <dialog>. Where the Popover API is missing
// they fall back to plain fixed positioning with a z-index. See "Layers" in docs/design.md.

const MARGIN = 8;
const MIN_HEIGHT = 120;

/**
 * Where to put `floating` against `anchor`: on `side`, flipped to the other side when
 * it does not fit there and there is more room opposite, shifted along the other axis
 * to stay in the viewport, and capped in height (it then scrolls inside).
 */
export function place(anchor, floating, { side = 'bottom', align = 'start', offset = 4, matchWidth = false } = {}) {
  const a = anchor.getBoundingClientRect();
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = window.innerHeight;
  if (matchWidth) floating.style.minWidth = `${Math.round(a.width)}px`;
  floating.style.maxHeight = '';
  const w = floating.offsetWidth;
  let h = floating.offsetHeight;
  const room = {
    top: a.top - offset - MARGIN,
    bottom: vh - a.bottom - offset - MARGIN,
    left: a.left - offset - MARGIN,
    right: vw - a.right - offset - MARGIN,
  };
  const opposite = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };

  let s = side;
  if (s === 'left' || s === 'right') {
    if (w > room[s] && room[opposite[s]] > room[s]) s = opposite[s];
    // No room on either side (a phone): go under or over the anchor instead.
    if (w > room[s]) s = room.bottom >= room.top ? 'bottom' : 'top';
  }
  let maxHeight = null;
  if (s === 'top' || s === 'bottom') {
    if (h > room[s] && room[opposite[s]] > room[s]) s = opposite[s];
    if (h > room[s]) maxHeight = Math.max(MIN_HEIGHT, Math.floor(room[s]));
  } else if (h > vh - 2 * MARGIN) {
    maxHeight = vh - 2 * MARGIN;
  }
  if (maxHeight !== null) h = Math.min(h, maxHeight);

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
  const hidden = a.bottom < 0 || a.top > vh || a.right < 0 || a.left > vw;
  return { top, left, side: s, maxHeight, hidden };
}

/**
 * Puts an element in the top layer as a manual popover. The attribute is set here, not
 * in the markup, so that where the Popover API is missing (or does not take) the element
 * simply stays an ordinary fixed-position one.
 */
export function promote(el) {
  if (!el || typeof el.showPopover !== 'function') return;
  try {
    if (el.getAttribute('popover') !== 'manual') el.setAttribute('popover', 'manual');
    if (!el.matches(':popover-open')) el.showPopover();
    if (!el.matches(':popover-open')) el.removeAttribute('popover');
  } catch {
    el.removeAttribute('popover');
  }
}

/**
 * Keeps `floatRef` positioned against `anchorRef` while `open`, and in the top layer.
 * It follows scrolling (of anything), window resizing, and changes in its own size or
 * the anchor's. Options: side, align, offset, matchWidth (at least as wide as the anchor).
 */
export function useFloating(open, anchorRef, floatRef, { side, align, offset, matchWidth } = {}) {
  useLayoutEffect(() => {
    if (!open) return undefined;
    let frame = 0;
    let timer = 0;
    const update = () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      clearTimeout(timer);
      frame = 0;
      timer = 0;
      const anchor = anchorRef.current;
      const floating = floatRef.current;
      if (!anchor || !floating) return;
      promote(floating);
      const pos = place(anchor, floating, { side, align, offset, matchWidth });
      floating.style.top = `${Math.round(pos.top)}px`;
      floating.style.left = `${Math.round(pos.left)}px`;
      floating.style.maxHeight = pos.maxHeight === null ? '' : `${pos.maxHeight}px`;
      floating.dataset.side = pos.side;
      if (pos.hidden) floating.dataset.anchorHidden = '';
      else delete floating.dataset.anchorHidden;
    };
    // Once per frame; the timer covers a page whose frames are paused (a background tab).
    const schedule = () => {
      if (frame || timer) return;
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(update);
      timer = setTimeout(update, 80);
    };
    update();
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(schedule);
      if (anchorRef.current) observer.observe(anchorRef.current);
      if (floatRef.current) observer.observe(floatRef.current);
    }
    return () => {
      window.removeEventListener('scroll', schedule, true);
      window.removeEventListener('resize', schedule);
      if (observer) observer.disconnect();
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [open, anchorRef, floatRef, side, align, offset, matchWidth]);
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
      // An open submenu, or a picker list inside this panel, takes the Escape first.
      const target = e.target instanceof Element ? e.target : null;
      if (target && rootRef.current && rootRef.current.contains(target) && (target.closest('.wc-menu--sub') || target.matches('[role="combobox"][aria-expanded="true"]'))) return;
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
 * returns to the trigger when the panel closes with Escape. Tabbing out closes it.
 * It flips and shifts to stay on screen and scrolls inside when it is taller than the room.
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

  // Tabbing out of the panel closes it; focus is already where the user sent it.
  const onBlur = (e) => {
    const next = e.relatedTarget;
    if (open && next instanceof Node && rootRef.current && !rootRef.current.contains(next)) close(false);
  };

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
    <span ref={rootRef} className="wc-popover-anchor" onBlur={onBlur}>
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

/** The enabled items of one menu, leaving out those of its submenus. */
function menuItems(el) {
  return el ? [...el.querySelectorAll('[role^="menuitem"]:not([aria-disabled="true"])')].filter((item) => item.closest('[role="menu"]') === el) : [];
}

/** Arrow keys, Home, End and type-ahead inside one menu. Returns true when it handled the key. */
function menuKeys(e, menu) {
  const items = menuItems(menu);
  if (!items.length) return false;
  const index = items.indexOf(document.activeElement);
  let next = null;
  if (e.key === 'ArrowDown') next = items[(index + 1) % items.length];
  else if (e.key === 'ArrowUp') next = items[(index - 1 + items.length) % items.length];
  else if (e.key === 'Home' || e.key === 'PageUp') next = items[0];
  else if (e.key === 'End' || e.key === 'PageDown') next = items[items.length - 1];
  else if (e.key.length === 1 && /\S/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
    const letter = e.key.toLowerCase();
    const ordered = [...items.slice(index + 1), ...items.slice(0, index + 1)];
    next = ordered.find((el) => el.textContent.trim().toLowerCase().startsWith(letter)) || null;
  }
  if (!next) return false;
  e.preventDefault();
  next.focus();
  return true;
}

/**
 * A menu of actions on a button.
 *
 * <DropdownMenu trigger={<IconButton icon={MoreHorizontal} label="Row actions" />} align="end">
 *   <MenuItem icon={Pencil} onSelect={edit} shortcut="E">Edit</MenuItem>
 *   <Submenu icon={FolderInput} label="Move to">
 *     <MenuItem onSelect={() => move('equity')}>Equity</MenuItem>
 *   </Submenu>
 *   <MenuSeparator />
 *   <MenuItem icon={Trash2} danger onSelect={ask}>Delete</MenuItem>
 * </DropdownMenu>
 *
 * Down (or Up, to start at the end), Enter or Space on the trigger opens it. Inside:
 * Up/Down move, Home/End jump, Enter or Space chooses, typing a letter jumps to the next
 * item starting with it, Right opens a submenu and Left closes it, Escape closes and
 * returns focus to the trigger, Tab closes and moves on.
 * The menu flips and shifts to stay on screen and scrolls inside when it is too tall.
 */
export function DropdownMenu({ trigger, children, label, open: controlled, onOpenChange, side = 'bottom', align = 'start', width, className }) {
  const [open, setOpen] = useOpenState(controlled, onOpenChange);
  const rootRef = useRef(null);
  const menuRef = useRef(null);
  const startAt = useRef('first');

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
    const start = startAt.current === 'last' ? items[items.length - 1] : items.find((el) => el.getAttribute('aria-checked') === 'true') || items[0];
    startAt.current = 'first';
    if (start) start.focus({ preventScroll: true });
    else if (menuRef.current) menuRef.current.focus({ preventScroll: true });
  }, [open]);

  const onKeyDown = (e) => {
    // Keys pressed inside a submenu belong to the submenu.
    if (e.target instanceof Element && e.target.closest('[role="menu"]') !== e.currentTarget) return;
    if (e.key === 'Tab') {
      close(false);
      return;
    }
    menuKeys(e, e.currentTarget);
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
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !open) {
            e.preventDefault();
            startAt.current = e.key === 'ArrowUp' ? 'last' : 'first';
            setOpen(true);
          }
        },
      })
    : trigger;

  return (
    <span ref={rootRef} className="wc-popover-anchor">
      {anchor}
      {open ? (
        <div ref={menuRef} role="menu" aria-label={label} aria-orientation="vertical" tabIndex={-1} className={cx('wc-menu', className)} style={width ? { width: typeof width === 'number' ? `${width}px` : width } : undefined} onKeyDown={onKeyDown}>
          <MenuContext.Provider value={{ close }}>{children}</MenuContext.Provider>
        </div>
      ) : null}
    </span>
  );
}

/**
 * A menu item that opens a second menu beside it.
 *
 * <Submenu icon={FolderInput} label="Move to">
 *   <MenuItem onSelect={() => move('equity')}>Equity</MenuItem>
 *   <MenuItem onSelect={() => move('debt')}>Debt</MenuItem>
 * </Submenu>
 *
 * It opens on hover, on a click, and with Right, Enter or Space; Left or Escape closes it
 * and returns to its item. It opens to the right and flips to the left near the edge.
 * Choosing an item inside closes the whole menu. `hint` is a quiet value before the arrow.
 */
export function Submenu({ label, icon: Icon, hint, disabled = false, width, children }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const focusFirst = useRef(false);
  const timer = useRef(null);
  const id = useId();

  useFloating(open, triggerRef, menuRef, { side: 'right', align: 'start', offset: 2 });
  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open || !focusFirst.current) return;
    focusFirst.current = false;
    const first = menuItems(menuRef.current)[0];
    if (first) first.focus({ preventScroll: true });
  }, [open]);

  const show = (viaKeyboard) => {
    clearTimeout(timer.current);
    if (disabled) return;
    focusFirst.current = Boolean(viaKeyboard);
    if (open && viaKeyboard) {
      focusFirst.current = false;
      const first = menuItems(menuRef.current)[0];
      if (first) first.focus({ preventScroll: true });
    }
    setOpen(true);
  };
  const hide = (refocus) => {
    clearTimeout(timer.current);
    setOpen(false);
    if (refocus && triggerRef.current) triggerRef.current.focus({ preventScroll: true });
  };

  return (
    <div
      ref={rootRef}
      className="wc-menu__sub"
      onBlur={(e) => {
        const next = e.relatedTarget;
        if (next instanceof Node && rootRef.current && !rootRef.current.contains(next)) hide(false);
      }}
      onMouseLeave={() => {
        clearTimeout(timer.current);
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        role="menuitem"
        id={id}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        tabIndex={-1}
        className={cx('wc-menu__item', disabled && 'is-disabled', open && 'is-open')}
        onMouseEnter={(e) => {
          if (disabled) return;
          e.currentTarget.focus({ preventScroll: true });
          clearTimeout(timer.current);
          timer.current = setTimeout(() => show(false), 120);
        }}
        onClick={() => show(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            show(true);
          }
        }}
      >
        {Icon ? <Icon className="wc-menu__icon" size={16} strokeWidth={1.75} aria-hidden="true" /> : null}
        <span className="wc-menu__label">{label}</span>
        {hint ? <span className="wc-menu__hint">{hint}</span> : null}
        <ChevronRight className="wc-menu__more" size={14} strokeWidth={1.75} aria-hidden="true" />
      </button>
      {open ? (
        <div
          ref={menuRef}
          role="menu"
          aria-labelledby={id}
          aria-orientation="vertical"
          tabIndex={-1}
         
          className="wc-menu wc-menu--sub"
          style={width ? { width: typeof width === 'number' ? `${width}px` : width } : undefined}
          onKeyDown={(e) => {
            if (e.target instanceof Element && e.target.closest('[role="menu"]') !== e.currentTarget) return;
            if (e.key === 'ArrowLeft' || e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              hide(true);
              return;
            }
            if (e.key === 'Tab') return;
            if (menuKeys(e, e.currentTarget)) e.stopPropagation();
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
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
