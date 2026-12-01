import { Fragment, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Dialog, Kbd } from '../ui';
import { COMMAND_KEY } from './CommandMenu.jsx';
import { OPEN_SHORTCUTS_EVENT, openShortcuts } from './shortcutsBus.js';

export { openShortcuts };

/** "g" then one of these keys goes to the page. Shown in the dialog and in the hint while "g" is held in mind. */
export const GO_TO = [
  { key: 'h', label: 'Home', to: '/' },
  { key: 't', label: 'Transactions', to: '/transactions' },
  { key: 'p', label: 'Portfolio holdings', to: '/portfolio/holdings' },
  { key: 'r', label: 'Reports', to: '/reports' },
];

const SECTIONS = [
  {
    title: 'Anywhere',
    rows: [
      { keys: [[COMMAND_KEY], ['/']], label: 'Search pages, actions, clients and securities' },
      { keys: [['?']], label: 'Show this list' },
      { keys: [['[']], label: 'Collapse or expand the sidebar' },
      { keys: [['Esc']], label: 'Close a menu, a popover or a dialog' },
    ],
  },
  {
    title: 'Go to',
    rows: GO_TO.map((item) => ({ keys: [['G', item.key.toUpperCase()]], label: item.label, then: true })),
  },
  {
    title: 'In the search menu',
    rows: [
      { keys: [['↑'], ['↓']], label: 'Move through the results' },
      { keys: [['↵']], label: 'Open the result' },
      { keys: [[COMMAND_KEY.replace('K', '↵')]], label: 'Use an account as the coverage instead of opening it' },
      { keys: [['>']], label: 'Type first to see actions only' },
    ],
  },
  {
    title: 'Menus, tabs and tables',
    rows: [
      { keys: [['↑'], ['↓']], label: 'Move through a menu; type a letter to jump' },
      { keys: [['←'], ['→']], label: 'Switch tab or option; open and close a submenu' },
      { keys: [['Home'], ['End']], label: 'First and last item' },
      { keys: [['↵']], label: 'Open the focused table row' },
    ],
  },
];

const typing = (target) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/**
 * The global keyboard shortcuts that are not the command menu's: "?" opens the list of
 * shortcuts, and "g" followed by a letter goes to a page. Neither fires while typing in
 * a field or while a dialog is open. AppShell mounts it once.
 */
export function Shortcuts() {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [armed, setArmed] = useState(false);
  const timer = useRef(null);
  const armedRef = useRef(false);

  useEffect(() => {
    const disarm = () => {
      clearTimeout(timer.current);
      armedRef.current = false;
      setArmed(false);
    };
    const onKey = (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      if (typing(e.target) || document.querySelector('dialog[open]') || document.querySelector('[role="menu"], [role="listbox"]')) {
        if (armedRef.current) disarm();
        return;
      }
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (armedRef.current) {
        const hit = GO_TO.find((item) => item.key === key);
        disarm();
        if (hit) {
          e.preventDefault();
          navigate(hit.to);
        }
        return;
      }
      if (e.key === '?') {
        e.preventDefault();
        setOpen(true);
      } else if (key === 'g' && !e.shiftKey && !e.repeat) {
        armedRef.current = true;
        setArmed(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(disarm, 1500);
      }
    };
    const onOpen = () => setOpen(true);
    document.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_SHORTCUTS_EVENT, onOpen);
    return () => {
      clearTimeout(timer.current);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_SHORTCUTS_EVENT, onOpen);
    };
  }, [navigate]);

  return (
    <>
      {armed ? (
        <div className="wc-goto" role="status">
          <span className="wc-goto__lead">
            <Kbd>G</Kbd> then
          </span>
          {GO_TO.map((item) => (
            <span key={item.key} className="wc-goto__item">
              <Kbd>{item.key.toUpperCase()}</Kbd> {item.label}
            </span>
          ))}
        </div>
      ) : null}
      <Dialog open={open} onClose={() => setOpen(false)} title="Keyboard shortcuts" description="Everything here also works with the mouse; these are the quick ways." size="lg">
        <div className="wc-shortcuts">
          {SECTIONS.map((section) => (
            <section key={section.title} className="wc-shortcuts__section" aria-label={section.title}>
              <h3>{section.title}</h3>
              <dl>
                {section.rows.map((row) => (
                  <div key={row.label} className="wc-shortcuts__row">
                    <dt>{row.label}</dt>
                    <dd>
                      {row.keys.map((combo, index) => (
                        <Fragment key={combo.join('+')}>
                          {index ? <span className="wc-shortcuts__or">{row.then ? '' : 'or'}</span> : null}
                          {combo.map((key, at) => (
                            <Fragment key={key}>
                              {at ? <span className="wc-shortcuts__or">then</span> : null}
                              <Kbd>{key}</Kbd>
                            </Fragment>
                          ))}
                        </Fragment>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </Dialog>
    </>
  );
}
