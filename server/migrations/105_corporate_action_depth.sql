-- Corporate action depth: tax deducted by investor residency, and a threshold below which none is deducted.

-- Rate for accounts whose residency is not 'resident' (null = the same rate as residents).
alter table corporate_action add column tds_rate_non_resident numeric(12,6)
  check (tds_rate_non_resident is null or (tds_rate_non_resident >= 0 and tds_rate_non_resident <= 100));
-- Residents are not taxed at source when the account's gross amount on this action is at or below this figure.
alter table corporate_action add column tds_threshold numeric(20,4) check (tds_threshold is null or tds_threshold >= 0);
