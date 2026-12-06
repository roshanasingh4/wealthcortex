-- Rebalancing: the gains each proposed sale would realise, split by holding period, estimated from the lots the
-- account's lot method closes (before charges). Additive only: new nullable columns.
alter table rebalance_proposal add column est_gain_short numeric(20,4);
alter table rebalance_proposal add column est_gain_long numeric(20,4);
