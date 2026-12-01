import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronRight, PanelLeftClose, PanelLeftOpen, Search } from 'lucide-react';
import { useFirmContext } from '../lib/firm.jsx';
import { Avatar, DropdownMenu, IconButton, Kbd, MenuItem, MenuLabel, Tooltip, cx } from '../ui';
import { COMMAND_KEY, useCommandMenu } from './CommandMenu.jsx';
import { activePath, useNav } from './nav.js';
import { GROUP_ICONS, navIcon } from './navIcons.js';
import { UserMenu } from './UserMenu.jsx';

const STATE_KEY = 'wc_sidebar';
/** Groups that start collapsed until the user opens them. */
const COLLAPSED_BY_DEFAULT = ['Reference', 'Administration'];

function readState() {
  try {
    const value = JSON.parse(window.localStorage.getItem(STATE_KEY));
    if (value && typeof value === 'object') return { rail: Boolean(value.rail), groups: value.groups && typeof value.groups === 'object' ? value.groups : {} };
  } catch {
    // Fall through to the defaults.
  }
  return { rail: false, groups: {} };
}

function writeState(state) {
  try {
    window.localStorage.setItem(STATE_KEY, JSON.stringify(state));
  } catch {
    // Not persisted.
  }
}

/**
 * The sidebar: the firm, the search button, every module link and CRUD resource in
 * collapsible groups with an icon each, and the signed-in user at the bottom.
 * It collapses to a 52px icon rail (remembered), and is a drawer under 900px, where
 * `open` shows it and `onNavigate` is called when a link is followed.
 */
export function Sidebar({ open = false, onNavigate }) {
  const { groups, isLoading, error } = useNav();
  const firm = useFirmContext();
  const command = useCommandMenu();
  const { pathname } = useLocation();
  // Only the best match is highlighted: the longest link path that is this page or a parent of it.
  const current = useMemo(() => activePath(groups, pathname), [groups, pathname]);
  const [state, setState] = useState(readState);

  const update = (patch) =>
    setState((old) => {
      const next = { ...old, ...patch };
      writeState(next);
      return next;
    });

  // "[" collapses and expands the sidebar, as in other tools of this kind.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== '[' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (document.querySelector('dialog[open]')) return;
      setState((old) => {
        const next = { ...old, rail: !old.rail };
        writeState(next);
        return next;
      });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // The drawer always shows the full sidebar.
  const rail = state.rail && !open;
  const isCollapsed = (group) => (group in state.groups ? Boolean(state.groups[group]) : COLLAPSED_BY_DEFAULT.includes(group));
  const toggleGroup = (group) => update({ groups: { ...state.groups, [group]: !isCollapsed(group) } });

  const firmName = firm.display_name;
  const openSearch = () => {
    if (onNavigate) onNavigate();
    command.setOpen(true);
  };

  return (
    <aside className={cx('wc-sidebar', rail && 'is-rail', open && 'is-open')} aria-label="Sidebar">
      <div className="wc-sidebar__head">
        <Link to="/" className="wc-sidebar__brand" onClick={onNavigate} title={firm.name || undefined}>
          <Avatar name={firmName || 'WealthCortex'} size={24} square className="wc-sidebar__tile" />
          <span className="wc-sidebar__names">
            {firmName ? <span className="wc-sidebar__firm">{firmName}</span> : null}
            <span className={firmName ? 'wc-sidebar__product' : 'wc-sidebar__firm'}>WealthCortex</span>
          </span>
        </Link>
        <IconButton
          className="wc-sidebar__toggle"
          icon={rail ? PanelLeftOpen : PanelLeftClose}
          label={rail ? 'Expand sidebar' : 'Collapse sidebar'}
          shortcut="["
          tooltipSide={rail ? 'right' : 'bottom'}
          size="sm"
          onClick={() => update({ rail: !state.rail })}
        />
      </div>

      <div className="wc-sidebar__search">
        <Tooltip content="Search" shortcut={COMMAND_KEY} side="right" disabled={!rail}>
          <button type="button" className="wc-sidebar__searchbtn" onClick={openSearch} aria-label="Search" aria-keyshortcuts="Meta+K Control+K">
            <Search size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="wc-sidebar__searchtext">Search</span>
            <Kbd>{COMMAND_KEY}</Kbd>
          </button>
        </Tooltip>
      </div>

      <nav className="wc-sidebar__nav" aria-label="Main">
        {groups.map(({ group, links }) => {
          const holdsCurrent = links.some((link) => link.path === current);
          // A collapsed group that holds the current page shows just that page.
          const collapsed = isCollapsed(group);
          const listId = `wc-nav-${group.toLowerCase().replace(/\W+/g, '-')}`;
          const GroupIcon = GROUP_ICONS[group] || navIcon('', group);

          if (rail && collapsed) {
            return (
              <section key={group} className="wc-sidebar__group">
                <DropdownMenu
                  side="right"
                  label={group}
                  trigger={
                    <IconButton icon={GroupIcon} label={group} tooltipSide="right" className={cx('wc-sidebar__railbtn', holdsCurrent && 'is-active')}>
                      <ChevronRight className="wc-sidebar__railmore" size={10} strokeWidth={2} aria-hidden="true" />
                    </IconButton>
                  }
                >
                  <MenuLabel>{group}</MenuLabel>
                  {links.map((link) => (
                    <MenuItem key={link.path} to={link.path} icon={navIcon(link.path, group)} onSelect={onNavigate}>
                      {link.label}
                    </MenuItem>
                  ))}
                </DropdownMenu>
              </section>
            );
          }

          const shown = collapsed ? links.filter((link) => link.path === current) : links;
          return (
            <section key={group} className="wc-sidebar__group">
              <h2 className="wc-sidebar__grouphead">
                <button type="button" aria-expanded={!collapsed} aria-controls={listId} onClick={() => toggleGroup(group)}>
                  <span>{group}</span>
                  <ChevronRight size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              </h2>
              <ul id={listId} hidden={!shown.length}>
                {shown.map((link) => {
                  const Icon = navIcon(link.path, group);
                  const active = link.path === current;
                  return (
                    <li key={link.path}>
                      <Tooltip content={link.label} side="right" disabled={!rail}>
                        <Link to={link.path} className={cx('wc-sidebar__link', active && 'active')} aria-current={active ? 'page' : undefined} onClick={onNavigate}>
                          <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                          <span className="wc-sidebar__label">{link.label}</span>
                        </Link>
                      </Tooltip>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {isLoading ? <p className="wc-sidebar__note">Loading master data pages</p> : null}
        {error ? <p className="wc-sidebar__note wc-sidebar__note--error">Master data pages could not be loaded. Reload the page to try again.</p> : null}
      </nav>

      <div className="wc-sidebar__foot">
        <UserMenu rail={rail} onNavigate={onNavigate} />
      </div>
    </aside>
  );
}
