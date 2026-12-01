import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router-dom';
import { api, download, errorMessage, fieldErrors } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { Button, EmptyState, ErrorState, Field, LinkButton, PageHeader, Select, Spinner, useToast } from '../../ui';
import { CoverageOverride, coverageParams, effectiveCoverage } from './CoverageOverride.jsx';
import { initialParams, ParamForm } from './ParamForm.jsx';
import { allReports, compact, CONSOLIDATE_OPTIONS, FORMAT_LABELS, useCatalogue } from './reportApi.js';
import { ReportResult } from './ReportResult.jsx';
import './reports.css';

/** The coverage override carried in a deep link, or null. */
function overrideFrom(search) {
  const kind = search.get('scope_kind');
  if (!kind) return null;
  const id = search.get('scope_id');
  return { scope_kind: kind, scope_id: id ? Number(id) : null, scope_label: search.get('scope_label') || '' };
}

function RunForm({ def, defaults }) {
  const coverage = useCoverage();
  const toast = useToast();
  const [search, setSearch] = useSearchParams();
  const [values, setValues] = useState(() => initialParams(def.params, search));
  const [consolidate, setConsolidate] = useState(() => search.get('consolidate_by') || '');
  const [override, setOverride] = useState(() => (def.coverage ? overrideFrom(search) : null));
  const [errors, setErrors] = useState({});
  const [result, setResult] = useState(null);
  const [downloading, setDownloading] = useState(null);

  const scope = effectiveCoverage(coverage, override);
  const hasAsOf = def.params.some((p) => p.name === 'as_of');

  /** What is sent to the server: the form, the coverage and, for an empty "as of", the date in the context bar. */
  const request = useMemo(() => {
    const body = compact(values);
    if (hasAsOf && !body.as_of && coverage.as_of) body.as_of = coverage.as_of;
    if (def.coverage) Object.assign(body, coverageParams(scope));
    if (def.splittable && consolidate) body.consolidate_by = consolidate;
    return body;
  }, [values, hasAsOf, coverage.as_of, def.coverage, def.splittable, scope.scope_kind, scope.scope_id, consolidate]); // eslint-disable-line react-hooks/exhaustive-deps

  const fail = (error) => {
    setErrors(fieldErrors(error));
    toast.error(errorMessage(error));
  };

  const run = useMutation({
    mutationFn: (body) => api.post(`/reports/${def.code}/run`, body),
    onSuccess: (data) => {
      setErrors({});
      setResult(data);
    },
    onError: fail,
  });

  /** Put the run in the address bar so the page can be bookmarked or sent to a colleague. */
  const remember = () => {
    const link = { ...compact(values) };
    if (def.splittable && consolidate) link.consolidate_by = consolidate;
    if (scope.overridden) Object.assign(link, coverageParams(scope), { scope_label: scope.scope_label });
    setSearch({ ...link, run: '1' }, { replace: true });
  };

  const submit = (e) => {
    if (e) e.preventDefault();
    remember();
    run.mutate(request);
  };

  // A deep link with run=1 runs straight away.
  const started = useRef(false);
  useEffect(() => {
    if (started.current || search.get('run') !== '1') return;
    started.current = true;
    run.mutate(request);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (format) => {
    setDownloading(format);
    try {
      await download(`/reports/${def.code}/run`, { ...request, format }, { filename: `${def.code}.${format}` });
      setErrors({});
      toast.success(`${def.name} downloaded as ${FORMAT_LABELS[format]}`);
    } catch (error) {
      fail(error);
    } finally {
      setDownloading(null);
    }
  };

  return (
    <>
      <form className="panel reports-form" onSubmit={submit} noValidate>
        {def.coverage ? <CoverageOverride value={override} onChange={setOverride} /> : null}
        <ParamForm params={def.params} values={values} onChange={setValues} errors={errors} defaults={defaults} asOf={coverage.as_of} />
        {def.splittable ? (
          <div className="reports-split">
            <Field label="Separate statement for" help="Runs the report once for each and shows them one after another." error={errors.consolidate_by}>
              <Select value={consolidate} onChange={setConsolidate} options={CONSOLIDATE_OPTIONS} placeholder="The whole coverage together" />
            </Field>
          </div>
        ) : null}
        <div className="reports-form__actions">
          <Button type="submit" variant="primary" busy={run.isPending}>Run report</Button>
          <span className="reports-form__gap" />
          {Object.keys(FORMAT_LABELS).map((format) => (
            <Button key={format} onClick={() => save(format)} busy={downloading === format} disabled={Boolean(downloading) && downloading !== format}>
              Download {FORMAT_LABELS[format]}
            </Button>
          ))}
        </div>
      </form>
      {run.isPending && !result ? <div className="reports-result"><Spinner label="Running the report" /></div> : null}
      {run.error && !result ? <div className="reports-result"><ErrorState error={run.error} title="The report could not be run" onRetry={() => run.mutate(request)} /></div> : null}
      <ReportResult result={result} stale={run.isPending} />
      {!result && !run.isPending && !run.error ? (
        <div className="reports-result">
          <EmptyState title="Nothing run yet" description="Set the parameters and choose Run report to see it here, or download it straight away." compact />
        </div>
      ) : null}
    </>
  );
}

export function RunReport() {
  const { code } = useParams();
  const catalogue = useCatalogue();
  const def = allReports(catalogue.data).find((r) => r.code === code);
  const back = { to: '/reports', label: 'report catalogue' };

  if (catalogue.isPending) {
    return (
      <>
        <PageHeader title="Report" back={back} />
        <Spinner label="Loading the report" />
      </>
    );
  }
  if (catalogue.error) {
    return (
      <>
        <PageHeader title="Report" back={back} />
        <ErrorState error={catalogue.error} onRetry={catalogue.refetch} />
      </>
    );
  }
  if (!def) {
    return (
      <>
        <PageHeader title="Report not found" back={back} />
        <EmptyState
          title="This report is not in your catalogue"
          description="It may have been renamed, or your role may not include it."
          action={<LinkButton to="/reports" variant="primary">Open the report catalogue</LinkButton>}
        />
      </>
    );
  }
  return (
    <>
      <PageHeader title={def.name} description={def.description} back={back} />
      <RunForm key={def.code} def={def} defaults={catalogue.data.defaults} />
    </>
  );
}
