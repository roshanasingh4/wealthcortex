import { useEffect, useRef, useState } from 'react';
import { useIsFetching, useIsMutating } from '@tanstack/react-query';
import { useLocation } from 'react-router-dom';

// Queries that poll in the background (the counts in the top bar) mark themselves with
// `meta: { background: true }` so that they do not light the bar every two minutes.
const foreground = { predicate: (query) => !(query.meta && query.meta.background) };

const SHOW_AFTER = 180; // quicker than this and nobody needs telling
const HOLD_DONE = 220;

/**
 * A slim bar across the top of the page area while a route's data is on its way (any
 * TanStack Query fetch or mutation) and for a moment after moving between pages. It takes
 * the place of full-page spinners: the page keeps its skeleton or its previous data, and
 * this says that something is still coming.
 */
export function TopProgress() {
  const fetching = useIsFetching(foreground);
  const mutating = useIsMutating();
  const { pathname } = useLocation();
  const [phase, setPhase] = useState('idle'); // idle | running | done
  const timer = useRef(null);
  const busy = fetching + mutating > 0;
  const moved = useRef(pathname);

  useEffect(() => {
    clearTimeout(timer.current);
    const navigated = moved.current !== pathname;
    moved.current = pathname;
    if (busy) {
      if (phase === 'running') return undefined;
      // After a navigation show it at once; for a background refetch wait and see.
      timer.current = setTimeout(() => setPhase('running'), navigated ? 0 : SHOW_AFTER);
    } else if (phase === 'running') {
      setPhase('done');
    } else if (phase === 'done') {
      timer.current = setTimeout(() => setPhase('idle'), HOLD_DONE);
    }
    return () => clearTimeout(timer.current);
  }, [busy, phase, pathname]);

  return (
    <div className={`wc-topprogress is-${phase}`} role="progressbar" aria-label="Loading" aria-hidden={phase === 'idle' || undefined} aria-busy={phase === 'running' || undefined}>
      <span className="wc-topprogress__bar" />
    </div>
  );
}
