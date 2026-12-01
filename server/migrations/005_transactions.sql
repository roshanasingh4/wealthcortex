-- Transactions, ledger, tax lots, and the derived position/valuation/performance caches.

create table txn_type (
  /*id*/,
  code text not null unique,
  name text not null,
  family text not null check (family in ('cash','equity','fund','debt','deposit','derivative','income','ipo','corporate_action','fee','other')),
  qty_effect smallint not null default 0 check (qty_effect in (-1, 0, 1)),
  cash_effect smallint not null default 0 check (cash_effect in (-1, 0, 1)),
  -- 'cash' = ordinary investment activity; 'capital' = investor adding or removing capital
  capital_treatment text not null default 'cash' check (capital_treatment in ('cash','capital')),
  lot_action text not null default 'none' check (lot_action in ('none','open','close','open_short','close_short')),
  income_kind text check (income_kind in ('dividend','interest','other') or income_kind is null),
  expense_kind text check (expense_kind in ('management_fee','performance_fee','custody','brokerage','tax','other') or expense_kind is null),
  needs_security boolean not null default false,
  manual_entry boolean not null default true,
  sort_order integer not null default 0,
  /*audit*/
);
comment on table txn_type is 'reference';

insert into txn_type (code, name, family, qty_effect, cash_effect, capital_treatment, lot_action, income_kind, expense_kind, needs_security, sort_order) values
  ('DEPOSIT',        'Capital deposit',                 'cash',   0,  1, 'capital', 'none', null, null, false, 10),
  ('WITHDRAWAL',     'Capital withdrawal',              'cash',   0, -1, 'capital', 'none', null, null, false, 20),
  ('EXPENSE',        'Expense paid',                    'cash',   0, -1, 'cash',    'none', null, 'other', false, 30),
  ('OTHER_INCOME',   'Other income received',           'cash',   0,  1, 'cash',    'none', 'other', null, false, 40),
  ('TDS',            'Tax deducted at source',          'cash',   0, -1, 'cash',    'none', null, 'tax', false, 50),
  ('MGMT_FEE',       'Management fee',                  'fee',    0, -1, 'cash',    'none', null, 'management_fee', false, 60),
  ('PERF_FEE',       'Performance fee',                 'fee',    0, -1, 'cash',    'none', null, 'performance_fee', false, 70),
  ('CUSTODY_FEE',    'Custody charge',                  'fee',    0, -1, 'cash',    'none', null, 'custody', false, 80),
  ('BUY',            'Buy',                             'equity', 1, -1, 'cash',    'open', null, null, true, 100),
  ('SELL',           'Sell',                            'equity', -1, 1, 'cash',    'close', null, null, true, 110),
  ('SEC_IN',         'Security transferred in',         'equity', 1,  0, 'capital', 'open', null, null, true, 120),
  ('SEC_OUT',        'Security transferred out',        'equity', -1, 0, 'capital', 'close', null, null, true, 130),
  ('BUYBACK',        'Buyback or tender',               'equity', -1, 1, 'cash',    'close', null, null, true, 140),
  ('SWITCH_IN',      'Switch in',                       'fund',   1, -1, 'cash',    'open', null, null, true, 150),
  ('SWITCH_OUT',     'Switch out',                      'fund',   -1, 1, 'cash',    'close', null, null, true, 160),
  ('DIV_REINVEST',   'Dividend reinvested',             'fund',   1,  0, 'cash',    'open', 'dividend', null, true, 170),
  ('DIVIDEND',       'Dividend received',               'income', 0,  1, 'cash',    'none', 'dividend', null, true, 200),
  ('INTEREST',       'Interest received',               'income', 0,  1, 'cash',    'none', 'interest', null, true, 210),
  ('BANK_INTEREST',  'Bank interest received',          'income', 0,  1, 'cash',    'none', 'interest', null, false, 220),
  ('DEPOSIT_PLACE',  'Deposit placed',                  'deposit', 1, -1, 'cash',   'open', null, null, true, 300),
  ('DEPOSIT_MATURE', 'Deposit matured',                 'deposit', -1, 1, 'cash',   'close', null, null, true, 310),
  ('REDEMPTION',     'Redemption or maturity',          'debt',   -1, 1, 'cash',    'close', null, null, true, 320),
  ('BUY_OPEN',       'Buy to open',                     'derivative', 1, -1, 'cash', 'open', null, null, true, 400),
  ('SELL_CLOSE',     'Sell to close',                   'derivative', -1, 1, 'cash', 'close', null, null, true, 410),
  ('SELL_OPEN',      'Sell to open',                    'derivative', -1, 1, 'cash', 'open_short', null, null, true, 420),
  ('BUY_CLOSE',      'Buy to close',                    'derivative', 1, -1, 'cash', 'close_short', null, null, true, 430),
  ('MARGIN_PAID',    'Margin paid',                     'derivative', 0, -1, 'cash', 'none', null, null, false, 440),
  ('MARGIN_RECEIVED','Margin received',                 'derivative', 0, 1, 'cash',  'none', null, null, false, 450),
  ('IPO_APPLY',      'IPO or rights application',       'ipo',    0, -1, 'cash',    'none', null, null, true, 500),
  ('IPO_REFUND',     'IPO or rights refund',            'ipo',    0,  1, 'cash',    'none', null, null, true, 510),
  ('IPO_ALLOT',      'IPO or rights allotment',         'ipo',    1,  0, 'cash',    'open', null, null, true, 520),
  ('CA_IN',          'Corporate action: securities in', 'corporate_action', 1, 0, 'cash', 'open', null, null, true, 600),
  ('CA_OUT',         'Corporate action: securities out','corporate_action', -1, 0, 'cash', 'close', null, null, true, 610),
  ('CA_CASH',        'Corporate action: cash received', 'corporate_action', 0, 1, 'cash', 'none', null, null, true, 620);

