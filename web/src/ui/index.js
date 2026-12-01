// Everything a module needs from the design system, in one import:
//   import { PageHeader, DataTable, Button, useToast } from '../../ui';
// The living reference for all of it is the page at /styleguide; the recipes are in web/README.md.

// Actions
export { Button, LinkButton, IconButton } from './Button.jsx';

// Forms
export { Field, useFieldProps } from './Field.jsx';
export { TextInput, NumberInput, DateInput, Select, Checkbox, Switch, Textarea, SearchInput, SegmentedControl } from './inputs.jsx';
export { FormGrid, FormSection, FormActions } from './FormGrid.jsx';
export { RefPicker, useLookup, Highlight } from './RefPicker.jsx';

// Tables
export { DataTable } from './DataTable.jsx';
export { Pagination } from './Pagination.jsx';

// Page structure
export { PageHeader, Toolbar, ToolbarSpacer, FilterBar, FilterChip, Tabs, KeyValue, MetricCard, MetricRow, Stat, StatRow, Card, CardHeader, CardBody, CardFooter, Section, Stepper } from './layout.jsx';

// Things that float
export { Dialog, ConfirmDialog } from './Dialog.jsx';
export { Popover, DropdownMenu, MenuItem, MenuSeparator, MenuLabel, Tooltip } from './overlay.jsx';
export { ToastProvider, useToast } from './Toast.jsx';

// Status and feedback
export { StatusBadge, Badge, statusTone, EmptyState, ErrorState, Spinner, Skeleton, SkeletonText, SkeletonTable, Avatar, Kbd, Banner, ProgressBar, StackedBar, Swatch, seriesColor } from './feedback.jsx';

// Numbers
export { Money, Num, Delta } from './numbers.jsx';

// Charts (recharts helpers)
export { ChartFrame, ChartTooltip, chartTheme, compactNumber } from './charts.jsx';

export { cx } from './cx.js';
