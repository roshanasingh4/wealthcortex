import { SCOPE_KINDS, scopeKind, useCoverage } from '../../lib/coverage.jsx';
import { Button, RefPicker, Select } from '../../ui';

/** The coverage a page should use: the override when one is set, else the one in the context bar. */
export function effectiveCoverage(coverage, override) {
  if (override && (override.scope_kind === 'firm' || override.scope_id)) {
    return {
      scope_kind: override.scope_kind,
      scope_id: override.scope_kind === 'firm' ? null : override.scope_id,
      scope_label: override.scope_kind === 'firm' ? 'All clients' : override.scope_label || `${scopeKind(override.scope_kind)?.label} ${override.scope_id}`,
      overridden: true,
    };
  }
  return { scope_kind: coverage.scope_kind, scope_id: coverage.scope_id, scope_label: coverage.scope_label, overridden: false };
}

/** scope_kind / scope_id as request parameters. */
export const coverageParams = (c) => (c.scope_kind === 'firm' || !c.scope_id ? { scope_kind: 'firm' } : { scope_kind: c.scope_kind, scope_id: c.scope_id });

/**
 * States which coverage a report will run for and lets this one report use another, without touching the
 * coverage chosen in the bar at the top. `value` is null or `{ scope_kind, scope_id, scope_label }`.
 */
export function CoverageOverride({ value, onChange }) {
  const coverage = useCoverage();
  const current = effectiveCoverage(coverage, value);
  if (!value) {
    return (
      <p className="reports-coverage">
        <span>Runs for <strong>{coverage.scope_label}</strong>, the coverage in the bar at the top.</span>
        <Button variant="quiet" size="sm" onClick={() => onChange({ scope_kind: coverage.scope_kind === 'firm' ? 'account' : coverage.scope_kind, scope_id: null, scope_label: '' })}>
          Use another coverage for this report
        </Button>
      </p>
    );
  }
  const kind = scopeKind(value.scope_kind);
  return (
    <div className="reports-coverage reports-coverage--edit" role="group" aria-label="Coverage for this report">
      <Select
        aria-label="Cover by"
        value={value.scope_kind}
        onChange={(next) => onChange({ scope_kind: next || 'firm', scope_id: null, scope_label: '' })}
        options={SCOPE_KINDS.map((k) => ({ value: k.kind, label: k.label }))}
      />
      {kind?.resource ? (
        <RefPicker
          key={value.scope_kind}
          aria-label={kind.label}
          resource={kind.resource}
          value={value.scope_id}
          label={value.scope_label || undefined}
          placeholder={`Search ${kind.label.toLowerCase()}s`}
          onChange={(id, option) => onChange({ ...value, scope_id: id, scope_label: option?.label ?? '' })}
        />
      ) : null}
      <Button variant="quiet" size="sm" onClick={() => onChange(null)}>Use the coverage bar again</Button>
      {!current.overridden ? <span className="muted">Choose a record, or the report runs for {coverage.scope_label}.</span> : null}
    </div>
  );
}
