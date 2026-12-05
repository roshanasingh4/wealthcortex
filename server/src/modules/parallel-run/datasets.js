// What can be loaded for a parallel run: the book itself (securities, opening positions, opening cash,
// transactions, prices) and the other system's reported results to compare with.

const f = (name, label, type, o = {}) => ({ name, label, type, ...o });
const ACCOUNT = f('account', 'Account', 'text', { required: true, key: true, synonyms: ['account code', 'account no', 'account number', 'client code', 'portfolio', 'portfolio code', 'portfolio name', 'client', 'folio', 'folio no', 'ucc'] });
const SECURITY = (o = {}) => f('security', 'Security', 'text', { key: true, synonyms: ['security name', 'scrip', 'scrip name', 'symbol', 'security code', 'instrument', 'instrument name', 'stock', 'scheme', 'scheme name', 'asset', 'asset name', 'company', 'company name'], ...o });
const ISIN = f('isin', 'ISIN', 'text', { key: true, synonyms: ['isin code', 'isin no'] });
const AS_OF = f('as_of', 'As of date', 'date', { synonyms: ['date', 'as on', 'as on date', 'as of', 'valuation date', 'report date', 'holding date', 'position date'] });

export const DATASETS = {
  securities: {
    label: 'Securities', kind: 'book',
    help: 'Optional. Type, face value and coupon terms of the securities in the book. Securities not listed here are created as listed equity.',
    fields: [
      SECURITY({ required: true }), ISIN,
      f('type', 'Type', 'text', { synonyms: ['security type', 'asset type', 'instrument type', 'asset class', 'category'] }),
      f('face_value', 'Face value', 'number', { synonyms: ['fv', 'par value'] }),
      f('coupon_rate', 'Coupon rate %', 'percent', { synonyms: ['coupon', 'coupon rate', 'interest rate', 'rate of interest', 'roi'] }),
      f('coupon_frequency', 'Coupons a year', 'number', { synonyms: ['coupon frequency', 'frequency', 'payments per year'] }),
      f('day_count', 'Day count', 'text', { synonyms: ['day count convention', 'basis', 'accrual basis'] }),
      f('issue_date', 'Issue date', 'date', { synonyms: ['date of issue', 'start date', 'deposit date'] }),
      f('maturity_date', 'Maturity date', 'date', { synonyms: ['maturity', 'date of maturity', 'redemption date'] }),
    ],
  },
  positions: {
    label: 'Opening positions', kind: 'book',
    help: 'Holdings on the opening date, one row per lot where the other system gives lots (with the date each was acquired), else one row per holding.',
    fields: [
      ACCOUNT, SECURITY({ required: true }), ISIN,
      f('date', 'Opening date', 'date', { synonyms: ['as of', 'as on', 'as on date', 'as of date', 'holding date', 'position date'] }),
      f('acquired_date', 'Acquired on', 'date', { synonyms: ['purchase date', 'acquisition date', 'date of purchase', 'date of acquisition', 'buy date', 'lot date', 'trade date'] }),
      f('quantity', 'Quantity', 'number', { required: true, synonyms: ['qty', 'units', 'balance units', 'holding', 'holdings', 'quantity held', 'balance quantity', 'no of shares', 'shares'] }),
      f('cost', 'Total cost', 'number', { synonyms: ['cost', 'total cost', 'cost value', 'book value', 'book cost', 'holding cost', 'purchase value', 'purchase cost', 'invested amount', 'acquisition cost', 'cost of acquisition'] }),
      f('unit_cost', 'Cost per unit', 'number', { synonyms: ['average cost', 'avg cost', 'cost price', 'purchase price', 'unit cost', 'average price', 'avg price', 'rate'] }),
    ],
  },
  cash: {
    label: 'Opening cash', kind: 'book',
    help: 'Cash balance of each account on the opening date.',
    fields: [ACCOUNT, f('date', 'Opening date', 'date', { synonyms: ['as of', 'as on', 'as on date', 'as of date'] }),
      f('amount', 'Cash balance', 'number', { required: true, synonyms: ['balance', 'cash', 'cash balance', 'bank balance', 'closing balance', 'amount'] })],
  },
  transactions: {
    label: 'Transactions', kind: 'book',
    help: 'Every transaction from the opening date (or from the start of the account) to the last comparison date.',
    fields: [
      ACCOUNT,
      f('date', 'Trade date', 'date', { required: true, key: true, synonyms: ['transaction date', 'txn date', 'trade date', 'tran date', 'date', 'value date', 'posting date'] }),
      f('settle_date', 'Settlement date', 'date', { synonyms: ['settlement date', 'settle date', 'settlement', 'pay in date', 'payout date'] }),
      f('type', 'Transaction type', 'text', { required: true, synonyms: ['type', 'transaction type', 'txn type', 'tran type', 'transaction', 'nature', 'buy sell', 'buy/sell', 'action', 'description type', 'transaction description'] }),
      SECURITY(), ISIN,
      f('quantity', 'Quantity', 'number', { synonyms: ['qty', 'units', 'no of shares', 'shares'] }),
      f('price', 'Price', 'number', { synonyms: ['rate', 'unit price', 'trade price', 'nav', 'price per unit'] }),
      f('amount', 'Gross amount', 'number', { synonyms: ['gross amount', 'amount', 'value', 'trade value', 'gross value', 'consideration', 'gross'] }),
      f('brokerage', 'Brokerage', 'number', { synonyms: ['brokerage amount', 'commission'] }),
      f('taxes', 'Taxes', 'number', { synonyms: ['stt', 'tax', 'gst', 'service tax', 'tds', 'taxes and duties', 'statutory charges'] }),
      f('other_charges', 'Other charges', 'number', { synonyms: ['other charges', 'charges', 'stamp duty', 'transaction charges', 'exchange charges', 'turnover charges', 'sebi fees', 'levies'] }),
      f('accrued_interest', 'Accrued interest', 'number', { synonyms: ['accrued interest', 'interest accrued', 'broken period interest'] }),
      f('net_amount', 'Net amount', 'number', { synonyms: ['net amount', 'net', 'net value', 'settlement amount', 'net consideration', 'total amount'] }),
      f('acquired_date', 'Original acquisition date', 'date', { synonyms: ['original purchase date', 'acquisition date'] }),
      f('narration', 'Narration', 'text', { synonyms: ['narration', 'remarks', 'description', 'particulars', 'details'] }),
      f('ref', 'Reference', 'text', { synonyms: ['reference', 'ref no', 'reference no', 'contract note', 'contract note no', 'transaction id', 'txn id', 'trade no', 'order no'] }),
    ],
  },
  prices: {
    label: 'Prices', kind: 'book',
    help: 'Closing prices used by the other system, at least for every comparison date.',
    fields: [SECURITY({ required: true }), ISIN, f('date', 'Date', 'date', { required: true, key: true, synonyms: ['price date', 'nav date', 'as on', 'as of'] }),
      f('close', 'Closing price', 'number', { required: true, synonyms: ['close', 'closing price', 'price', 'nav', 'market price', 'rate', 'ltp', 'close price'] })],
  },
  ref_holdings: {
    label: 'Reported holdings', kind: 'reference',
    help: 'The other system\'s holdings statement as of one or more dates.',
    fields: [
      ACCOUNT, AS_OF, SECURITY({ required: true }), ISIN,
      f('quantity', 'Quantity', 'number', { synonyms: ['qty', 'units', 'balance units', 'holding', 'quantity held', 'no of shares', 'shares'] }),
      f('cost', 'Cost', 'number', { synonyms: ['total cost', 'cost value', 'book value', 'book cost', 'holding cost', 'purchase value', 'invested amount', 'cost of acquisition'] }),
      f('price', 'Price', 'number', { synonyms: ['market price', 'closing price', 'nav', 'rate', 'cmp', 'current price', 'market rate'] }),
      f('market_value', 'Market value', 'number', { synonyms: ['market value', 'mkt value', 'current value', 'value', 'valuation', 'mv', 'present value'] }),
      f('unrealised_gain', 'Unrealised gain', 'number', { synonyms: ['unrealised gain', 'unrealized gain', 'unrealised gain/loss', 'unrealized gain/loss', 'unrealised p&l', 'unrealized p&l', 'notional gain', 'gain/loss', 'unrealised profit', 'appreciation'] }),
      f('accrued_income', 'Accrued income', 'number', { synonyms: ['accrued interest', 'accrued income', 'interest accrued', 'income accrued'] }),
    ],
  },
  ref_realised: {
    label: 'Reported realised gains', kind: 'reference',
    help: 'Realised gains for a period: either one row per sale (with its own short or long term flag) or totals per account or security.',
    fields: [
      ACCOUNT, SECURITY(), ISIN,
      f('period_from', 'Period from', 'date', { synonyms: ['from', 'from date', 'period start', 'start date'] }),
      f('period_to', 'Period to', 'date', { synonyms: ['to', 'to date', 'period end', 'end date', 'as of', 'as on'] }),
      f('sale_date', 'Sale date', 'date', { synonyms: ['sell date', 'date of sale', 'sold on', 'redemption date', 'transfer date'] }),
      f('quantity', 'Quantity', 'number', { synonyms: ['qty', 'units', 'quantity sold'] }),
      f('proceeds', 'Sale value', 'number', { synonyms: ['sale value', 'sale amount', 'proceeds', 'sale consideration', 'net sale value', 'selling value'] }),
      f('cost', 'Cost', 'number', { synonyms: ['purchase value', 'purchase cost', 'cost of acquisition', 'cost value'] }),
      f('gain', 'Gain', 'number', { synonyms: ['realised gain', 'realized gain', 'gain/loss', 'profit/loss', 'realised gain/loss', 'realized gain/loss', 'capital gain', 'total gain', 'p&l'] }),
      f('short_term_gain', 'Short-term gain', 'number', { synonyms: ['stcg', 'short term gain', 'short term', 'short term capital gain', 'st gain'] }),
      f('long_term_gain', 'Long-term gain', 'number', { synonyms: ['ltcg', 'long term gain', 'long term', 'long term capital gain', 'lt gain'] }),
      f('term', 'Term', 'text', { synonyms: ['gain type', 'holding period', 'st/lt', 'type of gain', 'term'] }),
    ],
  },
  ref_cash: {
    label: 'Reported cash balances', kind: 'reference',
    help: 'Cash balance per account as of one or more dates.',
    fields: [ACCOUNT, AS_OF, f('balance', 'Cash balance', 'number', { required: true, synonyms: ['balance', 'cash', 'cash balance', 'bank balance', 'closing balance', 'amount'] })],
  },
  ref_returns: {
    label: 'Reported returns', kind: 'reference',
    help: 'Period returns per account, in percent: time-weighted (TWR) and/or money-weighted (XIRR).',
    fields: [
      ACCOUNT,
      f('period_from', 'Period from', 'date', { required: true, key: true, synonyms: ['from', 'from date', 'period start', 'start date', 'inception date'] }),
      f('period_to', 'Period to', 'date', { required: true, synonyms: ['to', 'to date', 'period end', 'end date', 'as of', 'as on'] }),
      f('twr', 'TWR %', 'percent', { synonyms: ['twr', 'twrr', 'time weighted return', 'time-weighted return', 'return', 'absolute return', 'portfolio return'] }),
      f('xirr', 'XIRR %', 'percent', { synonyms: ['xirr', 'irr', 'money weighted return', 'money-weighted return', 'mwr', 'annualised return', 'annualized return'] }),
    ],
  },
  ref_fees: {
    label: 'Reported fees', kind: 'reference',
    help: 'Fees charged per account for a period, including tax unless the file says otherwise.',
    fields: [
      ACCOUNT,
      f('period_from', 'Period from', 'date', { required: true, key: true, synonyms: ['from', 'from date', 'period start', 'start date'] }),
      f('period_to', 'Period to', 'date', { required: true, synonyms: ['to', 'to date', 'period end', 'end date'] }),
      f('fee', 'Fee charged', 'number', { required: true, synonyms: ['fee', 'fees', 'fee amount', 'management fee', 'total fee', 'fee charged', 'amount', 'invoice amount'] }),
    ],
  },
  ref_nav: {
    label: 'Reported NAV', kind: 'reference',
    help: 'For a fund or a unitised account: net assets, units outstanding and NAV per unit as of a date.',
    fields: [
      ACCOUNT, AS_OF,
      f('units', 'Units outstanding', 'number', { synonyms: ['units', 'units outstanding', 'outstanding units', 'total units'] }),
      f('net_assets', 'Net assets', 'number', { synonyms: ['net assets', 'net asset value', 'aum', 'nav total', 'portfolio value', 'net value', 'total value', 'corpus'] }),
      f('nav_per_unit', 'NAV per unit', 'number', { synonyms: ['nav', 'nav per unit', 'unit value', 'unit nav'] }),
    ],
  },
};

