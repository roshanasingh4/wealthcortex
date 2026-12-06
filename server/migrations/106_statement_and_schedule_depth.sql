-- Client statement wording and unattended report runs that retry.

insert into parameter (category, key, value, data_type, description) values
  ('Reports', 'client_statement_disclaimer', '', 'text', 'Closing note printed at the end of every client statement, for example the firm''s standard disclaimer'),
  ('Reports', 'report_schedule_retries', '2', 'integer', 'How many times a scheduled report that failed unexpectedly is tried again before it waits for its next date'),
  ('Reports', 'report_schedule_retry_minutes', '30', 'integer', 'Minutes to wait before a failed scheduled report is tried again')
on conflict (key) do nothing;

-- Failed attempts since the schedule last ran to completion or gave up.
alter table report_schedule add column attempts integer not null default 0;
