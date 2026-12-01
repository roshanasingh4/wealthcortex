import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useParams, useSearchParams } from 'react-router-dom';
import { api, download, errorMessage, fieldErrors } from '../../lib/api.js';
import { useCoverage } from '../../lib/coverage.jsx';
import { ChevronDown, Download, FileBarChart, FileQuestion, FileSpreadsheet, FileText, Play, Table2 } from 'lucide-react';
import { Button, Card, CardBody, CardFooter, CardHeader, DropdownMenu, EmptyState, ErrorState, Field, LinkButton, MenuItem, PageHeader, Select, Skeleton, SkeletonTable, SkeletonText, useToast } from '../../ui';
import { CoverageOverride, coverageParams, effectiveCoverage } from './CoverageOverride.jsx';
import { initialParams, ParamForm } from './ParamForm.jsx';
import { allReports, compact, CONSOLIDATE_OPTIONS, FORMAT_LABELS, useCatalogue } from './reportApi.js';
import { ReportResult } from './ReportResult.jsx';
import './reports.css';

const FORMAT_ICONS = { pdf: FileText, xlsx: FileSpreadsheet, csv: Table2 };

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

  const hasResult = Boolean(result);
  return (
    <div className="reports-run">
      <Card as="form" className="reports-params" aria-label="Parameters" onSubmit={submit} noValidate>
        <CardHeader title="Parameters" divided />
        <CardBody className="reports-params__body">
          {def.coverage ? <CoverageOverride value={override} onChange={setOverride} /> : null}
          <ParamForm params={def.params} values={values} onChange={setValues} errors={errors} defaults={defaults} asOf={coverage.as_of} columns={1} />
          {def.splittable ? (
            <Field label="Separate statement for" help="Runs the report once for each and shows them one after another." error={errors.consolidate_by}>
              <Select value={consolidate} onChange={setConsolidate} options={CONSOLIDATE_OPTIONS} placeholder="The whole coverage together" />
            </Field>
          ) : null}
        </CardBody>
        <CardFooter className="reports-params__actions">
          <DropdownMenu
            label="Export as"
            trigger={<Button icon={Download} iconRight={ChevronDown} busy={Boolean(downloading)}>Export</Button>}
          >
            {Object.keys(FORMAT_LABELS).map((format) => (
              <MenuItem key={format} icon={FORMAT_ICONS[format]} onSelect={() => save(format)}>
                {FORMAT_LABELS[format]}
              </MenuItem>
            ))}
          </DropdownMenu>
          <Button type="submit" variant="primary" icon={Play} busy={run.isPending}>Run report</Button>
        </CardFooter>
      </Card>

      <div className="reports-run__result">
        {run.isPending && !hasResult ? <ResultSkeleton title={def.name} /> : null}
        {run.error && !hasResult && !run.isPending ? (
          <div className="reports-doc reports-doc--state">
            <ErrorState compact error={run.error} title="The report could not be run" onRetry={() => run.mutate(request)} />
          </div>
        ) : null}
        <ReportResult result={result} stale={run.isPending} />
        {!hasResult && !run.isPending && !run.error ? (
          <div className="reports-doc reports-doc--state">
            <EmptyState compact icon={FileBarChart} title="Nothing run yet" description="Set the parameters and run the report to read it here, or export it straight to a file." />
          </div>
        ) : null}
      </div>
    </div>
  );
}

function ResultSkeleton({ title }) {
  return (
    <div className="reports-doc" role="status">
      <span className="visually-hidden">Running {title}</span>
      <div className="reports-doc__head" aria-hidden="true">
        <Skeleton width={260} height={18} />
        <Skeleton width={180} height={12} style={{ marginTop: 10 }} />
      </div>
      <div className="reports-doc__body" aria-hidden="true">
        <SkeletonTable rows={10} columns={5} />
      </div>
    </div>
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
        <div className="reports-run">
          <Card padded className="reports-params" role="status">
            <span className="visually-hidden">Loading the report</span>
            <SkeletonText lines={6} />
          </Card>
          <div className="reports-run__result">
            <div className="reports-doc reports-doc--state" aria-hidden="true">
              <SkeletonText lines={4} />
            </div>
          </div>
        </div>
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
          icon={FileQuestion}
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
