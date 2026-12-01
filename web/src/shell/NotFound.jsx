import { useMemo } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Home, Search } from 'lucide-react';
import { Button, Kbd, LinkButton } from '../ui';
import { setBreadcrumb, setPageTitle } from '../ui/pageTitle.js';
import { useEffect } from 'react';
import { COMMAND_KEY, fuzzyScore, useCommandMenu } from './CommandMenu.jsx';
import { useNav } from './nav.js';
import { navIcon } from './navIcons.js';
import './boot.css';

/** Pages whose address or name resembles the one that was not found. */
function nearest(groups, pathname) {
  const words = pathname.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 2 && !/^\d+$/.test(word));
  if (!words.length) return [];
  const scored = [];
  for (const group of groups) {
    for (const link of group.links) {
      const haystack = `${link.label} ${link.path.replace(/[/-]/g, ' ')}`;
      const score = Math.max(...words.map((word) => fuzzyScore(haystack, word)));
      if (score >= 55) scored.push({ ...link, group: group.group, score });
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, 4);
}

/** The page for an address that leads nowhere, shown inside the frame so the way out is one click. */
export function NotFound() {
  const { pathname } = useLocation();
  const { groups } = useNav();
  const command = useCommandMenu();
  const near = useMemo(() => nearest(groups, pathname), [groups, pathname]);

  useEffect(() => {
    document.title = 'Page not found | WealthCortex';
    setPageTitle('Page not found');
    setBreadcrumb('');
    return () => setPageTitle('');
  }, []);

  return (
    <div className="wc-notfound">
      <span className="wc-notfound__code">Error 404</span>
      <h1>Page not found</h1>
      <p className="wc-notfound__text">Nothing lives at this address. The link may be out of date, or the page may have moved or been removed.</p>
      <code className="wc-notfound__path">{pathname}</code>
      <div className="wc-notfound__actions">
        <LinkButton to="/" variant="primary" icon={Home}>
          Go to home
        </LinkButton>
        <Button icon={Search} onClick={() => command.setOpen(true)}>
          Search pages
          <Kbd>{COMMAND_KEY}</Kbd>
        </Button>
      </div>
      {near.length ? (
        <section className="wc-notfound__near" aria-labelledby="wc-notfound-near">
          <h2 id="wc-notfound-near">Pages with a similar name</h2>
          <ul>
            {near.map((link) => {
              const Icon = navIcon(link.path, link.group);
              return (
                <li key={link.path}>
                  <Link className="wc-notfound__link" to={link.path}>
                    <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
                    <span>{link.label}</span>
                    <span className="wc-notfound__group">{link.group}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
