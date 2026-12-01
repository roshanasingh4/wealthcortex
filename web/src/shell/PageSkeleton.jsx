import { Skeleton, SkeletonTable } from '../ui/feedback.jsx';
import './boot.css';

/** The shape of a page while its code or first data loads: a title, a row of cards, a table. */
export function PageSkeleton({ label = 'Loading page' }) {
  return (
    <div className="wc-pageskeleton" role="status" aria-label={label}>
      <span className="visually-hidden">{label}</span>
      <Skeleton width={200} height={24} />
      <Skeleton width={320} height={12} />
      <div className="wc-pageskeleton__row" aria-hidden="true">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} width="100%" height={84} radius="var(--radius-lg)" />
        ))}
      </div>
      <SkeletonTable rows={8} columns={5} label={label} />
    </div>
  );
}

/** The whole frame in outline, shown while the application's code loads after sign-in. */
export function ShellSkeleton() {
  return (
    <div className="wc-bootshell">
      <div className="wc-bootshell__side" aria-hidden="true">
        <Skeleton width={150} height={24} />
        <Skeleton width="100%" height={28} radius="var(--radius-md)" />
        {Array.from({ length: 9 }, (_, i) => (
          <Skeleton key={i} width={`${[62, 48, 70, 55, 40, 66, 52, 60, 45][i]}%`} height={14} style={{ marginTop: i % 4 === 0 ? 12 : 0 }} />
        ))}
      </div>
      <div className="wc-bootshell__body">
        <div className="wc-bootshell__bar" aria-hidden="true" />
        <div className="wc-bootshell__page">
          <PageSkeleton label="Loading WealthCortex" />
        </div>
      </div>
    </div>
  );
}
