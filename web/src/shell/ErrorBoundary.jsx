import { Component } from 'react';
import { RotateCw, TriangleAlert } from 'lucide-react';
import { Button } from '../ui/Button.jsx';
import './boot.css';

// A chunk that will not load usually means a new version was deployed while this tab
// was open: the file names it knows are gone.
const isChunkError = (error) => Boolean(error) && /Loading chunk|dynamically imported module|module script failed|Importing a module script failed/i.test(String(error.message || error));

/**
 * Catches a render error below it and shows a designed message instead of a blank page.
 *
 * <ErrorBoundary>…the whole app…</ErrorBoundary>            a full page with "Reload"
 * <ErrorBoundary inline resetKey={location.pathname}>…</ErrorBoundary>
 *                                                           inside the frame: the sidebar
 *                                                           stays, and moving to another
 *                                                           page clears the error
 */
export class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error: error || new Error('Unknown error') };
  }

  componentDidCatch(error, info) {
    // Leave a trace for whoever opens the console; nothing is sent anywhere.
    // eslint-disable-next-line no-console
    console.error('WealthCortex could not show this page.', error, info && info.componentStack);
  }

  componentDidUpdate(previous) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    const { inline = false } = this.props;
    const stale = isChunkError(error);
    const reload = () => window.location.reload();
    return (
      <div className={inline ? 'wc-fault wc-fault--inline' : 'wc-fault'} role="alert">
        <div className="wc-fault__card">
          <span className="wc-fault__mark">
            <TriangleAlert size={18} strokeWidth={1.75} aria-hidden="true" />
          </span>
          <h1 className="wc-fault__title">{stale ? 'A newer version is ready' : inline ? 'This page could not be shown' : 'WealthCortex stopped working'}</h1>
          <p className="wc-fault__text">
            {stale
              ? 'The application was updated while this tab was open. Reload to pick up the new version; nothing you saved is lost.'
              : 'Something failed while drawing the page. Your data is safe: nothing was saved or changed by this. Reload to carry on, and tell an administrator if it happens again on the same page.'}
          </p>
          {!stale ? (
            <details className="wc-fault__detail">
              <summary>Technical detail</summary>
              <pre>{String((error && (error.stack || error.message)) || error)}</pre>
            </details>
          ) : null}
          <div className="wc-fault__actions">
            <Button variant="primary" icon={RotateCw} onClick={reload}>
              Reload
            </Button>
            {/* A plain link on purpose: the router may be what broke. */}
            <a className="wc-btn wc-btn--ghost" href="/">
              Go to home
            </a>
          </div>
        </div>
      </div>
    );
  }
}
