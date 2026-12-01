import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useFirmContext } from '../lib/firm.jsx';
import { activePath, useNav } from './nav.js';

const COLLAPSED_KEY = 'wc_rail_collapsed';

function readCollapsed() {
  try {
    const value = JSON.parse(window.localStorage.getItem(COLLAPSED_KEY));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/**
 * The left rail: every module link and every CRUD resource, grouped and filterable.
 * Press "/" anywhere outside a field to jump to the filter.
 */
export function Rail({ open, onNavigate }) {
  const { groups, isLoading, error } = useNav();
  const firm = useFirmContext();
  const { pathname } = useLocation();
  // Only the best match is highlighted: the longest link path that is this page or a parent of it.
  const current = useMemo(() => activePath(groups, pathname), [groups, pathname]);
  const [filter, setFilter] = useState('');
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const filterRef = useRef(null);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      if (filterRef.current) filterRef.current.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const needle = filter.trim().toLowerCase();
  const visible = useMemo(() => {
    if (!needle) return groups;
    return groups
      .map((group) => ({
        group: group.group,
        links: group.group.toLowerCase().includes(needle) ? group.links : group.links.filter((link) => link.label.toLowerCase().includes(needle)),
      }))
      .filter((group) => group.links.length);
  }, [groups, needle]);

  const toggle = (group) => {
    setCollapsed((current) => {
      const next = current.includes(group) ? current.filter((g) => g !== group) : [...current, group];
      try {
        window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next));
      } catch {
        // Not persisted.
      }
      return next;
    });
  };

  return (
    <aside className={['wc-rail', open && 'is-open'].filter(Boolean).join(' ')}>
      <Link to="/" className="wc-rail__brand" onClick={onNavigate}>
        <span>WealthCortex</span>
        {firm.display_name ? (
          <span className="wc-rail__firm" title={firm.name || firm.display_name}>
            {firm.display_name}
          </span>
        ) : null}
      </Link>
      <div className="wc-rail__filter">
        <label className="visually-hidden" htmlFor="wc-rail-filter">
          Filter navigation
        </label>
        <input
          id="wc-rail-filter"
          ref={filterRef}
          type="search"
          className="wc-input"
          placeholder="Filter pages ( / )"
          autoComplete="off"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && filter) {
              e.stopPropagation();
              setFilter('');
            }
          }}
        />
      </div>
      <nav className="wc-rail__nav" aria-label="Main">
        {visible.map(({ group, links }) => {
          const isCollapsed = !needle && collapsed.includes(group);
          const listId = `wc-rail-${group.toLowerCase().replace(/\W+/g, '-')}`;
          return (
            <section key={group} className="wc-rail__group">
              <h2>
                <button type="button" className="wc-rail__grouphead" aria-expanded={!isCollapsed} aria-controls={listId} onClick={() => toggle(group)} disabled={Boolean(needle)}>
                  <span>{group}</span>
                  <svg width="10" height="6" viewBox="0 0 10 6" aria-hidden="true">
                    <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
                  </svg>
                </button>
              </h2>
              <ul id={listId} hidden={isCollapsed}>
                {links.map((link) => (
                  <li key={link.path}>
                    <Link to={link.path} className={link.path === current ? 'wc-rail__link active' : 'wc-rail__link'} aria-current={link.path === current ? 'page' : undefined} onClick={onNavigate}>
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
        {needle && !visible.length ? <p className="wc-rail__note">No page matches "{filter.trim()}". Try a shorter word.</p> : null}
        {isLoading ? <p className="wc-rail__note">Loading master data pages</p> : null}
        {error ? <p className="wc-rail__note wc-rail__note--error">Master data pages could not be loaded. Reload the page to try again.</p> : null}
      </nav>
    </aside>
  );
}
