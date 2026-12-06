import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChartLine, ChevronRight, CirclePlay, Clock, CornerDownLeft, Crosshair, FilePlus2, FileText, Keyboard, Plus, Search, SearchX, ShieldCheck, SunMoon, Upload, User, Users, UsersRound, Wallet } from 'lucide-react';
import { api } from '../lib/api.js';
import { scopeKind, useCoverage } from '../lib/coverage.jsx';
import { humanize } from '../lib/format.js';
import { useTheme } from '../lib/theme.jsx';
import { Highlight, Kbd, Spinner, useToast } from '../ui';
import { trapTab } from '../ui/focus.js';
import { useNav } from './nav.js';
import { navIcon } from './navIcons.js';
import { openShortcuts } from './shortcutsBus.js';

// The command menu: one input that reaches every page, the common actions, clients and
// securities. Cmd/Ctrl+K or "/" opens it; so does the Search button in the sidebar.

const CommandContext = createContext({ open: false, setOpen: () => {} });

/** `{ open, setOpen }` of the command menu. Safe to call outside the provider (it does nothing there). */
export function useCommandMenu() {
  return useContext(CommandContext);
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
/** The key hint for the command menu on this platform: '⌘K' or 'Ctrl K'. */
export const COMMAND_KEY = isMac ? '⌘K' : 'Ctrl K';

/** Owns the open state and the global shortcuts. AppShell mounts it around the whole shell. */
export function CommandMenuProvider({ children }) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
        return;
      }
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      setOpen(true);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const value = useMemo(() => ({ open, setOpen }), [open]);
  return (
    <CommandContext.Provider value={value}>
      {children}
      {open ? <CommandMenu onClose={() => setOpen(false)} /> : null}
    </CommandContext.Provider>
  );
}

const RECENT_KEY = 'wc_command_recent';
const RECENT_MAX = 6;

function readRecent() {
  try {
    const value = JSON.parse(window.localStorage.getItem(RECENT_KEY));
    return Array.isArray(value) ? value.filter((item) => item && item.id && item.label && item.to) : [];
  } catch {
    return [];
  }
}

function remember(item) {
  if (!item.to) return;
  const entry = { id: item.id, label: item.label, hint: item.hint || '', to: item.to, kind: item.kind };
  try {
    const next = [entry, ...readRecent().filter((old) => old.id !== entry.id)].slice(0, RECENT_MAX);
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Not persisted.
  }
}

/**
 * How well `text` matches `query`: higher is better, 0 is no match. A match at the start
 * beats a match at a word start, which beats one inside a word, which beats letters that
 * merely appear in order ("ntx" finds "New transaction").
 */
export function fuzzyScore(text, query) {
  const t = String(text).toLowerCase();
  const q = String(query).trim().toLowerCase();
  if (!q) return 1;
  const at = t.indexOf(q);
  if (at === 0) return 100 - Math.min(t.length - q.length, 20);
  if (at > 0) return (/\s|\/|-/.test(t[at - 1]) ? 80 : 60) - Math.min(at, 20);
  let i = 0;
  let gaps = 0;
  let last = -1;
  for (let j = 0; j < t.length && i < q.length; j += 1) {
    if (t[j] === q[i]) {
      if (last !== -1 && j - last > 1) gaps += 1;
      last = j;
      i += 1;
    }
  }
  return i === q.length ? Math.max(1, 40 - gaps * 6) : 0;
}

function useDebounced(value, delay) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

/** Debounced GET that ignores stale answers. Returns `{ rows, loading }`. */
function useSearch(path, q, enabled) {
  const [state, setState] = useState({ rows: [], loading: false, q: '' });
  useEffect(() => {
    if (!enabled) {
      setState({ rows: [], loading: false, q: '' });
      return undefined;
    }
    const controller = new AbortController();
    setState((s) => ({ ...s, loading: true }));
    api
      .get(path, { q }, { signal: controller.signal })
      .then((data) => setState({ rows: Array.isArray(data) ? data : (data && data.rows) || [], loading: false, q }))
      .catch((error) => {
        if (error && error.name === 'AbortError') return;
        setState({ rows: [], loading: false, q });
      });
    return () => controller.abort();
  }, [path, q, enabled]);
  return state;
}

