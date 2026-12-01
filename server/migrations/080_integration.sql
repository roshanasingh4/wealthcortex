-- Integration pass: indexes found missing once the modules ran together.

-- tax_lot.parent_lot_id refers to tax_lot. Without an index, deleting a lot (which every lot rebuild does for lots
-- whose opening transaction was reversed) makes the foreign-key check scan the whole table once per deleted lot,
-- so reversing many transactions slowed down with the square of the number of lots.
create index tax_lot_parent_idx on tax_lot (parent_lot_id);