export const DATASET_CODES = Object.keys(DATASETS);

/** How the other system's words for a transaction map to the transaction types here. First match wins. */
const TYPE_RULES = [
  [/reinvest/, 'DIV_REINVEST'],
  [/bonus|split|sub\s*-?division|stock dividend/, 'CA_IN'],
  [/(demerger|merger|amalgamation|conversion|corporate action).*(out|debit)|(out|debit).*(demerger|merger|corporate action)/, 'CA_OUT'],
  [/(demerger|merger|amalgamation|conversion|corporate action)/, 'CA_IN'],
  [/switch\s*-?\s*in/, 'SWITCH_IN'], [/switch\s*-?\s*out/, 'SWITCH_OUT'],
  [/buy\s*-?\s*back|tender/, 'BUYBACK'],
  [/ipo.*(allot)|rights.*allot|allotment/, 'IPO_ALLOT'], [/ipo.*refund|application.*refund/, 'IPO_REFUND'], [/ipo|rights.*appl|application money/, 'IPO_APPLY'],
  [/(fd|fixed deposit|deposit).*(placed|placement|booked|creation|opened)|placement/, 'DEPOSIT_PLACE'],
  [/(fd|fixed deposit).*(matur|closed|closure|redeem)/, 'DEPOSIT_MATURE'],
  [/matur|redemption|redeem/, 'REDEMPTION'],
  [/(transfer|stock|securit|holding|shares?|units?)\s*(received|in\b|inward)|\bsec(urity)?\s*in\b|opening (stock|holding)|off\s*-?market.*(in|credit)|inward/, 'SEC_IN'],
  [/(transfer|stock|securit|holding|shares?|units?)\s*(delivered|out\b|outward)|\bsec(urity)?\s*out\b|off\s*-?market.*(out|debit)|outward/, 'SEC_OUT'],
  [/tds|tax deducted/, 'TDS'],
  [/dividend/, 'DIVIDEND'],
  [/bank interest|sb interest|savings interest/, 'BANK_INTEREST'],
  [/interest|coupon/, 'INTEREST'],
  [/tds|tax deducted/, 'TDS'],
  [/perf(ormance)?\s*fee/, 'PERF_FEE'], [/custod/, 'CUSTODY_FEE'], [/(management|mgmt|advisory|pms)\s*fee|\bfees?\b/, 'MGMT_FEE'],
  [/expense|charges? paid|demat charge|dp charge|amc charge/, 'EXPENSE'],
  [/withdraw|payout|capital out|redemption of capital|funds? out|pay\s*-?out|drawing/, 'WITHDRAWAL'],
  [/deposit|capital in|contribution|funds? in|corpus|pay\s*-?in|infusion|inflow|receipt of funds/, 'DEPOSIT'],
  [/other income|misc(ellaneous)? income/, 'OTHER_INCOME'],
  [/^(b|buy|purchase|purchased|bought|subscription|sip|systematic investment)\b|\b(buy|purchase|subscription)\b/, 'BUY'],
  [/^(s|sell|sale|sold|redemption|swp)\b|\b(sell|sale)\b/, 'SELL'],
];

