-- The accounts a stored report file holds data about, as they were resolved when it was produced.
-- A user whose access is limited to some clients may only open a stored file when every one of these is inside
-- their coverage. Null means "not recorded" (files produced before this column existed) or "firm-wide"
-- (a report that is not about a set of accounts): such files are for users who see every client.
alter table report_run add column account_ids bigint[];
