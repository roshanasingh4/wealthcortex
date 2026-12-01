import { useState } from 'react';
import { Building2, Check, FolderInput, Landmark, MoreHorizontal, Pencil, Plus, Send, Trash2, Wallet } from 'lucide-react';
import {
  Accordion,
  Badge,
  Banner,
  BannerStack,
  BulkBar,
  Button,
  Card,
  CellInput,
  CellSelect,
  Collapsible,
  CopyButton,
  DataTable,
  DateInput,
  DateRangeField,
  DescriptionList,
  Dialog,
  DropdownMenu,
  DropZone,
  Field,
  FilterBar,
  FilterChip,
  FormRow,
  IconButton,
  MenuItem,
  MenuSeparator,
  MetricCard,
  MetricRow,
  NumberInput,
  PageHeader,
  ProgressBar,
  RefPicker,
  RelativeTime,
  RowCard,
  SplitPane,
  StatusBadge,
  Submenu,
  Tabs,
  TextInput,
  Timeline,
  useToast,
} from '../ui';
import { ErrorBoundary } from './ErrorBoundary.jsx';

// The "Patterns" section of the style guide: the building blocks added for composing
// module screens, and the newer options of the older components. All data is invented.

const HOURS = 3600 * 1000;
const ago = (hours) => new Date(Date.now() - hours * HOURS).toISOString();

const ORDERS = [
  { id: 1, code: 'ORD-1042', security: 'Northfield Infrastructure Opportunities Fund, Series II (Direct, Growth)', side: 'Buy', quantity: '1200', amount: '1840500.00', status: 'part_filled', note: 'Filled 800 of 1,200 at an average of 1,533.75. The rest carries to tomorrow.' },
  { id: 2, code: 'ORD-1043', security: 'Meridian Bank Ltd', side: 'Sell', quantity: '350', amount: '512750.00', status: 'filled', note: 'Filled in one lot at 1,465.00.' },
  { id: 3, code: 'ORD-1044', security: 'Harbour Ports Ltd', side: 'Buy', quantity: '90', amount: '98010.00', status: 'rejected', note: 'Rejected by the broker: the price limit was outside the day band.' },
];

const MANY_TABS = ['Overview', 'Holdings', 'Transactions', 'Performance', 'Cash', 'Fees', 'Commitments', 'Documents', 'Joint holders', 'Bank accounts', 'Mandates', 'Notes', 'Audit trail'].map((label, index) => ({ id: label.toLowerCase().replace(/\s+/g, '-'), label, count: index % 4 === 1 ? index * 7 : undefined }));

function ToastInDialog() {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [broker, setBroker] = useState(null);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open a dialog</Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Layers"
        description="A toast raised while a dialog is open sits above it and can be dismissed. A picker's list is not clipped by the scrolling body."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Close
            </Button>
            <Button variant="primary" onClick={() => toast.success('Saved from inside a dialog', { action: { label: 'Undo', onClick: () => toast.info('Undone') } })}>
              Show a toast
            </Button>
          </>
        }
      >
        <div style={{ maxHeight: 132, overflowY: 'auto', display: 'grid', gap: 16, paddingRight: 4 }}>
          <Field label="Note">
            <TextInput value="" onChange={() => {}} placeholder="Scroll down to the picker" />
          </Field>
          <Field label="Broker" help="Open the list: it extends past the edge of this scrolling box.">
            <RefPicker resource="brokers" value={broker ? broker.id : null} label={broker ? broker.label : undefined} onChange={(id, option) => setBroker(option)} />
          </Field>
          <Field label="Reference">
            <TextInput value="" onChange={() => {}} />
          </Field>
        </div>
      </Dialog>
    </>
  );
}

function Faulty({ broken }) {
  if (broken) throw new Error('Cannot read properties of undefined (reading "rows")');
  return <p className="muted">This page is fine. Break it to see what a user would see.</p>;
}

