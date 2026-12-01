// Everything a module needs from the design system, in one import:
//   import { PageHeader, DataTable, Button, useToast } from '../../ui';
// The living reference for all of it is the page at /styleguide; the recipes are in web/README.md.

// Actions
export { Button, LinkButton, IconButton } from './Button.jsx';

// Forms
export { Field, useFieldProps, useFieldLabelId } from './Field.jsx';
export { TextInput, NumberInput, DateInput, Select, Checkbox, Switch, Textarea, SearchInput, SegmentedControl } from './inputs.jsx';
export { FormGrid, FormRow, FormSection, FormActions } from './FormGrid.jsx';
export { RefPicker, useLookup, Highlight } from './RefPicker.jsx';

// Tables
export { DataTable, RowCard } from './DataTable.jsx';
export { Pagination } from './Pagination.jsx';

// Page structure
export { PageHeader, Toolbar, ToolbarSpacer, FilterBar, FilterChip, Tabs, KeyValue, MetricCard, MetricRow, Stat, StatRow, Card, CardHeader, CardBody, CardFooter, Section, Stepper } from './layout.jsx';

// Things that float
export { Dialog, ConfirmDialog } from './Dialog.jsx';
export { Popover, DropdownMenu, MenuItem, MenuSeparator, MenuLabel, Submenu, Tooltip, useFloating, useMenu } from './overlay.jsx';
export { ToastProvider, useToast } from './Toast.jsx';

// Status and feedback
export { StatusBadge, Badge, statusTone, EmptyState, ErrorState, NoAccess, Spinner, Skeleton, SkeletonText, SkeletonTable, Avatar, Kbd, Banner, BannerStack, ProgressBar, StackedBar, Swatch, seriesColor } from './feedback.jsx';

// Patterns for composing screens
export { DescriptionList, Timeline, DropZone, BulkBar, SplitPane, Collapsible, Accordion, CopyButton, RelativeTime, DateRangeField, CellInput, CellSelect } from './patterns.jsx';

// Numbers
export { Money, Num, Delta } from './numbers.jsx';

// Charts (recharts helpers)
export { ChartFrame, ChartTooltip, chartTheme, compactNumber } from './charts.jsx';

export { cx } from './cx.js';
export { useBreadcrumb } from './pageTitle.js';
// The plain-string relative time formatters live in lib/format.js; they are re-exported here for convenience.
export { relativeTime, relativeDay, exactTime } from '../lib/format.js';
export { useMediaQuery, PHONE_QUERY } from './useMediaQuery.js';
