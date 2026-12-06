import { AccessReview } from './AccessReview.jsx';
import { Approvals } from './Approvals.jsx';
import { AuditLog } from './AuditLog.jsx';
import { Jobs } from './Jobs.jsx';
import { ParameterHistory } from './ParameterHistory.jsx';
import { Parameters } from './Parameters.jsx';
import { Retention } from './Retention.jsx';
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
    { group: 'Administration', label: 'Access review', path: '/admin/access-review', order: 1.5, permission: 'admin.auditLog' },
    { group: 'Administration', label: 'Parameter changes', path: '/admin/parameter-history', order: 2.5, permission: 'admin.auditLog' },
    { group: 'Administration', label: 'Data retention', path: '/admin/retention', order: 4.5, permission: 'admin.auditLog' },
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
    { path: '/admin/access-review', element: <AccessReview />, permission: 'admin.auditLog', title: 'Access review' },
    { path: '/admin/parameter-history', element: <ParameterHistory />, permission: 'admin.auditLog', title: 'Parameter changes' },
    { path: '/admin/retention', element: <Retention />, permission: 'admin.auditLog', title: 'Data retention' },
  ],
};