function FaultDemo() {
  const [broken, setBroken] = useState(false);
  const [round, setRound] = useState(0);
  return (
    <>
      <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
        <Button size="sm" variant="danger" onClick={() => setBroken(true)} disabled={broken}>
          Break this page
        </Button>
        <Button
          size="sm"
          onClick={() => {
            setBroken(false);
            setRound((n) => n + 1);
          }}
        >
          Mend it
        </Button>
      </div>
      <ErrorBoundary inline resetKey={round}>
        <Faulty broken={broken} />
      </ErrorBoundary>
    </>
  );
}

function TablesDemo() {
  const [selected, setSelected] = useState([]);
  return (
    <DataTable
      caption="Orders"
      maxHeight="none"
      columns={[
        { key: 'code', label: 'Order', mono: true, width: 110, pin: 'left' },
        { key: 'security', label: 'Security', truncate: 260 },
        { key: 'side', label: 'Side', hideBelow: 900 },
        { key: 'quantity', label: 'Quantity', format: 'qty', hideBelow: 640 },
        { key: 'amount', label: 'Amount', format: 'money' },
        { key: 'status', label: 'Status', format: 'status' },
      ]}
      rows={ORDERS}
      selectable
      selected={selected}
      onSelectedChange={setSelected}
      bulkActions={<Button size="sm">Release</Button>}
      rowClassName={(row) => (row.status === 'rejected' ? 'muted' : undefined)}
      renderExpanded={(row) => <p className="muted">{row.note}</p>}
      actionsAlwaysVisible
      rowActions={(row) => (
        <DropdownMenu align="end" label={`Actions for ${row.code}`} trigger={<IconButton icon={MoreHorizontal} label={`Actions for ${row.code}`} size="sm" tooltip={false} />}>
          <MenuItem icon={Pencil}>Amend</MenuItem>
          <Submenu icon={FolderInput} label="Send to">
            <MenuItem>Northfield Broking</MenuItem>
            <MenuItem>Harbour Securities</MenuItem>
            <MenuItem>Meridian Capital Markets</MenuItem>
          </Submenu>
          <MenuSeparator />
          <MenuItem icon={Trash2} danger>
            Cancel order
          </MenuItem>
        </DropdownMenu>
      )}
      mobileCard={(row, { cell }) => <RowCard title={row.security} subtitle={<span className="mono">{row.code}</span>} status={cell('status')} fields={[{ label: 'Side', value: row.side }, { label: 'Amount', value: cell('amount') }]} />}
    />
  );
}

function GridDemo() {
  const [rows, setRows] = useState([
    { id: 1, type: 'buy', security: 'Meridian Bank Ltd', quantity: '120', price: '1465.00' },
    { id: 2, type: 'sell', security: 'Harbour Ports Ltd', quantity: '', price: '1089.00' },
    { id: 3, type: 'buy', security: '', quantity: '40', price: '' },
  ]);
  const edit = (id, key) => (value) => setRows((list) => list.map((row) => (row.id === id ? { ...row, [key]: value } : row)));
  return (
    <DataTable
      caption="Batch entry"
      maxHeight="none"
      columns={[
        { key: 'type', label: 'Type', width: 110, render: (row) => <CellSelect aria-label={`Type, row ${row.id}`} value={row.type} onChange={edit(row.id, 'type')} options={[{ value: 'buy', label: 'Buy' }, { value: 'sell', label: 'Sell' }]} /> },
        { key: 'security', label: 'Security', render: (row) => <CellInput aria-label={`Security, row ${row.id}`} value={row.security} onChange={edit(row.id, 'security')} placeholder="Name or ISIN" /> },
        { key: 'quantity', label: 'Quantity', align: 'right', width: 130, render: (row) => <CellInput numeric aria-label={`Quantity, row ${row.id}`} value={row.quantity} onChange={edit(row.id, 'quantity')} invalid={!row.quantity} /> },
        { key: 'price', label: 'Price', align: 'right', width: 130, render: (row) => <CellInput numeric aria-label={`Price, row ${row.id}`} value={row.price} onChange={edit(row.id, 'price')} /> },
      ]}
      rows={rows}
    />
  );
}