/** The transaction type code for the other system's wording, or null when it is not recognised. `overrides` = { 'their wording': 'CODE' }. */
export function mapTxnType(theirs, overrides = {}) {
  const key = String(theirs ?? '').trim().toLowerCase().replace(/[_]+/g, ' ').replace(/\s+/g, ' ');
  if (!key) return null;
  for (const [k, v] of Object.entries(overrides ?? {})) if (String(k).trim().toLowerCase() === key && v) return String(v).toUpperCase();
  if (/^[a-z_]+$/.test(String(theirs).trim().toLowerCase()) && KNOWN_CODES.has(String(theirs).trim().toUpperCase())) return String(theirs).trim().toUpperCase();
  for (const [re, code] of TYPE_RULES) if (re.test(key)) return code;
  return null;
}
export const KNOWN_CODES = new Set(['DEPOSIT', 'WITHDRAWAL', 'EXPENSE', 'OTHER_INCOME', 'TDS', 'MGMT_FEE', 'PERF_FEE', 'CUSTODY_FEE', 'BUY', 'SELL', 'SEC_IN', 'SEC_OUT', 'BUYBACK',
  'SWITCH_IN', 'SWITCH_OUT', 'DIV_REINVEST', 'DIVIDEND', 'INTEREST', 'BANK_INTEREST', 'DEPOSIT_PLACE', 'DEPOSIT_MATURE', 'REDEMPTION', 'IPO_APPLY', 'IPO_REFUND', 'IPO_ALLOT', 'CA_IN', 'CA_OUT', 'CA_CASH']);