update txn_type set manual_entry = false where family = 'corporate_action';

create table txn (
  /*id*/,
  account_id bigint not null references account (id),
  txn_type_id bigint not null references txn_type (id),
  security_id bigint references security (id),
  trade_date date not null,
  settle_date date,
  quantity numeric(24,6) not null default 0,
  price numeric(20,6) not null default 0,
  gross_amount numeric(20,4) not null default 0,
  brokerage numeric(20,4) not null default 0,
  taxes numeric(20,4) not null default 0,
  other_charges numeric(20,4) not null default 0,
  accrued_interest numeric(20,4) not null default 0,
  -- signed: positive = cash into the account, negative = cash out
  net_amount numeric(20,4) not null default 0,
  fx_rate numeric(20,8) not null default 1,
  broker_id bigint references broker (id),
  account_bank_id bigint references account_bank (id),
  account_custody_id bigint references account_custody (id),
  exchange_id bigint references exchange (id),
  counterparty_id bigint references counterparty (id),
  external_ref text,
  narration text,
  source text not null default 'manual' check (source in ('manual','import','corporate_action','order','fee','system')),
  source_ref text,
  batch_id bigint,
  reverses_txn_id bigint references txn (id),
  reversed_by_txn_id bigint references txn (id),
  status text not null default 'posted' check (status in ('draft','posted','reversed')),
  /*audit*/
);
create index txn_account_date_idx on txn (account_id, trade_date, id);
create index txn_security_date_idx on txn (security_id, trade_date);
create index txn_batch_idx on txn (batch_id);
create unique index txn_external_ref_key on txn (account_id, external_ref) where external_ref is not null and status <> 'reversed' and reverses_txn_id is null;

create table ledger_account (
  /*id*/,
  code text not null unique,
  name text not null,
  kind text not null check (kind in ('asset','liability','income','expense','capital')),
  /*audit*/
);
comment on table ledger_account is 'reference';

insert into ledger_account (code, name, kind) values
  ('BANK', 'Bank', 'asset'),
  ('INVESTMENTS', 'Investments at cost', 'asset'),
  ('RECEIVABLE', 'Income receivable', 'asset'),
  ('MARGIN', 'Margin deposits', 'asset'),
  ('APPLICATION', 'Application money', 'asset'),
  ('TDS_RECEIVABLE', 'Tax deducted at source', 'asset'),
  ('PAYABLE', 'Expenses payable', 'liability'),
  ('SHORT_POSITIONS', 'Short positions', 'liability'),
  ('CAPITAL', 'Investor capital', 'capital'),
  ('REALIZED_GAIN', 'Realized gain or loss', 'income'),
  ('DIVIDEND_INCOME', 'Dividend income', 'income'),
  ('INTEREST_INCOME', 'Interest income', 'income'),
  ('OTHER_INCOME', 'Other income', 'income'),
  ('BROKERAGE', 'Brokerage and transaction charges', 'expense'),
  ('MGMT_FEE', 'Management fees', 'expense'),
  ('PERF_FEE', 'Performance fees', 'expense'),
  ('CUSTODY_FEE', 'Custody charges', 'expense'),
  ('OTHER_EXPENSE', 'Other expenses', 'expense');