export function Patterns({ Demo, Row }) {
  const [tab, setTab] = useState('overview');
  const [range, setRange] = useState({ from: '2026-04-01', to: '2026-11-30' });
  const [files, setFiles] = useState([]);
  const [picked, setPicked] = useState(2);
  const [onlyOpen, setOnlyOpen] = useState(true);
  const [metric, setMetric] = useState('breaks');
  const [name, setName] = useState('');
  const [share, setShare] = useState('');

  return (
    <>
      <Demo name="Layers: toasts, dialogs and floating lists" imports="useToast, Dialog, RefPicker" plain note="Menus, popovers, tooltips and picker lists are in the browser's top layer: nothing clips them. Toasts are too, and move inside an open dialog so that they stay above it and clickable." code={`toast.success('Saved');   // also while a <Dialog> is open\n<RefPicker resource="brokers" … />   // its list is never cut by a scrolling dialog or table`}>
        <Row>
          <ToastInDialog />
        </Row>
      </Demo>

      <Demo name="A page that fails to draw" imports={null} plain note="An error boundary around every page keeps the sidebar and top bar standing and offers Reload; moving to another page clears it. The same card on a full page covers a failure of the frame itself. An address that leads nowhere gets its own page: try /nothing/here." code={`// shell/AppShell.jsx\n<ErrorBoundary inline resetKey={location.pathname}><Outlet /></ErrorBoundary>`}>
        <FaultDemo />
      </Demo>

      <Demo name="Submenu" imports="DropdownMenu, MenuItem, Submenu" note="A menu item that opens a second menu. Right opens it, Left or Escape closes it. Menus flip and shift to stay on screen and scroll inside when they are too tall." code={`<DropdownMenu trigger={<Button>Order</Button>}>\n  <MenuItem icon={Pencil}>Amend</MenuItem>\n  <Submenu icon={FolderInput} label="Send to">\n    <MenuItem onSelect={() => send(1)}>Northfield Broking</MenuItem>\n  </Submenu>\n</DropdownMenu>`}>
        <Row>
          <DropdownMenu trigger={<Button icon={Send}>Order</Button>}>
            <MenuItem icon={Pencil}>Amend</MenuItem>
            <Submenu icon={FolderInput} label="Send to" hint="3 brokers">
              <MenuItem>Northfield Broking</MenuItem>
              <MenuItem>Harbour Securities</MenuItem>
              <MenuItem>Meridian Capital Markets</MenuItem>
            </Submenu>
            <MenuSeparator />
            <MenuItem icon={Trash2} danger>
              Cancel order
            </MenuItem>
          </DropdownMenu>
        </Row>
      </Demo>

      <Demo name="DataTable: expand, truncate, pin, hide, cards" imports="DataTable, RowCard" plain wide note="`renderExpanded` adds a chevron and a panel under the row. `truncate` cuts a long cell with an ellipsis and a tooltip. `pin: 'left'` keeps a column in view; `hideBelow` drops one on narrower screens; `actionsAlwaysVisible` keeps the row actions on show. Under 640px `mobileCard` turns the rows into cards (narrow this window to see it)." code={`<DataTable\n  columns={[\n    { key: 'code', label: 'Order', mono: true, width: 110, pin: 'left' },\n    { key: 'security', label: 'Security', truncate: 260 },\n    { key: 'side', label: 'Side', hideBelow: 900 },\n    { key: 'amount', label: 'Amount', format: 'money' },\n  ]}\n  rowClassName={(row) => row.status === 'rejected' ? 'muted' : undefined}\n  renderExpanded={(row) => <OrderFills order={row} />}\n  rowActions={…} actionsAlwaysVisible\n  mobileCard={(row, { cell }) => <RowCard title={row.security} subtitle={row.code} status={cell('status')}\n    fields={[{ label: 'Amount', value: cell('amount') }]} />}\n/>`}>
        <TablesDemo />
      </Demo>

      <Demo name="Editable cells" imports="CellInput, CellSelect" plain wide note="Inputs that fill a table cell, for grids. No frame until hovered or focused. Up and Down move along the column, Enter moves down. Give each an aria-label." code={`{ key: 'quantity', label: 'Quantity', align: 'right',\n  render: (row) => <CellInput numeric aria-label={\`Quantity, row \${row.n}\`} value={row.quantity}\n                               onChange={(v) => edit(row, 'quantity', v)} invalid={!row.quantity} /> }`}>
        <GridDemo />
      </Demo>

      <Demo name="BulkBar" imports="BulkBar" plain note="For grids and lists that are not a DataTable (which has its own `bulkActions`). It renders nothing at a count of 0. `floating` (the default) sticks it to the bottom of the page." code={`<BulkBar count={selected.length} noun="order" onClear={() => setSelected([])}>\n  <Button size="sm">Release</Button>\n  <Button size="sm" variant="danger">Cancel orders</Button>\n</BulkBar>`}>
        <Row>
          <Button size="sm" onClick={() => setPicked((n) => n + 1)} icon={Plus}>
            Select one more
          </Button>
        </Row>
        <BulkBar count={picked} noun="order" floating={false} onClear={() => setPicked(0)}>
          <Button size="sm">Release</Button>
          <Button size="sm" variant="danger">
            Cancel orders
          </Button>
        </BulkBar>
      </Demo>

      <Demo name="DescriptionList" imports="DescriptionList" compare note="Label on the left, value beside it, hairlines between rows: the long 'about this record' lists. `copy` adds a copy button, `help` a quiet second line, `action` a link at the right. KeyValue stays for label-above-value grids." code={`<DescriptionList items={[\n  { label: 'ISIN', value: s.isin, mono: true, copy: true },\n  { label: 'Listed on', value: s.exchange_name },\n  { label: 'Face value', value: formatMoney(s.face_value), help: 'Per unit' },\n  { label: 'Registrar', value: s.registrar_name, action: <Link to="…">Change</Link> },\n]} />`}>
        <DescriptionList
          labelWidth={120}
          items={[
            { label: 'ISIN', value: 'INEZ01Z01001', mono: true, copy: true },
            { label: 'Listed on', value: 'Northfield Stock Exchange' },
            { label: 'Face value', value: '10.00', help: 'Per unit' },
            { label: 'Registrar', value: null },
          ]}
        />
      </Demo>

      <Demo name="Timeline" imports="Timeline, RelativeTime" compare note="What happened, who did it and when. A tone colours the marker; an icon replaces the dot. Times are relative, with the exact time as the tooltip." code={`<Timeline items={[\n  { id: 3, title: 'Approved', actor: 'Asha Menon', time: row.approved_at, tone: 'positive', icon: Check },\n  { id: 2, title: 'Rate changed', description: '1.25% to 1.10%', actor: 'Test operator', time: row.updated_at },\n  { id: 1, title: 'Created', actor: 'Test operator', time: row.created_at },\n]} />`}>
        <Timeline
          items={[
            { id: 3, title: 'Approved', actor: 'Asha Menon', time: ago(2), tone: 'positive', icon: Check },
            { id: 2, title: 'Rate changed', description: '1.25% to 1.10%', actor: 'Meera Sample', time: ago(26) },
            { id: 1, title: 'Created', actor: 'Meera Sample', time: ago(24 * 9) },
          ]}
        />
      </Demo>

      <Demo name="CopyButton and RelativeTime" imports="CopyButton, RelativeTime" note="CopyButton copies a code and turns into a tick for a moment. RelativeTime keeps itself current and shows the date once it is more than 30 days away. For a plain string use relativeTime(), relativeDay() and exactTime() from lib/format.js." code={`<CopyButton value={s.isin} label="Copy ISIN">{s.isin}</CopyButton>\n<CopyButton value={row.id} label="Copy id" />\n<RelativeTime value={row.updated_at} />`}>
        <Row>
          <CopyButton value="INEZ01Z01001" label="Copy ISIN">
            INEZ01Z01001
          </CopyButton>
          <CopyButton value="1042" label="Copy id" />
          <span className="muted">
            Last changed <RelativeTime value={ago(3)} />
          </span>
          <span className="muted">
            Due <RelativeTime value={new Date(Date.now() + 50 * HOURS).toISOString()} />
          </span>
        </Row>
      </Demo>

      <Demo name="DropZone" imports="DropZone" compare plain note="Drop a file or choose one. Files of another type are refused with a message. `files` and `onRemove` list what was chosen; `compact` is the one-line form; `busy` while uploading." code={`<DropZone accept=".csv,.xlsx" onFiles={(files) => setFile(files[0])}\n  files={file ? [file] : []} onRemove={() => setFile(null)}\n  title="Drop the custodian file here" hint="CSV or Excel, up to 10 MB" />`}>
        <DropZone accept=".csv,.xlsx" title="Drop the custodian file here" hint="CSV or Excel, up to 10 MB" onFiles={(list) => setFiles(list)} files={files} onRemove={() => setFiles([])} />
        <div style={{ height: 12 }} />
        <DropZone compact title="Attach a contract note" hint="PDF" accept=".pdf" onFiles={() => {}} />
      </Demo>

      <Demo name="DateRangeField and inline dates" imports="DateRangeField, DateInput" note="From and to in one frame, with optional presets. `DateInput inline` is just wide enough for a date, for toolbars and sentences." code={`<Field label="Trade date">\n  <DateRangeField value={range} onChange={setRange} presets={[{ label: 'This financial year', from: '2026-04-01', to: '2026-11-30' }]} />\n</Field>\n<DateInput inline size="sm" value={date} onChange={setDate} aria-label="As of" />`}>
        <Field label="Trade date">
          <DateRangeField
            value={range}
            onChange={setRange}
            presets={[
              { label: 'This financial year', from: '2026-04-01', to: '2026-11-30' },
              { label: 'Last month', from: '2026-10-01', to: '2026-10-31' },
            ]}
          />
        </Field>
        <Row label="Inline">
          <DateInput inline value="2026-11-30" onChange={() => {}} aria-label="As of" />
          <DateInput inline size="sm" value="2026-11-30" onChange={() => {}} aria-label="As of, small" />
        </Row>
      </Demo>

      <Demo name="FormRow" imports="FormRow" plain note="Labelled fields and a button on one line, the button level with the inputs whether or not the fields have help or errors under them." code={`<FormRow actions={<Button variant="primary" icon={Plus}>Add holder</Button>}>\n  <Field label="Name"><TextInput … /></Field>\n  <Field label="Share" help="Percent"><NumberInput … /></Field>\n</FormRow>`}>
        <FormRow actions={<Button variant="primary" icon={Plus}>Add holder</Button>}>
          <Field label="Name">
            <TextInput value={name} onChange={setName} />
          </Field>
          <Field label="Share" help="Percent of the account">
            <NumberInput value={share} onChange={setShare} />
          </Field>
        </FormRow>
      </Demo>

      <Demo name="Collapsible and Accordion" imports="Collapsible, Accordion" compare plain note="A titled block that opens and closes, and a stack of them in one box. Up and Down move between the headers of an accordion." code={`<Collapsible title="Advanced settings" description="Rarely changed" defaultOpen={false}>…</Collapsible>\n<Accordion defaultOpen={['fees']} items={[\n  { id: 'fees', title: 'Fees', count: 3, content: <Fees /> },\n  { id: 'limits', title: 'Limits', content: <Limits /> },\n]} />`}>
        <Collapsible title="Advanced settings" description="Rarely changed" defaultOpen={false}>
          <p className="muted">Lot method, default capital treatment and the rounding of units.</p>
        </Collapsible>
        <div style={{ height: 12 }} />
        <Accordion
          defaultOpen={['fees']}
          items={[
            { id: 'fees', title: 'Fees', count: 3, content: <p className="muted">Management fee 1.10%, performance fee 10% over an 8% hurdle, custody at cost.</p> },
            { id: 'limits', title: 'Limits', description: 'Per security and per issuer', content: <p className="muted">10% per security, 25% per issuer group.</p> },
            { id: 'notes', title: 'Notes', content: <p className="muted">Nothing recorded.</p> },
          ]}
        />
      </Demo>

      <Demo name="SplitPane" imports="SplitPane" plain wide note="A main column and a narrower aside that stays in view while the page scrolls. One column under 1100px." code={`<SplitPane aside={<Card title="Record history">…</Card>} asideWidth={280}>\n  <FormSection title="Identity">…</FormSection>\n</SplitPane>`}>
        <SplitPane asideWidth={260} sticky={false} aside={<Card title="Record history">Created 12 Mar 2026 by Meera Sample.</Card>}>
          <Card title="Identity" description="The main column takes the rest of the width.">
            <DescriptionList items={[{ label: 'Code', value: 'NB01', mono: true }, { label: 'Name', value: 'Northfield Broking' }]} />
          </Card>
        </SplitPane>
      </Demo>

      <Demo name="PageHeader icon, many tabs" imports="PageHeader, Tabs" plain wide note="`icon` (or `avatar`) sits before the title. Tabs that do not fit move into a More menu; the selected tab always stays in the strip. Left and Right walk through all of them." code={`<PageHeader icon={Building2} title="Sharma Family Trust" status={<StatusBadge status="active" />}>\n  <Tabs value={tab} onChange={setTab} tabs={fourteenTabs} />\n</PageHeader>`}>
        <PageHeader icon={Building2} title="Sharma Family Trust" description="Discretionary PMS, opened 12 Apr 2024" status={<StatusBadge status="active" tooltip="Trading and billing are on for this account." />}>
          <Tabs label="Account" value={tab} onChange={setTab} tabs={MANY_TABS} />
        </PageHeader>
      </Demo>

      <Demo name="MetricCard: body, click to select" imports="MetricRow, MetricCard, ProgressBar" compare plain wide note="Children sit under the value (a bar, a sparkline). `onClick` makes the card a button and `selected` marks the one in force. On a phone a MetricRow is always two columns." code={`<MetricRow columns={3}>\n  <MetricCard label="Matched" value="412" hint="of 430"><ProgressBar value={412} max={430} label="Matched" hideLabel /></MetricCard>\n  <MetricCard label="Open breaks" value="6" onClick={() => setShow('breaks')} selected={show === 'breaks'} />\n</MetricRow>`}>
        <MetricRow columns={3}>
          <MetricCard label="Matched" icon={Landmark} value="412" hint="of 430 lines">
            <ProgressBar value={412} max={430} label="Matched" hideLabel />
          </MetricCard>
          <MetricCard label="Open breaks" value="6" delta="-2" deltaTone="positive" onClick={() => setMetric('breaks')} selected={metric === 'breaks'} />
          <MetricCard label="Unposted cash" icon={Wallet} value="₹4,82,000" onClick={() => setMetric('cash')} selected={metric === 'cash'} />
        </MetricRow>
      </Demo>

      <Demo name="FilterChip: display only, toggle" imports="FilterBar, FilterChip" compare plain note="With no options and no children a chip only shows what is set, with a clear ×. With `pressed` and `onToggle` it is an on/off switch, optionally with a count." code={`<FilterChip label="Account" valueLabel={account.name} onClear={clearAccount} />\n<FilterChip label="Open only" pressed={onlyOpen} onToggle={setOnlyOpen} count={12} />`}>
        <FilterBar aria-label="Filters">
          <FilterChip label="Account" valueLabel="Sharma Growth" onClear={() => {}} />
          <FilterChip label="Open only" pressed={onlyOpen} onToggle={setOnlyOpen} count={12} />
        </FilterBar>
      </Demo>

      <Demo name="BannerStack, badge tooltips" imports="BannerStack, Banner, Badge, StatusBadge" compare plain note="Several banners in a row go in a BannerStack: 8px apart, nothing when empty. `wide` lifts the 960px cap. Badges take a `tooltip`; `tone` overrides the colour where a status means something else." code={`<BannerStack>\n  {approval.notices}\n  {error ? <Banner tone="error">{error}</Banner> : null}\n</BannerStack>\n<StatusBadge status="open" tone="warning" tooltip="Raised 3 days ago; nobody has picked it up." />`}>
        <BannerStack>
          <Banner tone="warning">Waiting for a checker.</Banner>
          <Banner tone="info">Prices are as of 28 Nov 2026.</Banner>
        </BannerStack>
        <Row>
          <StatusBadge status="open" />
          <StatusBadge status="open" tone="warning" tooltip="Raised 3 days ago; nobody has picked it up." />
          <Badge tone="info" tooltip="Shown to administrators only while it is being tried out.">
            Beta
          </Badge>
        </Row>
      </Demo>
    </>
  );
}