/** security_subtype code for the other system's wording of a security type. */
export function mapSecurityType(theirs) {
  const k = String(theirs ?? '').toLowerCase();
  if (/t\s*-?bill|treasury bill/.test(k)) return 'MMD_TBILL';
  if (/commercial paper|\bcp\b/.test(k)) return 'MMD_CP';
  if (/certificate of deposit|\bcd\b/.test(k)) return 'MMD_CD';
  if (/g\s*-?sec|government|gilt|sdl/.test(k)) return 'BOND_GSEC';
  if (/tax\s*-?free/.test(k)) return 'BOND_TAXFREE';
  if (/bond|debenture|ncd|debt security|fixed income/.test(k) && !/fund|scheme/.test(k)) return 'BOND_CORP';
  if (/fixed deposit|\bfd\b|term deposit|deposit/.test(k)) return /corp|company/.test(k) ? 'FD_CORP' : 'FD_BANK';
  if (/liquid|overnight|money market/.test(k)) return 'MF_LIQUID';
  if (/(debt|income|bond|gilt).*(fund|scheme|mf)|(fund|scheme|mf).*(debt|income)/.test(k)) return 'MF_DEBT_OPEN';
  if (/hybrid|balanced/.test(k)) return 'MF_HYB_OPEN';
  if (/aif|alternative/.test(k)) return 'AIF_UNIT';
  if (/gold.*etf/.test(k)) return 'GOLD_ETF';
  if (/sgb|sovereign gold/.test(k)) return 'GOLD_SGB';
  if (/etf/.test(k)) return 'EQ_ETF';
  if (/mutual|fund|scheme|\bmf\b/.test(k)) return 'MF_EQ_OPEN';
  if (/pref/.test(k)) return 'EQ_PREF';
  if (/unlisted/.test(k)) return 'EQ_UNLISTED';
  return 'EQ_LISTED';
}

const DAY_COUNTS = { 'act/365': 'ACT/365', 'actual/365': 'ACT/365', 'act/365f': 'ACT/365', 'a/365': 'ACT/365', 'act/360': 'ACT/360', 'actual/360': 'ACT/360', '30/360': '30/360',
  '30e/360': '30/360', 'bond basis': '30/360', 'act/act': 'ACT/ACT', 'actual/actual': 'ACT/ACT' };
export const mapDayCount = (theirs) => DAY_COUNTS[String(theirs ?? '').trim().toLowerCase().replace(/\s+/g, ' ')] ?? null;
