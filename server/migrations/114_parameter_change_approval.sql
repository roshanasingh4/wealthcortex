-- Parameter changes with a second approver: when switched on, an administrator asks for a change with a reason and a
-- checker or another administrator approves it (lib/secondApproval.js, action kind 'parameter_change').
-- Off by default so that existing installations behave as before until an administrator turns it on.
insert into parameter (category, key, value, data_type, description) values
  ('Security', 'parameter_changes_need_approval', 'false', 'boolean',
   'When true, a change to a system parameter takes effect only once a second person (a checker or another administrator) approves it. Switching this on takes effect at once')
on conflict (key) do nothing;
