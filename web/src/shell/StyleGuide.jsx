import { useEffect, useState } from 'react';
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Line, Tooltip as ChartTip, XAxis, YAxis } from 'recharts';
import { Archive, Copy, Download, FileSpreadsheet, Landmark, Lock, MoreHorizontal, Pencil, Plus, RefreshCw, Settings, Trash2, Upload, Wallet } from 'lucide-react';
import { formatDate, formatMoney } from '../lib/format.js';
import { useTheme } from '../lib/theme.jsx';
import {
  Avatar,
  Badge,
  Banner,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  ChartFrame,
  ChartTooltip,
  Checkbox,
  ConfirmDialog,
  DataTable,
  DateInput,
  Delta,
  Dialog,
  DropdownMenu,
  EmptyState,
  ErrorState,
  Field,
  FilterBar,
  FilterChip,
  FormActions,
  FormGrid,
  FormSection,
  IconButton,
  Kbd,
  KeyValue,
  LinkButton,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MetricCard,
  MetricRow,
  Money,
  Num,
  NumberInput,
  PageHeader,
  Pagination,
  Popover,
  ProgressBar,
  RefPicker,
  SearchInput,
  Section,
  SegmentedControl,
  Select,
  Skeleton,
  SkeletonTable,
  SkeletonText,
  Spinner,
  StackedBar,
  StatusBadge,
  Stepper,
  Switch,
  Tabs,
  Textarea,
  TextInput,
  Tooltip,
  chartTheme,
  compactNumber,
  seriesColor,
  useToast,
  NoAccess,
} from '../ui';
import { Patterns } from './StyleGuidePatterns.jsx';
import './styleguide.css';

// The living reference for the design system: every component, in its states, with the
// import line and a minimal snippet. Module engineers restyle screens against this page.
// All data here is invented.

const IMPORT_UI = "import { … } from '../../ui';";

/** One documented component: its name, how to import it, a live preview and a snippet. */
function Demo({ name, imports, code, note, children, compare, wide = false, plain = false }) {
  return (
    <section className={wide ? 'sg-demo sg-demo--wide' : 'sg-demo'} aria-label={name}>
      <header className="sg-demo__head">
        <h3>{name}</h3>
        <code>{imports ? `import { ${imports} } from '../../ui';` : IMPORT_UI}</code>
      </header>
      {note ? <p className="sg-demo__note">{note}</p> : null}
      {compare ? (
        <div className="sg-demo__themes">
          <div className={plain ? 'sg-demo__stage sg-demo__stage--plain' : 'sg-demo__stage'} data-theme="light">
            <span className="sg-demo__theme">Light</span>
            {children}
          </div>
          <div className={plain ? 'sg-demo__stage sg-demo__stage--plain' : 'sg-demo__stage'} data-theme="dark">
            <span className="sg-demo__theme">Dark</span>
            {children}
          </div>
        </div>
      ) : (
        <div className={plain ? 'sg-demo__stage sg-demo__stage--plain' : 'sg-demo__stage'}>{children}</div>
      )}
      {code ? (
        <pre className="sg-demo__code">
          <code>{code.trim()}</code>
        </pre>
      ) : null}
    </section>
  );
}

const Row = ({ children, label }) => (
  <div className="sg-row">
    {label ? <span className="sg-row__label">{label}</span> : null}
    <div className="sg-row__items">{children}</div>
  </div>
);

const COLOR_TOKENS = [
  ['--bg', 'Page'],
  ['--bg-subtle', 'Sidebar, table header, hover'],
  ['--bg-muted', 'Pressed, selected, skeleton'],
  ['--surface', 'Cards, inputs'],
  ['--surface-raised', 'Menus, popovers, dialogs'],
  ['--border', 'Default hairline'],
  ['--border-strong', 'Inputs, hovered borders'],
  ['--text', 'Primary text'],
  ['--text-secondary', 'Labels, descriptions'],
  ['--text-tertiary', 'Placeholders, icons, meta'],
  ['--accent', 'Focus, links, selection'],
  ['--accent-subtle', 'Selected backgrounds'],
  ['--primary', 'Primary button'],
  ['--positive', 'Gains, success'],
  ['--positive-subtle', ''],
  ['--negative', 'Losses, errors, destructive'],
  ['--negative-subtle', ''],
  ['--warning', 'Pending, needs attention'],
  ['--warning-subtle', ''],
  ['--info', 'Informational'],
  ['--info-subtle', ''],
];

const TYPE_SCALE = [
  ['--fs-28', '28 / 600', 'Headline metric', '₹1,66,19,35,738'],
  ['--fs-20', '20 / 600', 'Page title, metric value', 'Fee templates'],
  ['--fs-16', '16 / 600', 'Dialog title', 'Reverse this transaction?'],
  ['--fs-14', '14 / 600', 'Card and section title', 'Top holdings'],
  ['--fs-13', '13 / 400', 'Base text, tables, controls', 'Meridian Bank Ltd'],
  ['--fs-12', '12 / 500', 'Table header, badge, help', 'Market value'],
  ['--fs-11', '11 / 400', 'Meta, key hints', 'INEZ01Z01001'],
];

