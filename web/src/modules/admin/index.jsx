import { Approvals } from './Approvals.jsx';
import { AuditLog } from './AuditLog.jsx';
import { Jobs } from './Jobs.jsx';
import { Parameters } from './Parameters.jsx';
import { SecurityEvents } from './SecurityEvents.jsx';
import { UserForm } from './UserForm.jsx';
import { Users } from './Users.jsx';

export default {
  nav: [
    { group: 'Overview', label: 'Approvals', path: '/approvals', order: 2 },
    { group: 'Administration', label: 'Users', path: '/admin/users', order: 1, permission: 'admin.users' },
    { group: 'Administration', label: 'Audit log', path: '/admin/audit-log', order: 3, permission: 'admin.auditLog' },
    { group: 'Administration', label: 'Security events', path: '/admin/security-events', order: 3.5, permission: 'admin.securityEvents' },
    { group: 'Administration', label: 'Jobs', path: '/admin/jobs', order: 4 },
    { group: 'Administration', label: 'Parameters', path: '/admin/parameters', order: 2 },
  ],
  routes: [
    { path: '/approvals', element: <Approvals /> },
    { path: '/admin/users', element: <Users /> },
    { path: '/admin/users/new', element: <UserForm /> },
    { path: '/admin/users/:id', element: <UserForm /> },
    { path: '/admin/audit-log', element: <AuditLog />, permission: 'admin.auditLog', title: 'Audit log' },
    { path: '/admin/security-events', element: <SecurityEvents />, permission: 'admin.securityEvents', title: 'Security events' },
    { path: '/admin/jobs', element: <Jobs />, permission: 'admin.jobs', title: 'Jobs' },
    { path: '/admin/parameters', element: <Parameters /> },
  ],
};