create table ledger_entry (
  /*id*/,
  txn_id bigint references txn (id),
  account_id bigint not null references account (id),
  ledger_account_id bigint not null references ledger_account (id),
  date date not null,
  debit numeric(20,4) not null default 0,
  credit numeric(20,4) not null default 0,
  security_id bigint references security (id),
  narration text,
  /*audit*/
);
create index ledger_entry_account_idx on ledger_entry (account_id, date);
create index ledger_entry_txn_idx on ledger_entry (txn_id);

create table tax_lot (
  /*id*/,
  account_id bigint not null references account (id),
  security_id bigint not null references security (id),
  open_txn_id bigint references txn (id),
  open_date date not null,
  -- acquisition date used for holding period (kept through corporate actions)
  acquired_date date not null,
  side text not null default 'long' check (side in ('long','short')),
  quantity_open numeric(24,6) not null,
  quantity_remaining numeric(24,6) not null,
  cost_per_unit numeric(24,10) not null,
  cost_total numeric(20,4) not null,
  cost_remaining numeric(20,4) not null,
  parent_lot_id bigint references tax_lot (id),
  /*audit*/
);
create index tax_lot_open_idx on tax_lot (account_id, security_id) where quantity_remaining > 0;
create index tax_lot_txn_idx on tax_lot (open_txn_id);

create table lot_closure (
  /*id*/,
  tax_lot_id bigint not null references tax_lot (id),
  close_txn_id bigint not null references txn (id),
  account_id bigint not null references account (id),
  security_id bigint not null references security (id),
  close_date date not null,
  quantity numeric(24,6) not null,
  proceeds numeric(20,4) not null,
  cost numeric(20,4) not null,
  gain numeric(20,4) not null,
  holding_days integer not null,
  term text not null check (term in ('short','long')),
  /*audit*/
);
create index lot_closure_account_idx on lot_closure (account_id, close_date);
create index lot_closure_txn_idx on lot_closure (close_txn_id);

create table income_accrual (
  /*id*/,
  account_id bigint not null references account (id),
  security_id bigint references security (id),
  date date not null,
  kind text not null check (kind in ('interest','dividend','expense')),
  amount numeric(20,4) not null,
  settled_txn_id bigint references txn (id),
  /*audit*/
);
create unique index income_accrual_key on income_accrual (account_id, coalesce(security_id, 0), date, kind);

-- Derived caches. Safe to truncate and rebuild from txn + price.
create table position_daily (
  account_id bigint not null references account (id),
  security_id bigint not null references security (id),
  date date not null,
  quantity numeric(24,6) not null,
  saleable_quantity numeric(24,6) not null default 0,
  cost numeric(20,4) not null,
  price numeric(20,6),
  price_date date,
  market_value numeric(20,4) not null default 0,
  accrued_income numeric(20,4) not null default 0,
  unrealized_gain numeric(20,4) not null default 0,
  primary key (account_id, date, security_id)
);
create index position_daily_date_idx on position_daily (date);

create table cash_daily (
  account_id bigint not null references account (id),
  date date not null,
  balance numeric(20,4) not null,
  primary key (account_id, date)
);

create table account_value_daily (
  account_id bigint not null references account (id),
  date date not null,
  market_value numeric(20,4) not null default 0,
  cash numeric(20,4) not null default 0,
  accrued numeric(20,4) not null default 0,
  payables numeric(20,4) not null default 0,
  net_value numeric(20,4) not null default 0,
  -- external capital in (+) / out (-) on this date, and expenses charged on this date
  net_flow numeric(20,4) not null default 0,
  expenses numeric(20,4) not null default 0,
  primary key (account_id, date)
);

create table capital_flow (
  /*id*/,
  account_id bigint not null references account (id),
  date date not null,
  amount numeric(20,4) not null,
  txn_id bigint references txn (id),
  /*audit*/
);
create index capital_flow_idx on capital_flow (account_id, date);

create table return_series (
  scope_kind text not null,
  scope_id bigint not null,
  level text not null default 'portfolio',
  level_id bigint not null default 0,
  method text not null,
  before_expenses boolean not null default false,
  date date not null,
  period_return numeric(24,12) not null,
  linked_index numeric(24,10) not null,
  primary key (scope_kind, scope_id, level, level_id, method, before_expenses, date)
);