function Foundations() {
  return (
    <>
      <Demo name="Colour tokens" imports={null} compare plain note="Every colour is a token with a light and a dark value. Module CSS uses these names and nothing else: never a hex, never rgb()." code={`.fees-total { color: var(--text); border-top: 1px solid var(--border); }\n.fees-total--late { color: var(--negative); background: var(--negative-subtle); }`} wide>
        <ul className="sg-swatches">
          {COLOR_TOKENS.map(([token, use]) => (
            <li key={token}>
              <span className="sg-swatches__chip" style={{ background: `var(${token})` }} />
              <span className="sg-swatches__name">{token}</span>
              <span className="sg-swatches__use">{use}</span>
            </li>
          ))}
        </ul>
      </Demo>
      <Demo name="Chart series" imports="seriesColor, chartTheme" compare plain note="In this order. The grey one is always the benchmark, dashed. seriesColor(i) gives the CSS value." code={`<Swatch color={seriesColor(0)} />   // 'var(--chart-1)'`}>
        <Row>
          {[0, 1, 2, 3, 4, 5, 6].map((i) => (
            <span key={i} className="sg-series">
              <span style={{ background: seriesColor(i) }} />
              --chart-{i + 1}
            </span>
          ))}
        </Row>
      </Demo>
      <Demo name="Type scale" imports={null} plain note="Geist for text, Geist Mono for codes, ids, ISINs and key hints. Sentence case everywhere; no all-caps. Use the --fs-* tokens; do not invent sizes." code={`.fees-figure { font-size: var(--fs-20); font-weight: 600; letter-spacing: var(--tracking-tight); }\n<span className="mono">INEZ01Z01001</span>`} wide>
        <table className="sg-type">
          <tbody>
            {TYPE_SCALE.map(([token, spec, use, sample]) => (
              <tr key={token}>
                <td className="mono">{token}</td>
                <td>{spec}</td>
                <td className="muted">{use}</td>
                <td style={{ fontSize: `var(${token})`, fontWeight: /600/.test(spec) ? 600 : /500/.test(spec) ? 500 : 400, fontFamily: token === '--fs-11' ? 'var(--font-mono)' : undefined }}>{sample}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Demo>
      <Demo name="Space, radius, depth" imports={null} plain note="Spacing is on a 4px step (--space-1 … --space-12). Radius: 4 badges, 6 controls, 8 cards and tables, 12 dialogs. Shadows only on things that float." code={`gap: var(--space-4);  border-radius: var(--radius-lg);  box-shadow: var(--shadow-menu);`}>
        <Row label="Space">
          {[1, 2, 3, 4, 5, 6, 8, 10].map((n) => (
            <span key={n} className="sg-space">
              <span style={{ width: `var(--space-${n})`, height: `var(--space-${n})` }} />
              {n}
            </span>
          ))}
        </Row>
        <Row label="Radius">
          {['sm', 'md', 'lg', 'xl'].map((r) => (
            <span key={r} className="sg-radius" style={{ borderRadius: `var(--radius-${r})` }}>
              {r}
            </span>
          ))}
        </Row>
        <Row label="Depth">
          <span className="sg-depth" style={{ boxShadow: 'var(--shadow-menu)' }}>
            menu
          </span>
          <span className="sg-depth" style={{ boxShadow: 'var(--shadow-dialog)' }}>
            dialog
          </span>
        </Row>
      </Demo>
    </>
  );
}

function Actions() {
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Demo
        name="Button"
        imports="Button, LinkButton"
        compare
        note="One primary per view. Secondary is the default. Ghost for low-emphasis actions; danger for destructive ones (solid red only inside a confirm dialog). Buttons say what happens."
        code={`<Button variant="primary" onClick={save} busy={saving}>Save broker</Button>\n<Button icon={Download} onClick={exportCsv}>Export</Button>\n<Button variant="ghost" size="sm">Clear filters</Button>\n<Button variant="danger" icon={Trash2}>Delete template</Button>\n<LinkButton to="/r/brokers/new" variant="primary" icon={Plus}>New broker</LinkButton>`}
      >
        <Row label="Variants">
          <Button variant="primary">Save broker</Button>
          <Button>Cancel</Button>
          <Button variant="ghost">Clear filters</Button>
          <Button variant="danger">Delete template</Button>
        </Row>
        <Row label="With icon">
          <Button variant="primary" icon={Plus}>
            New broker
          </Button>
          <Button icon={Download}>Export</Button>
          <Button variant="ghost" icon={RefreshCw}>
            Refresh
          </Button>
          <Button variant="danger" icon={Trash2}>
            Delete
          </Button>
        </Row>
        <Row label="Small (28px)">
          <Button variant="primary" size="sm">
            Approve
          </Button>
          <Button size="sm">Reject</Button>
          <Button variant="ghost" size="sm">
            View all
          </Button>
        </Row>
        <Row label="States">
          <Button variant="primary" busy>
            Saving
          </Button>
          <Button busy={busy} onClick={() => { setBusy(true); setTimeout(() => setBusy(false), 1500); }}>
            Click to run
          </Button>
          <Button variant="primary" disabled>
            Disabled
          </Button>
          <Button disabled>Disabled</Button>
        </Row>
      </Demo>
      <Demo name="IconButton" imports="IconButton" compare note="Square, icon only. `label` is required: it is the accessible name and the tooltip. Pass `to` to render a link." code={`<IconButton icon={Pencil} label="Edit broker" onClick={edit} />\n<IconButton icon={Bell} label="Alerts" to="/alerts" />\n<IconButton icon={MoreHorizontal} label="More actions" size="sm" variant="secondary" />`}>
        <Row>
          <IconButton icon={Pencil} label="Edit broker" />
          <IconButton icon={Copy} label="Duplicate" shortcut="D" />
          <IconButton icon={Settings} label="Settings" variant="secondary" />
          <IconButton icon={MoreHorizontal} label="More actions" size="sm" />
          <IconButton icon={Trash2} label="Delete" size="sm" variant="secondary" disabled />
        </Row>
      </Demo>
      <Demo name="DropdownMenu" imports="DropdownMenu, MenuItem, MenuSeparator, MenuLabel" note="Arrow keys move, Enter chooses, Escape closes and returns focus. `checked` makes radio items." code={`<DropdownMenu trigger={<Button iconRight={ChevronDown}>Actions</Button>} align="start">\n  <MenuItem icon={Pencil} onSelect={edit} shortcut="E">Edit</MenuItem>\n  <MenuItem icon={Copy} onSelect={duplicate}>Duplicate</MenuItem>\n  <MenuSeparator />\n  <MenuItem icon={Trash2} danger onSelect={ask}>Delete</MenuItem>\n</DropdownMenu>`}>
        <Row>
          <DropdownMenu trigger={<Button>Actions</Button>}>
            <MenuLabel>Fee template</MenuLabel>
            <MenuItem icon={Pencil} shortcut="E">
              Edit
            </MenuItem>
            <MenuItem icon={Copy}>Duplicate</MenuItem>
            <MenuItem icon={Archive} disabled>
              Archive
            </MenuItem>
            <MenuSeparator />
            <MenuItem icon={Trash2} danger>
              Delete
            </MenuItem>
          </DropdownMenu>
          <DropdownMenu align="end" trigger={<IconButton icon={MoreHorizontal} label="Row actions" variant="secondary" />}>
            <MenuItem icon={Pencil}>Edit</MenuItem>
            <MenuItem icon={Trash2} danger>
              Delete
            </MenuItem>
          </DropdownMenu>
        </Row>
      </Demo>
      <Demo name="Tooltip and Kbd" imports="Tooltip, Kbd" note="Tooltips describe; they never carry the only name of a control." code={`<Tooltip content="Collapse sidebar" shortcut="["><Button>Hover me</Button></Tooltip>\nPress <Kbd>⌘K</Kbd> to search`}>
        <Row>
          <Tooltip content="Collapse sidebar" shortcut="[">
            <Button>Hover or focus me</Button>
          </Tooltip>
          <span>
            Press <Kbd>⌘K</Kbd> or <Kbd>/</Kbd> to search, <Kbd>Esc</Kbd> to close
          </span>
        </Row>
      </Demo>
    </>
  );
}

const KINDS = [
  { value: 'full', label: 'Full service' },
  { value: 'discount', label: 'Discount' },
  { value: 'institutional', label: 'Institutional' },
];

function Forms() {
  const [v, setV] = useState({ code: 'KEST', name: 'Kestrel Securities', rate: '0.1000', date: '2026-04-01', kind: 'full', notes: '', active: true, digest: true, q: 'kest', range: '12' });
  const set = (key) => (value) => setV((old) => ({ ...old, [key]: value }));
  return (
    <>
      <Demo
        name="Field and inputs"
        imports="Field, TextInput, NumberInput, DateInput, Select, Textarea, FormGrid"
        compare
        note="Every control is controlled and calls onChange with the value. Field supplies the label, the help line and the error, and wires them to the control. `helpTip` is the longer explanation: a small ? beside the label (Registered on)."
        code={`<FormGrid columns={2}>\n  <Field label="Code" required error={errors.code}>\n    <TextInput value={v.code} onChange={set('code')} />\n  </Field>\n  <Field label="Brokerage rate" help="Percent of trade value">\n    <NumberInput value={v.rate} onChange={set('rate')} />\n  </Field>\n  <Field label="Notes" span="full"><Textarea value={v.notes} onChange={set('notes')} /></Field>\n</FormGrid>`}
        wide
      >
        <FormGrid columns={3}>
          <Field label="Code" required>
            <TextInput value={v.code} onChange={set('code')} />
          </Field>
          <Field label="Name" help="Shown in pickers and on contract notes">
            <TextInput value={v.name} onChange={set('name')} />
          </Field>
          <Field label="Brokerage rate" error="Enter a rate between 0 and 5.">
            <NumberInput value={v.rate} onChange={set('rate')} />
          </Field>
          <Field label="Registered on" helpTip="The date on the broker's registration certificate. Trades before it are refused.">
            <DateInput value={v.date} onChange={set('date')} />
          </Field>
          <Field label="Kind">
            <Select value={v.kind} onChange={set('kind')} options={KINDS} placeholder="Choose one" />
          </Field>
          <Field label="Tax ID" optional>
            <TextInput value="ZZZCR1707T" disabled />
          </Field>
          <Field label="Notes" span="full">
            <Textarea value={v.notes} onChange={set('notes')} placeholder="Anything the operations team should know" />
          </Field>
        </FormGrid>
      </Demo>
      <Demo name="Checkbox and Switch" imports="Checkbox, Switch" compare note="Checkbox inside forms that are saved. Switch for a setting that applies at once." code={`<Checkbox checked={v.active} onChange={set('active')} label="Active" description="Shown in pickers" />\n<Switch checked={v.digest} onChange={set('digest')} label="Send a daily summary" />`}>
        <Row>
          <Checkbox checked={v.active} onChange={set('active')} label="Active" description="Shown in pickers" />
          <Checkbox checked={false} onChange={() => {}} label="Unchecked" />
          <Checkbox checked disabled label="Disabled" />
        </Row>
        <Row>
          <Switch checked={v.digest} onChange={set('digest')} label="Send a daily summary" description="By e-mail at 8:00" />
          <Switch checked={false} onChange={() => {}} label="Off" />
          <Switch checked disabled label="Disabled" />
        </Row>
      </Demo>
      <Demo name="SearchInput and SegmentedControl" imports="SearchInput, SegmentedControl" compare note="SearchInput: leading icon, clear button, Escape clears. SegmentedControl: two to five exclusive choices." code={`<SearchInput value={q} onChange={setQ} placeholder="Search brokers" aria-label="Search brokers" />\n<SegmentedControl aria-label="Range" value={range} onChange={setRange}\n  options={[{ value: '6', label: '6M' }, { value: '12', label: '1Y' }, { value: 'all', label: 'All' }]} />`}>
        <Row>
          <SearchInput value={v.q} onChange={set('q')} placeholder="Search brokers" aria-label="Search brokers" />
          <SearchInput value="" onChange={() => {}} placeholder="Search" aria-label="Search" shortcut="/" />
        </Row>
        <Row>
          <SegmentedControl aria-label="Range" value={v.range} onChange={set('range')} options={[{ value: '6', label: '6M' }, { value: '12', label: '1Y' }, { value: 'all', label: 'All' }]} />
          <SegmentedControl size="sm" aria-label="View" value={v.range} onChange={set('range')} options={[{ value: '6', label: 'Table' }, { value: '12', label: 'Chart' }]} />
        </Row>
      </Demo>
      <Demo name="RefPicker" imports="RefPicker" note="Search-as-you-type picker for a row of another resource. The list is a popover; the typed letters are highlighted. See web/README.md for the props." code={`<Field label="Broker"><RefPicker resource="brokers" value={brokerId} onChange={(id) => setBrokerId(id)} /></Field>`}>
        <div className="sg-narrow">
          <Field label="Broker" help="Type a few letters, for example “ke”.">
            <RefPicker resource="brokers" value={v.broker} onChange={set('broker')} />
          </Field>
        </div>
      </Demo>
      <Demo
        name="FormSection and FormActions"
        imports="FormSection, FormActions"
        note="A form page is a stack of FormSection cards, then FormActions. On a page the action bar sticks to the bottom; here it is shown in the flow."
        code={`<form onSubmit={submit}>\n  <FormSection title="Identity" description="How this broker appears in pickers.">\n    <Field label="Code" required>…</Field>\n    <Field label="Name" required>…</Field>\n  </FormSection>\n  <FormSection title="Terms" columns={3}>…</FormSection>\n  <FormActions>\n    <LinkButton to="/r/brokers" variant="ghost">Cancel</LinkButton>\n    <Button type="submit" variant="primary">Save broker</Button>\n  </FormActions>\n</form>`}
        wide
      >
        <FormSection title="Identity" description="How this broker appears in pickers and on contract notes.">
          <Field label="Code" required>
            <TextInput value={v.code} onChange={set('code')} />
          </Field>
          <Field label="Name" required>
            <TextInput value={v.name} onChange={set('name')} />
          </Field>
        </FormSection>
        <FormSection tone="danger" title="Delete this broker" description="Removes it for everyone. This cannot be undone." actions={<Button variant="danger">Delete broker</Button>} />
        <FormActions sticky={false} start="Unsaved changes">
          <Button variant="ghost">Cancel</Button>
          <Button variant="primary">Save broker</Button>
        </FormActions>
      </Demo>
    </>
  );
}

const HOLDINGS = [
  { id: 1, code: 'MERIDIAN', name: 'Meridian Bank Ltd', asset: 'Equity', value: '58438394.90', gain: '11560916.95', weight: '3.56', status: 'active' },
  { id: 2, code: 'VINDHYA', name: 'Vindhya Power Grid Ltd', asset: 'Equity', value: '62259219.00', gain: '6469213.89', weight: '3.75', status: 'active' },
  { id: 3, code: 'TRIKUTA', name: 'Trikuta Heavy Electricals Ltd', asset: 'Equity', value: '56145095.79', gain: '-928302.08', weight: '3.38', status: 'pending' },
  { id: 4, code: 'MERD810', name: 'Meridian Bank 8.10% Tier II Bond', asset: 'Fixed income', value: '10194700.00', gain: '194700.00', weight: '0.61', status: 'active' },
  { id: 5, code: 'FDNILG760', name: 'Nilgiri Coastal Bank Fixed Deposit 7.60%', asset: 'Fixed income', value: '5000000.00', gain: '0', weight: '0.30', status: 'closed' },
];
const HOLDING_COLUMNS = [
  { key: 'code', label: 'Code', mono: true, width: 120, sortable: true },
  { key: 'name', label: 'Security', sortable: true },
  { key: 'value', label: 'Market value', format: 'money', sortable: true },
  { key: 'weight', label: 'Weight', format: 'pct' },
  { key: 'gain', label: 'Unrealized gain', format: 'money', signed: true },
  { key: 'status', label: 'Status', format: 'status' },
];

function Tables() {
  const [sort, setSort] = useState({ key: 'value', dir: 'desc' });
  const [selected, setSelected] = useState([2]);
  const [page, setPage] = useState(1);
  const sorted = [...HOLDINGS].sort((a, b) => {
    const x = sort.key === 'value' ? Number(a.value) - Number(b.value) : String(a[sort.key]).localeCompare(String(b[sort.key]));
    return sort.dir === 'asc' ? x : -x;
  });
  return (
    <>
      <Demo
        name="DataTable"
        imports="DataTable, Pagination"
        note="The framed table: sticky header, hover rows, sort icons, selection with a bulk bar, row actions on hover, totals, and the pagination footer inside the frame."
        code={`<DataTable\n  columns={[\n    { key: 'code', label: 'Code', mono: true, sortable: true },\n    { key: 'name', label: 'Security', sortable: true },\n    { key: 'value', label: 'Market value', format: 'money' },\n    { key: 'gain', label: 'Unrealized gain', format: 'money', signed: true },\n    { key: 'status', label: 'Status', format: 'status' },\n  ]}\n  rows={rows} loading={isFetching} error={error} onRetry={refetch}\n  sort={sort} onSort={(key, dir) => setSort({ key, dir })}\n  selectable selected={selected} onSelectedChange={setSelected}\n  bulkActions={<Button size="sm">Export selected</Button>}\n  rowActions={(row) => <IconButton icon={Pencil} label="Edit" size="sm" />}\n  totals={{ name: 'Total', value: total }}\n  footer={<Pagination page={page} pageSize={50} total={312} onPageChange={setPage} />}\n/>`}
        wide
        plain
      >
        <DataTable
          caption="Sample holdings"
          columns={HOLDING_COLUMNS}
          rows={sorted}
          maxHeight="none"
          sort={sort}
          onSort={(key, dir) => setSort({ key, dir })}
          onRowClick={() => {}}
          selectable
          selected={selected}
          onSelectedChange={setSelected}
          bulkActions={
            <Button size="sm" icon={Download}>
              Export selected
            </Button>
          }
          rowActions={() => (
            <>
              <IconButton icon={Pencil} label="Edit" size="sm" tooltip={false} />
              <IconButton icon={MoreHorizontal} label="More" size="sm" tooltip={false} />
            </>
          )}
          totals={{ name: 'Total', value: '192037409.69', gain: '17296528.76' }}
          footer={<Pagination page={page} pageSize={50} total={312} onPageChange={setPage} onPageSizeChange={() => {}} />}
        />
      </Demo>
      <Demo name="Groups and compact density" imports="DataTable" compare plain note="`groupBy` adds heading rows. `density=&quot;compact&quot;` (30px rows) is for tables inside cards and side panels; `frame={false}` drops the border there." code={`<DataTable density="compact" groupBy="asset" columns={columns} rows={rows} />\n<Card title="Top holdings" flush><DataTable frame={false} density="compact" … /></Card>`} wide>
        <DataTable columns={HOLDING_COLUMNS.slice(0, 5)} rows={HOLDINGS} groupBy="asset" density="compact" maxHeight="none" />
      </Demo>
      <Demo name="Loading, empty and error" imports="DataTable, SkeletonTable" plain note="Loading shows skeleton rows the shape of the table. Empty says what to do next. Errors offer a retry." code={`<DataTable columns={columns} rows={[]} loading />\n<DataTable columns={columns} rows={[]} empty={{ icon: Landmark, title: 'No holdings on this date', description: 'Pick a later as-of date.', action: <Button>…</Button> }} />\n<DataTable columns={columns} rows={[]} error={query.error} onRetry={query.refetch} />`} wide>
        <div className="sg-three">
          <DataTable columns={HOLDING_COLUMNS.slice(0, 3)} rows={[]} loading skeletonRows={4} maxHeight="none" />
          <DataTable columns={HOLDING_COLUMNS.slice(0, 3)} rows={[]} maxHeight="none" empty={{ icon: Landmark, title: 'No holdings on this date', description: 'Pick a later as-of date in the bar at the top.', action: <Button size="sm">Change date</Button> }} />
          <DataTable columns={HOLDING_COLUMNS.slice(0, 3)} rows={[]} maxHeight="none" error="The valuation service did not answer." onRetry={() => {}} />
        </div>
      </Demo>
    </>
  );
}

function Structure() {
  const [tab, setTab] = useState('holdings');
  const [status, setStatus] = useState('approved');
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [step, setStep] = useState('map');
  return (
    <>
      <Demo name="PageHeader" imports="PageHeader, StatusBadge" plain note="Title 20/600, one-line description, status beside the title, actions at the right with the primary last. It also sets the tab title and the last breadcrumb." code={`<PageHeader title="Sharma Family Trust" description="Discretionary PMS, opened 12 Apr 2024"\n  status={<StatusBadge status="active" />}\n  actions={<><Button icon={Download}>Statement</Button><Button variant="primary" icon={Plus}>New transaction</Button></>} />`} wide>
        <div className="sg-pagehead">
          <div className="wc-pagehead__row">
            <div className="wc-pagehead__main">
              <div className="wc-pagehead__titleline">
                <h1>Sharma Family Trust</h1>
                <StatusBadge status="active" />
              </div>
              <p className="wc-pagehead__desc">Discretionary PMS, opened 12 Apr 2024</p>
            </div>
            <div className="wc-pagehead__actions">
              <Button icon={Download}>Statement</Button>
              <Button variant="primary" icon={Plus}>
                New transaction
              </Button>
            </div>
          </div>
        </div>
      </Demo>
      <Demo name="MetricCard and MetricRow" imports="MetricRow, MetricCard, Delta" compare plain note="Rows of three to five at the top of dashboards and detail pages. `delta` shows as a coloured chip with an arrow; `tone` colours a value that is a state (open breaks), `signValue` one that is a gain or a loss. Stat and StatRow are the old names and still work." code={`<MetricRow>\n  <MetricCard label="Net value" icon={Wallet} value={formatMoney(v, { currency: 'INR', decimals: 0 })} delta="+1.45%" hint="since 31 Oct 2026" />\n  <MetricCard label="Unrealized gain" value="+22,29,53,774" signValue={gain} delta={<Delta value="16.66" />} hint="on cost" />\n  <MetricCard label="Open breaks" value="6" tone="negative" delta="-2" deltaTone="positive" hint="since yesterday" />\n  <MetricCard label="Cash" value="…" loading />\n</MetricRow>`} wide>
        <MetricRow>
          <MetricCard label="Net value" icon={Wallet} value="₹1,66,19,35,738" delta="+1.45%" hint="since 31 Oct 2026" />
          <MetricCard label="Unrealized gain" value="+22,29,53,774" signValue="1" delta={<Delta value="16.66" />} hint="on cost" />
          <MetricCard label="Open breaks" value="6" tone="negative" delta="-2" deltaTone="positive" hint="since yesterday" />
          <MetricCard label="Cash" loading />
        </MetricRow>
      </Demo>
      <Demo name="FilterBar and FilterChip" imports="FilterBar, FilterChip, SearchInput" compare plain note="Search first, then chips, then right-aligned view options and export. A chip shows its value once set, with a clear ×." code={`<FilterBar aria-label="Filters" onClear={status ? () => setStatus('') : undefined} actions={<Button icon={Download}>Export</Button>}>\n  <SearchInput value={q} onChange={setQ} placeholder="Search distributors" aria-label="Search distributors" />\n  <FilterChip label="Approval" value={status} onChange={setStatus} options={approvalOptions} />\n  <FilterChip label="Kind" value={kind} onChange={setKind} options={kinds} />\n</FilterBar>`} wide>
        <FilterBar aria-label="Sample filters" onClear={status || kind ? () => { setStatus(''); setKind(''); } : undefined} actions={<Button icon={Download}>Export</Button>}>
          <SearchInput value={q} onChange={setQ} placeholder="Search distributors" aria-label="Search distributors" />
          <FilterChip label="Approval" value={status} onChange={setStatus} options={[{ value: 'pending', label: 'Pending' }, { value: 'approved', label: 'Approved' }, { value: 'rejected', label: 'Rejected' }]} />
          <FilterChip label="Kind" value={kind} onChange={setKind} options={KINDS} />
        </FilterBar>
      </Demo>
      <Demo name="Tabs" imports="Tabs" compare plain note="Underline tabs. Counts are small neutral badges. Left and Right arrows move." code={`<Tabs value={tab} onChange={setTab} tabs={[{ id: 'holdings', label: 'Holdings' }, { id: 'txns', label: 'Transactions', count: 128 }, { id: 'docs', label: 'Documents', count: 3 }]} />`}>
        <Tabs value={tab} onChange={setTab} tabs={[{ id: 'holdings', label: 'Holdings' }, { id: 'txns', label: 'Transactions', count: 128 }, { id: 'fees', label: 'Fees' }, { id: 'docs', label: 'Documents', count: 3 }]} />
      </Demo>
      <Demo name="Card and Section" imports="Card, CardHeader, CardBody, CardFooter, Section" compare plain note="Cards show structure: surface, hairline border, 8px radius, no shadow. `flush` runs a table or list edge to edge. Section is a titled block without a box." code={`<Card title="Bank details" description="Used for redemptions" actions={<Button size="sm">Edit</Button>}>…</Card>\n<Card title="Top holdings" flush footer="Showing 5 of 62"><DataTable frame={false} density="compact" … /></Card>\n<Section title="Joint holders" actions={<Button size="sm" icon={Plus}>Add holder</Button>}>…</Section>`} wide>
        <div className="sg-two">
          <Card title="Bank details" description="Used for redemptions and payouts" actions={<Button size="sm">Edit</Button>}>
            <KeyValue columns={2} items={[{ label: 'Bank', value: 'Meridian Bank Ltd' }, { label: 'Account number', value: '0000 1234 5678', mono: true }, { label: 'IFSC', value: 'MERD0000123', mono: true }, { label: 'Verified', value: formatDate('2026-04-12') }]} />
          </Card>
          <Card>
            <CardHeader title="Composed card" description="Header, body and footer placed by hand" divided />
            <CardBody>
              <SkeletonText lines={3} />
            </CardBody>
            <CardFooter>
              <span>Updated 2 minutes ago</span>
              <Button size="sm" variant="ghost">
                View all
              </Button>
            </CardFooter>
          </Card>
        </div>
        <Section title="Joint holders" description="A titled block without a box." actions={<Button size="sm" icon={Plus}>Add holder</Button>}>
          <DataTable columns={[{ key: 'name', label: 'Name' }, { key: 'tax', label: 'Tax ID', mono: true }]} rows={[{ id: 1, name: 'Asha Menon', tax: 'ZZZPM1234A' }, { id: 2, name: 'Harish Menon', tax: 'ZZZPM5678B' }]} maxHeight="none" />
        </Section>
      </Demo>
      <Demo name="KeyValue" imports="KeyValue" compare plain note="Label above value in a grid; `layout=&quot;rows&quot;` for narrow side panels; `card` wraps it." code={`<KeyValue columns={3} items={[{ label: 'Account code', value: 'NF0014', mono: true }, { label: 'Opened', value: formatDate(a.opened_on) }]} />\n<KeyValue layout="rows" items={…} />`}>
        <KeyValue columns={3} items={[{ label: 'Account code', value: 'NF0014', mono: true }, { label: 'Strategy', value: 'Balanced growth' }, { label: 'Opened', value: formatDate('2024-04-12') }, { label: 'Relationship manager', value: 'Lakshmi Bose' }, { label: 'Custodian', value: 'Coral Reef Custody' }, { label: 'Closed', value: null }]} />
      </Demo>
      <Demo name="Stepper" imports="Stepper" compare plain note="For wizards and step flows. Completed steps get a tick and, with onStepClick, can be revisited." code={`<Stepper current={step} onStepClick={setStep} steps={[\n  { id: 'upload', label: 'Upload file' },\n  { id: 'map', label: 'Map columns', description: '12 of 14 matched' },\n  { id: 'review', label: 'Review' },\n  { id: 'post', label: 'Post' },\n]} />`} wide>
        <Stepper current={step} onStepClick={setStep} steps={[{ id: 'upload', label: 'Upload file' }, { id: 'map', label: 'Map columns', description: '12 of 14 matched' }, { id: 'review', label: 'Review' }, { id: 'post', label: 'Post' }]} />
        <Row>
          <Button size="sm" onClick={() => setStep('review')}>
            Go to review
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setStep('map')}>
            Reset
          </Button>
        </Row>
      </Demo>
    </>
  );
}

function Overlays() {
  const toast = useToast();
  const [dialog, setDialog] = useState(null);
  return (
    <>
      <Demo name="Dialog" imports="Dialog, ConfirmDialog" note="Centred, 12px radius, dimmed backdrop. Sizes sm 400, md 480, lg 640, xl 880. Escape and a click outside close it; focus starts in the body and returns to the opener." code={`<Dialog open={open} onClose={close} title="Post accruals" description="Interest and fees up to the posting date." size="md"\n  footer={<><Button variant="ghost" onClick={close}>Cancel</Button><Button variant="primary" onClick={post}>Post accruals</Button></>}>\n  <Field label="Posting date"><DateInput value={date} onChange={setDate} /></Field>\n</Dialog>\n\n<ConfirmDialog open={asking} title="Reverse this transaction?" destructive\n  message="A linked reversing entry is posted. The original stays in the ledger."\n  confirmLabel="Reverse transaction" cancelLabel="Keep transaction" onConfirm={reverse} onCancel={close} />`}>
        <Row>
          <Button onClick={() => setDialog('md')}>Open dialog</Button>
          <Button onClick={() => setDialog('lg')}>Open large dialog</Button>
          <Button variant="danger" onClick={() => setDialog('confirm')}>
            Open destructive confirm
          </Button>
        </Row>
        <Dialog
          open={dialog === 'md' || dialog === 'lg'}
          onClose={() => setDialog(null)}
          size={dialog === 'lg' ? 'lg' : 'md'}
          title="Post accruals"
          description="Interest and fees up to the posting date."
          footer={
            <>
              <Button variant="ghost" onClick={() => setDialog(null)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={() => setDialog(null)}>
                Post accruals
              </Button>
            </>
          }
        >
          <FormGrid columns={dialog === 'lg' ? 2 : 1}>
            <Field label="Posting date" required>
              <DateInput value="2026-11-30" onChange={() => {}} />
            </Field>
            <Field label="Accounts" help="Leave on all to post for the whole coverage.">
              <Select value="all" onChange={() => {}} options={[{ value: 'all', label: 'All accounts in coverage' }, { value: 'one', label: 'One account' }]} />
            </Field>
          </FormGrid>
        </Dialog>
        <ConfirmDialog
          open={dialog === 'confirm'}
          title="Reverse this transaction?"
          message="A linked reversing entry is posted. The original stays in the ledger and both are marked reversed."
          confirmLabel="Reverse transaction"
          cancelLabel="Keep transaction"
          destructive
          onConfirm={() => setDialog(null)}
          onCancel={() => setDialog(null)}
        />
      </Demo>
      <Demo name="Popover" imports="Popover" note="A small anchored panel for a few controls. Closes on Escape or a click outside." code={`<Popover trigger={<Button>Columns</Button>} label="Choose columns" width={240}>\n  {({ close }) => (<>…<Button size="sm" onClick={close}>Done</Button></>)}\n</Popover>`}>
        <Row>
          <Popover trigger={<Button>Columns</Button>} label="Choose columns" width={240}>
            {({ close }) => (
              <div className="stack">
                <p className="wc-popover__title">Show columns</p>
                <Checkbox checked onChange={() => {}} label="Market value" />
                <Checkbox checked onChange={() => {}} label="Weight" />
                <Checkbox checked={false} onChange={() => {}} label="Average cost" />
                <Button size="sm" onClick={close}>
                  Done
                </Button>
              </div>
            )}
          </Popover>
        </Row>
      </Demo>
      <Demo name="Toast" imports="useToast" note="Bottom right, inverted surface, an icon by kind. Success and info leave after 5 seconds; errors stay until dismissed. The toast repeats the verb of the button." code={`const toast = useToast();\ntoast.success('Broker saved');\ntoast.error('Could not save the broker. Check the highlighted fields.');\ntoast.info('Report queued', { description: 'It will appear under Generated reports.' });\ntoast.success('Transaction reversed', { action: { label: 'Undo', onClick: undo } });`}>
        <Row>
          <Button onClick={() => toast.success('Broker saved')}>Success</Button>
          <Button onClick={() => toast.error('Could not save the broker. Check the highlighted fields.')}>Error</Button>
          <Button onClick={() => toast.info('Report queued', { description: 'It will appear under Generated reports.' })}>Info with description</Button>
          <Button onClick={() => toast.success('Transaction reversed', { action: { label: 'Undo', onClick: () => {} } })}>With action</Button>
        </Row>
      </Demo>
    </>
  );
}

function Feedback() {
  const [banner, setBanner] = useState(true);
  return (
    <>
      <Demo name="StatusBadge" imports="StatusBadge" compare note="A pill with a dot. The status picks the tone: do not pass `tone` for statuses in the mapping." code={`<StatusBadge status={row.approval_status} />\n<StatusBadge status="queued" label="Queued for tonight" />`} wide>
        <Row label="Positive">
          {['active', 'approved', 'posted', 'done', 'published', 'settled'].map((s) => (
            <StatusBadge key={s} status={s} />
          ))}
        </Row>
        <Row label="Warning">
          {['pending', 'draft', 'awaiting_approval', 'part_filled', 'submitted'].map((s) => (
            <StatusBadge key={s} status={s} />
          ))}
        </Row>
        <Row label="Negative">
          {['rejected', 'failed', 'error', 'overdue', 'unmatched'].map((s) => (
            <StatusBadge key={s} status={s} />
          ))}
        </Row>
        <Row label="Neutral">
          {['closed', 'cancelled', 'reversed', 'superseded', 'skipped'].map((s) => (
            <StatusBadge key={s} status={s} />
          ))}
        </Row>
        <Row label="Info">
          {['running', 'sent', 'verified', 'queued'].map((s) => (
            <StatusBadge key={s} status={s} />
          ))}
        </Row>
      </Demo>
      <Demo name="Badge" imports="Badge" compare note="The generic pill: a tone, optionally a dot or an icon. For labels that are not a record's status." code={`<Badge tone="info">Beta</Badge>  <Badge tone="positive" dot>Live</Badge>  <Badge icon={Lock}>Read only</Badge>  <Badge tone="accent" variant="outline">Model</Badge>`}>
        <Row>
          <Badge>Neutral</Badge>
          <Badge tone="positive" dot>
            Live
          </Badge>
          <Badge tone="warning">3 due</Badge>
          <Badge tone="negative">Blocked</Badge>
          <Badge tone="info">Beta</Badge>
          <Badge tone="accent">New</Badge>
          <Badge icon={Lock}>Read only</Badge>
          <Badge tone="accent" variant="outline">
            Model
          </Badge>
        </Row>
      </Demo>
      <Demo name="Banner" imports="Banner" compare plain note="An inline message strip at the top of a page, card or dialog. Errors are announced." code={`<Banner tone="warning" title="Waiting for your decision" actions={<><Button size="sm">Reject</Button><Button size="sm" variant="primary">Approve</Button></>}>\n  This distributor is not used in processing until it is approved.\n</Banner>\n<Banner tone="error" title="The broker was not saved.">Fix the 2 fields marked below and save again.</Banner>`} wide>
        <div className="stack">
          <Banner tone="info">Prices for 30 Nov 2026 were loaded at 18:42. Valuations on this page use them.</Banner>
          <Banner
            tone="warning"
            title="Waiting for your decision"
            actions={
              <>
                <Button size="sm">Reject</Button>
                <Button size="sm" variant="primary">
                  Approve
                </Button>
              </>
            }
          >
            This distributor is not used in processing until it is approved.
          </Banner>
          <Banner tone="error" title="The broker was not saved." role="note">
            Fix the 2 fields marked below and save again.
          </Banner>
          {banner ? (
            <Banner tone="success" onDismiss={() => setBanner(false)}>
              Daily processing finished for 30 Nov 2026.
            </Banner>
          ) : null}
          <Banner tone="neutral">Your role can view brokers but not change them.</Banner>
        </div>
      </Demo>
      <Demo name="EmptyState and ErrorState" imports="EmptyState, ErrorState" compare plain note="Empty: a muted icon, a title, one sentence, one action. Error: what happened and the way out." code={`<EmptyState icon={FileSpreadsheet} title="No import batches yet" description="Upload a custodian or bank file to start."\n  action={<Button variant="primary" icon={Upload}>Import data</Button>} />\n<ErrorState error={query.error} onRetry={query.refetch} />`} wide>
        <div className="sg-two">
          <EmptyState icon={FileSpreadsheet} title="No import batches yet" description="Upload a custodian or bank file to start." action={<Button variant="primary" icon={Upload}>Import data</Button>} />
          <ErrorState error="Could not reach the server. Check your connection and try again." onRetry={() => {}} />
        </div>
      </Demo>
      <Demo name="NoAccess and a button the user may not use" imports="NoAccess, Button" compare plain note="The answer to a 403: a lock, one title, the reason. Not an error, so no red and no retry; ErrorState draws it by itself when the error is a 403. An action the user may not take stays in place, inert and focusable, and says why in a tooltip (`disabledReason`; the reason comes from `usePermission` in lib/permissions.js)." code={`<NoAccess reason="Only compliance and administrators can open this page." />\n<Button icon={Play} disabledReason={permission.reason}>Run day</Button>`} wide>
        <div className="sg-two">
          <NoAccess reason="Only compliance and administrators can open this page." />
          <Row>
            <Button icon={RefreshCw} disabledReason="Only operations and administrators can do this.">Check alerts now</Button>
            <Button variant="primary" disabledReason="This covers every client, and your access is limited to some of them.">Run day</Button>
          </Row>
        </div>
      </Demo>
      <Demo name="Skeleton and Spinner" imports="Skeleton, SkeletonText, SkeletonTable, Spinner" compare plain note="Skeletons take the shape of what is loading. Use the Spinner only for short waits with nothing to draw (a button, a search)." code={`<Skeleton width={160} height={24} />  <SkeletonText lines={3} />  <SkeletonTable rows={4} columns={4} />\n<Spinner label="Checking your session" />`} wide>
        <div className="sg-two">
          <div className="stack">
            <Row>
              <Skeleton circle width={28} />
              <Skeleton width={160} height={20} />
            </Row>
            <SkeletonText lines={3} />
            <Row>
              <Spinner label="Checking your session" />
              <Spinner size="sm" label="Searching" />
            </Row>
          </div>
          <SkeletonTable rows={4} columns={4} />
        </div>
      </Demo>
      <Demo name="Avatar" imports="Avatar" compare note="Initials on a tinted tile. The colour comes from the name, so it is stable. `square` for firms and accounts." code={`<Avatar name="Asha Menon" />  <Avatar name="Northfield Capital Advisors" square size={32} />`}>
        <Row>
          {['Asha Menon', 'Harish Sharma', 'Lakshmi Bose', 'Karthik Shetty', 'Demo Administrator', 'Ajay Joshi', 'Priya Nair'].map((n) => (
            <Avatar key={n} name={n} size={28} title={n} />
          ))}
          <Avatar name="Northfield" square size={32} />
          <Avatar name="Kestrel Securities" square size={24} />
        </Row>
      </Demo>
      <Demo name="ProgressBar and StackedBar" imports="ProgressBar, StackedBar" compare plain note="StackedBar is for allocations and breakdowns; `legend` adds the key underneath." code={`<ProgressBar value={7} max={12} label="Steps complete" showValue />\n<StackedBar label="Allocation" legend segments={[{ key: 'EQ', label: 'Equity', value: '86.5' }, { key: 'FI', label: 'Fixed income', value: '5.87' }, …]} />`} wide>
        <div className="sg-two">
          <div className="stack">
            <ProgressBar value={7} max={12} label="Steps complete" showValue />
            <ProgressBar value={92} label="Budget used" showValue tone="warning" />
            <ProgressBar value={3} max={5} tone="positive" size="sm" />
          </div>
          <StackedBar label="Allocation" legend height={10} segments={[{ key: 'EQ', label: 'Equity', value: '62.5' }, { key: 'FI', label: 'Fixed income', value: '21.4' }, { key: 'HY', label: 'Hybrid', value: '6.1' }, { key: 'CM', label: 'Commodities', value: '4.2' }, { key: 'CASH', label: 'Cash', value: '5.8' }]} />
        </div>
      </Demo>
    </>
  );
}

function Numbers() {
  return (
    <>
      <Demo name="Money and Num" imports="Money, Num" compare note="Indian digit grouping, two decimals, tabular numerals, right-aligned in tables. `signed` colours gains and losses only; balances and quantities stay plain. The rupee sign is for headline figures." code={`<Money value={row.market_value} />\n<Money value={row.gain} signed showPlus />\n<Money value={row.gain} signed showPlus arrow />\n<Money value={total} currency="INR" />\n<Num value={row.quantity} />\n<Num value={row.return_pct} format="pct" signed showPlus />`}>
        <table className="sg-numbers">
          <tbody>
            <tr>
              <td>Balance</td>
              <td className="num">
                <Money value="1234567.5" />
              </td>
            </tr>
            <tr>
              <td>Headline</td>
              <td className="num">
                <Money value="1661935738.49" currency="INR" />
              </td>
            </tr>
            <tr>
              <td>Gain, signed</td>
              <td className="num">
                <Money value="222953773.88" signed showPlus />
              </td>
            </tr>
            <tr>
              <td>Loss, signed with arrow</td>
              <td className="num">
                <Money value="-928302.08" signed arrow />
              </td>
            </tr>
            <tr>
              <td>Quantity</td>
              <td className="num">
                <Num value="1500.2500" />
              </td>
            </tr>
            <tr>
              <td>Return</td>
              <td className="num">
                <Num value="16.66" format="pct" signed showPlus arrow />
              </td>
            </tr>
            <tr>
              <td>Nothing</td>
              <td className="num">
                <Money value={null} />
              </td>
            </tr>
          </tbody>
        </table>
      </Demo>
      <Demo name="Delta" imports="Delta" compare note="A small chip for a change: arrow and figure, coloured by sign. `invert` where down is good." code={`<Delta value="2.39" />  <Delta value="-0.84" />  <Delta value="48000" format="money" />  <Delta value="-2" format="qty" invert label="breaks" />  <Delta value="1.2" plain />`}>
        <Row>
          <Delta value="2.39" />
          <Delta value="-0.84" />
          <Delta value="0" />
          <Delta value="48000" format="money" />
          <Delta value="-2" format="qty" invert label="breaks" />
          <Delta value="1.2" plain label="vs benchmark" />
        </Row>
      </Demo>
    </>
  );
}

const SERIES = [
  ['2025-12-31', 88.2, 86.0, 3.2, -1.1],
  ['2026-01-31', 92.4, 89.1, 7.4, -0.3],
  ['2026-02-28', 97.9, 93.5, 6.9, 0],
  ['2026-03-31', 104.1, 97.2, 5.1, -0.2],
  ['2026-04-30', 111.6, 103.4, 7.2, 0],
  ['2026-05-31', 119.8, 108.9, 6.4, -0.6],
  ['2026-06-30', 116.3, 107.1, 4.9, -2.9],
  ['2026-07-31', 128.7, 115.6, 5.8, 0],
  ['2026-08-31', 140.2, 124.0, 7.6, -0.4],
  ['2026-09-30', 155.9, 133.8, 6.1, 0],
  ['2026-10-31', 163.8, 139.5, 4.4, -1.2],
  ['2026-11-30', 166.2, 141.9, 2.4, 0],
].map(([date, value, benchmark, inflow, outflow]) => ({ date, value: value * 1e7, benchmark: benchmark * 1e7, inflow: inflow * 1e7, outflow: outflow * 1e7 }));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const month = (d) => `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(2, 4)}`;

function Charts() {
  const t = chartTheme();
  return (
    <>
      <Demo
        name="ChartFrame, chartTheme and ChartTooltip"
        imports="ChartFrame, ChartTooltip, chartTheme, compactNumber"
        compare
        plain
        note="recharts, themed from the tokens. No chart border, horizontal grid lines only, 11px axis text, an 8% area fill, a small card as the tooltip. The benchmark is always the grey dashed line."
        code={`const t = chartTheme();\n<Card title="Value over time">\n  <ChartFrame height={220} label="Net value against benchmark, Dec 2025 to Nov 2026"\n    legend={[{ label: 'Portfolio', color: t.series(0) }, { label: 'Benchmark', color: t.neutral, dashed: true }]}>\n    <AreaChart data={data} margin={t.margin}>\n      <CartesianGrid {...t.grid} />\n      <XAxis dataKey="date" {...t.xAxis} tickFormatter={monthLabel} />\n      <YAxis {...t.yAxis} tickFormatter={compactNumber} />\n      <ChartTip {...t.tooltip} content={<ChartTooltip labelFormatter={formatDate} valueFormatter={(v) => formatMoney(v)} />} />\n      <Area dataKey="value" name="Portfolio" {...t.area(0)} />\n      <Line dataKey="benchmark" name="Benchmark" {...t.benchmark} />\n    </AreaChart>\n  </ChartFrame>\n</Card>`}
        wide
      >
        <Card title="Value over time" description="Net value against benchmark">
          <ChartFrame height={220} label="Net value against benchmark, Dec 2025 to Nov 2026" legend={[{ label: 'Portfolio', color: t.series(0) }, { label: 'Benchmark', color: t.neutral, dashed: true }]}>
            <AreaChart data={SERIES} margin={t.margin}>
              <CartesianGrid {...t.grid} />
              <XAxis dataKey="date" {...t.xAxis} tickFormatter={month} />
              <YAxis {...t.yAxis} tickFormatter={compactNumber} domain={['auto', 'auto']} />
              <ChartTip {...t.tooltip} content={<ChartTooltip labelFormatter={(d) => formatDate(d)} valueFormatter={(v) => formatMoney(v)} />} />
              <Area dataKey="value" name="Portfolio" {...t.area(0)} />
              <Line dataKey="benchmark" name="Benchmark" {...t.benchmark} />
            </AreaChart>
          </ChartFrame>
        </Card>
      </Demo>
      <Demo name="Bar chart" imports="ChartFrame, ChartTooltip, chartTheme" compare plain note="Use `t.barTooltip` for the band cursor and `t.bar(i)` (or a colour) for each series." code={`<BarChart data={data} stackOffset="sign" margin={t.margin}>\n  <CartesianGrid {...t.grid} />\n  <XAxis dataKey="date" {...t.xAxis} />\n  <YAxis {...t.yAxis} tickFormatter={compactNumber} />\n  <ChartTip {...t.barTooltip} />\n  <Bar dataKey="inflow" name="Capital in" stackId="flow" {...t.bar(1)} />\n  <Bar dataKey="outflow" name="Capital out" stackId="flow" {...t.bar(2)} />\n</BarChart>`} wide>
        <Card title="Capital flows by month">
          <ChartFrame height={180} label="Capital in and out by month" legend={[{ label: 'Capital in', color: t.series(1) }, { label: 'Capital out', color: t.series(2) }]}>
            <BarChart data={SERIES} stackOffset="sign" margin={t.margin} barCategoryGap="28%">
              <CartesianGrid {...t.grid} />
              <XAxis dataKey="date" {...t.xAxis} tickFormatter={month} />
              <YAxis {...t.yAxis} tickFormatter={compactNumber} />
              <ChartTip {...t.barTooltip} content={<ChartTooltip labelFormatter={month} valueFormatter={(v) => formatMoney(Math.abs(v))} />} />
              <Bar dataKey="inflow" name="Capital in" stackId="flow" {...t.bar(1)} />
              <Bar dataKey="outflow" name="Capital out" stackId="flow" {...t.bar(2)} />
            </BarChart>
          </ChartFrame>
        </Card>
      </Demo>
      <Demo name="Chart states" imports="ChartFrame" plain note="ChartFrame draws the skeleton and the empty line itself." code={`<ChartFrame height={160} loading={query.isPending} empty={!rows.length && 'No values on these dates.'}>…</ChartFrame>`} wide>
        <div className="sg-two">
          <Card title="Loading">
            <ChartFrame height={140} loading>
              <AreaChart data={[]} />
            </ChartFrame>
          </Card>
          <Card title="Empty">
            <ChartFrame height={140} empty="The chart appears once daily values have been built for two month ends.">
              <AreaChart data={[]} />
            </ChartFrame>
          </Card>
        </div>
      </Demo>
    </>
  );
}

const SECTIONS = [
  { id: 'foundations', label: 'Foundations', render: Foundations },
  { id: 'actions', label: 'Actions', render: Actions },
  { id: 'forms', label: 'Forms', render: Forms },
  { id: 'tables', label: 'Tables', render: Tables },
  { id: 'structure', label: 'Page structure', render: Structure },
  { id: 'overlays', label: 'Dialogs and overlays', render: Overlays },
  { id: 'feedback', label: 'Status and feedback', render: Feedback },
  { id: 'numbers', label: 'Numbers', render: Numbers },
  { id: 'charts', label: 'Charts', render: Charts },
  { id: 'patterns', label: 'Patterns', render: () => <Patterns Demo={Demo} Row={Row} /> },
];

/** The living style guide, at /styleguide. Linked from the user menu for administrators. */
export function StyleGuide() {
  const { theme, setTheme } = useTheme();
  const [section, setSection] = useState(() => {
    const hash = typeof window !== 'undefined' ? window.location.hash.slice(1) : '';
    return SECTIONS.some((s) => s.id === hash) ? hash : 'foundations';
  });
  useEffect(() => {
    const onHash = () => {
      const hash = window.location.hash.slice(1);
      if (SECTIONS.some((s) => s.id === hash)) setSection(hash);
    };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const pick = (id) => {
    setSection(id);
    if (typeof window !== 'undefined' && window.history) window.history.replaceState(null, '', `#${id}`);
  };
  const Current = SECTIONS.find((s) => s.id === section).render;
  return (
    <div className="sg">
      <PageHeader
        title="Style guide"
        description="Every component of the design system, in its states. Demos marked Light and Dark show both themes side by side; the rest follow the theme you choose here."
        actions={
<SegmentedControl aria-label="Theme" value={theme} onChange={setTheme} options={[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]} />
        }
      >
        <Tabs label="Sections" value={section} onChange={pick} tabs={SECTIONS.map(({ id, label }) => ({ id, label }))} />
      </PageHeader>
      <div className="sg-grid">
        <Current />
      </div>
    </div>
  );
}
