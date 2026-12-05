-- Firm settings for sign-in. Both are changed by an administrator under Parameters, and every change is audited.
insert into parameter (category, key, value, data_type, description) values
  ('Security', 'mfa_required_roles', '', 'text',
   'Roles that must use two-step sign-in, separated by commas (for example: admin, operations). Empty = optional for everyone. Turn it on for admin in production'),
  ('Security', 'sso_password_sign_in', 'true', 'boolean',
   'When single sign-on is configured: whether users who are not administrators may still sign in with a password')
on conflict (key) do nothing;
