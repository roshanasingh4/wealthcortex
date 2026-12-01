import { registerAccountTab } from '../clients/accountTabs.js';
import { NotesPanel } from './NotesPanel.jsx';
import { Tasks } from './Tasks.jsx';

export { NotesPanel } from './NotesPanel.jsx';
export { TaskList, TaskQuickAdd } from './TaskList.jsx';

registerAccountTab({
  key: 'notes',
  label: 'Notes and tasks',
  order: 300,
  render: ({ account }) => <NotesPanel entityKind="account" entityId={account.id} />,
});

export default {
  nav: [{ group: 'Overview', label: 'Tasks', path: '/tasks', order: 4 }],
  routes: [{ path: '/tasks', element: <Tasks /> }],
};