const CLIENT_ICONS = { account: Wallet, owner: User, family_group: UsersRound };
const CLIENT_KINDS = { account: 'Account', owner: 'Owner', family_group: 'Family group' };

function CommandMenu({ onClose }) {
  const navigate = useNavigate();
  const coverage = useCoverage();
  const toast = useToast();
  const { toggle: toggleTheme, resolved } = useTheme();
  const { groups } = useNav();
  const dialogRef = useRef(null);
  const listRef = useRef(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [recent] = useState(readRecent);

  useEffect(() => {
    const el = dialogRef.current;
    // Whatever had focus gets it back when the menu closes without going anywhere.
    const opener = document.activeElement;
    if (el && !el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
    // autoFocus runs before the dialog is open, where a closed dialog cannot take focus.
    const input = el && el.querySelector('.wc-cmd__input');
    if (input && document.activeElement !== input) input.focus();
    return () => {
      if (opener && opener !== document.body && typeof opener.focus === 'function' && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  // A leading ">" narrows the menu to actions: "> import".
  const actionsOnly = query.trimStart().startsWith('>');
  const q = actionsOnly ? query.trimStart().slice(1).trim() : query.trim();
  const searchQ = useDebounced(actionsOnly ? '' : q, 180);
  const searching = !actionsOnly && searchQ.length >= 2;
  const clients = useSearch('/clients/search', searchQ, searching);
  const securities = useSearch('/securities/search', searchQ, searching);

  const pages = useMemo(
    () =>
      groups.flatMap((group) =>
        group.links.map((link) => ({ id: `page:${link.path}`, kind: 'page', label: link.label, hint: group.group, to: link.path, icon: navIcon(link.path, group.group) })),
      ),
    [groups],
  );

  const actions = useMemo(
    () => [
      { id: 'action:new-transaction', kind: 'action', label: 'New transaction', to: '/transactions/new', icon: FilePlus2, keywords: 'buy sell deposit post entry' },
      { id: 'action:processing', kind: 'action', label: 'Run daily processing', to: '/processing', icon: CirclePlay, keywords: 'day end eod valuation' },
      { id: 'action:import', kind: 'action', label: 'Import data', to: '/imports', icon: Upload, keywords: 'upload file csv statement' },
      { id: 'action:report', kind: 'action', label: 'Run a report', to: '/reports', icon: FileText, keywords: 'statement export pdf' },
      { id: 'action:add-client', kind: 'action', label: 'Add client', to: '/clients', icon: Plus, keywords: 'new family owner account' },
      { id: 'action:add-security', kind: 'action', label: 'New security', to: '/securities/new', icon: ChartLine, keywords: 'new share bond fund instrument' },
      { id: 'action:account-security', kind: 'action', label: 'Account security', hint: 'Two-step sign-in and signed-in devices', to: '/account/security', icon: ShieldCheck, keywords: 'two-step sign-in mfa 2fa authenticator recovery codes sessions devices sign out' },
      { id: 'action:shortcuts', kind: 'action', label: 'Keyboard shortcuts', icon: Keyboard, keywords: 'keys hotkeys help', run: openShortcuts },
      { id: 'action:theme', kind: 'action', label: 'Toggle theme', hint: resolved === 'dark' ? 'Switch to light' : 'Switch to dark', icon: SunMoon, keywords: 'dark light mode appearance', run: toggleTheme, keepOpen: true },
    ],
    [resolved, toggleTheme],
  );

  const sections = useMemo(() => {
    const rank = (items, limit) =>
      items
        .map((item) => ({ item, score: Math.max(fuzzyScore(item.label, q), item.keywords ? fuzzyScore(item.keywords, q) * 0.5 : 0, item.hint && item.kind === 'page' ? fuzzyScore(item.hint, q) * 0.4 : 0) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((entry) => entry.item);

    const out = [];
    if (actionsOnly) {
      const hits = q ? rank(actions, actions.length) : actions;
      if (hits.length) out.push({ title: 'Actions', items: hits });
      return out;
    }
    if (!q) {
      if (recent.length) out.push({ title: 'Recent', items: recent.map((item) => ({ ...item, id: `recent:${item.id}`, recentOf: item.id, icon: item.kind === 'page' ? navIcon(item.to) : item.kind === 'security' ? ChartLine : item.kind === 'client' ? Users : Clock })) });
      out.push({ title: 'Actions', items: actions });
      out.push({ title: 'Pages', items: pages.slice(0, 8) });
      return out;
    }
    const pageHits = rank(pages, 8);
    const actionHits = rank(actions, 5);
    if (pageHits.length) out.push({ title: 'Pages', items: pageHits });
    if (actionHits.length) out.push({ title: 'Actions', items: actionHits });
    if (searching && clients.q === searchQ && clients.rows.length) {
      out.push({
        title: 'Clients',
        items: clients.rows.slice(0, 6).map((row) => {
          const scope = { kind: row.kind, id: row.id, label: row.name };
          const base = { id: `client:${row.kind}:${row.id}`, kind: 'client', label: row.name, code: row.code, hint: `${CLIENT_KINDS[row.kind] || humanize(row.kind)}${row.status && row.status !== 'active' ? `, ${humanize(row.status).toLowerCase()}` : ''}`, icon: CLIENT_ICONS[row.kind] || Users, scope };
          // An account has a page; owners and family groups are looked at through the coverage.
          return row.kind === 'account' ? { ...base, to: `/clients/accounts/${row.id}`, secondary: 'Set as coverage' } : { ...base, primary: 'Set as coverage' };
        }),
      });
    }
    if (searching && securities.q === searchQ && securities.rows.length) {
      out.push({
        title: 'Securities',
        items: securities.rows.slice(0, 6).map((row) => ({ id: `security:${row.id}`, kind: 'security', label: row.name, code: row.code, hint: [row.isin, row.family ? humanize(row.family) : null].filter(Boolean).join('  '), to: `/securities/${row.id}`, icon: ChartLine })),
      });
    }
    return out;
  }, [q, actionsOnly, pages, actions, recent, searching, searchQ, clients, securities]);

  const flat = useMemo(() => sections.flatMap((section) => section.items), [sections]);

  useEffect(() => {
    setActive(0);
  }, [q, actionsOnly]);

  useEffect(() => {
    if (active >= flat.length) setActive(Math.max(0, flat.length - 1));
  }, [flat.length, active]);

  useEffect(() => {
    const el = listRef.current && listRef.current.querySelector('[aria-selected="true"]');
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [active, flat]);

  const setCoverage = useCallback(
    (scope) => {
      coverage.setScope(scope.kind, scope.id, scope.label);
      const kind = scopeKind(scope.kind);
      toast.success(`Coverage set to ${scope.label}`, { description: kind ? kind.label : undefined });
    },
    [coverage, toast],
  );

  const run = (item, { secondary = false } = {}) => {
    if (!item) return;
    if (item.scope && (secondary || !item.to)) {
      setCoverage(item.scope);
      onClose();
      return;
    }
    if (item.run) {
      item.run();
      if (!item.keepOpen) onClose();
      return;
    }
    if (item.to) {
      remember({ ...item, id: item.recentOf || item.id });
      navigate(item.to);
      onClose();
    }
  };

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      // The dialog's own cancel does this in browsers; do it here too so that it never depends on it.
      e.preventDefault();
      onClose();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((i) => (flat.length ? (i + 1) % flat.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((i) => (flat.length ? (i - 1 + flat.length) % flat.length : 0));
    } else if (e.key === 'Home' && !query) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End' && !query) {
      e.preventDefault();
      setActive(Math.max(0, flat.length - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      run(flat[active], { secondary: e.metaKey || e.ctrlKey });
    }
  };

  const current = flat[active];
  const loading = searching && (clients.loading || securities.loading || clients.q !== searchQ);
  let index = -1;

  return (
    <dialog
      ref={dialogRef}
      className="wc-cmd"
      aria-label="Command menu"
      aria-modal="true"
      onKeyDown={(e) => trapTab(e, dialogRef.current)}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="wc-cmd__frame" onKeyDown={onKeyDown}>
        <div className="wc-cmd__inputrow">
          <Search size={16} strokeWidth={1.75} aria-hidden="true" />
          <input
            className="wc-cmd__input"
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-controls={listId}
            aria-activedescendant={current ? `${listId}-${active}` : undefined}
            aria-label="Search pages, actions, clients and securities"
            aria-describedby={`${listId}-hint`}
            placeholder="Search pages, clients and securities, or type > for actions"
            autoComplete="off"
            spellCheck={false}
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {loading ? <Spinner size="sm" label="Searching" hideLabel /> : null}
          {actionsOnly ? <span className="wc-cmd__mode">Actions only</span> : null}
          <Kbd>Esc</Kbd>
        </div>
        <div className="wc-cmd__list" id={listId} ref={listRef} role="listbox" aria-label="Results">
          {sections.map((section) => (
            <div key={section.title} role="group" aria-label={section.title} className="wc-cmd__group">
              <div className="wc-cmd__grouptitle" aria-hidden="true">
                {section.title}
              </div>
              {section.items.map((item) => {
                index += 1;
                const i = index;
                const Icon = item.icon || Crosshair;
                const selected = i === active;
                return (
                  <div key={item.id} id={`${listId}-${i}`} role="option" aria-selected={selected} className={selected ? 'wc-cmd__item is-active' : 'wc-cmd__item'} onMouseMove={() => i !== active && setActive(i)} onClick={(e) => run(item, { secondary: e.metaKey || e.ctrlKey })}>
                    <Icon className="wc-cmd__icon" size={16} strokeWidth={1.75} aria-hidden="true" />
                    <span className="wc-cmd__label">
                      <Highlight text={item.label} query={q} />
                    </span>
                    {item.code ? <span className="wc-cmd__code">{item.code}</span> : null}
                    {item.hint ? <span className="wc-cmd__hint">{item.hint}</span> : null}
                    {item.secondary && selected ? (
                      <button
                        type="button"
                        className="wc-cmd__secondary"
                        tabIndex={-1}
                        onClick={(e) => {
                          e.stopPropagation();
                          run(item, { secondary: true });
                        }}
                      >
                        {item.secondary}
                        <Kbd>{isMac ? '⌘↵' : 'Ctrl ↵'}</Kbd>
                      </button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
          {!flat.length ? (
            loading ? (
              <p className="wc-cmd__empty" role="status">
                Searching…
              </p>
            ) : (
              <div className="wc-cmd__empty" role="status">
                <SearchX size={24} strokeWidth={1.25} aria-hidden="true" />
                <p className="wc-cmd__emptytitle">{actionsOnly ? `No action matches "${q}"` : `Nothing matches "${q}"`}</p>
                <p>{actionsOnly ? 'Remove the > to search pages, clients and securities as well.' : 'Try a page name, a client name or code, or an ISIN. Clients and securities are searched from two letters.'}</p>
              </div>
            )
          ) : null}
        </div>
        <div className="wc-cmd__foot" id={`${listId}-hint`}>
          <span>
            <Kbd aria-label="Up">↑</Kbd>
            <Kbd aria-label="Down">↓</Kbd> to move
          </span>
          <span>
            <Kbd>
              <CornerDownLeft size={10} strokeWidth={2} aria-label="Enter" />
            </Kbd>{' '}
            {current && current.primary ? current.primary.toLowerCase() : current && current.run ? 'to run' : 'to open'}
          </span>
          {current && current.secondary ? (
            <span>
              <Kbd>{isMac ? '⌘↵' : 'Ctrl ↵'}</Kbd> {current.secondary.toLowerCase()}
            </span>
          ) : null}
          {!actionsOnly ? (
            <span>
              <Kbd>
                <ChevronRight size={10} strokeWidth={2.5} aria-label="greater than" />
              </Kbd>{' '}
              actions only
            </span>
          ) : null}
          <span className="wc-cmd__footend">
            <Kbd>Esc</Kbd> to close
          </span>
        </div>
      </div>
    </dialog>
  );
}
