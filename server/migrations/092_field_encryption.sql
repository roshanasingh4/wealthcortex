-- Field encryption: tax ids, KYC references, bank account numbers and custody client ids are stored encrypted by
-- the application (AES-256-GCM, see server/src/lib/datakey.js). The value stays in its own column, as
-- 'enc:v1:<key id>:<nonce>:<ciphertext>'. Beside it, <column>_bidx holds a keyed hash of the normalised value
-- (a "blind index"), which is what exact-match search and import matching compare against.
-- Existing plain values are encrypted by:  npm run db:encrypt -w server   (safe to run more than once).
-- To make a value unique, put a unique index on its _bidx column.

alter table owner add column tax_id_bidx text;
alter table account add column kyc_ref_bidx text;
alter table account_holder add column tax_id_bidx text;
alter table account_bank add column account_no_bidx text;
alter table account_custody add column client_id_bidx text;

create index owner_tax_id_bidx_idx on owner (tax_id_bidx) where tax_id_bidx is not null;
create index account_kyc_ref_bidx_idx on account (kyc_ref_bidx) where kyc_ref_bidx is not null;
create index account_holder_tax_id_bidx_idx on account_holder (tax_id_bidx) where tax_id_bidx is not null;
create index account_bank_account_no_bidx_idx on account_bank (account_no_bidx) where account_no_bidx is not null;
create index account_custody_client_id_bidx_idx on account_custody (client_id_bidx) where client_id_bidx is not null;
