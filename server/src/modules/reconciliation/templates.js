// Statement templates. They go through the import framework (upload, mapping, validation, row
// correction) but are never posted: a reconciliation run compares their valid rows with the books.
import { D } from '../../lib/money.js';
import { col, registerTemplate, req } from '../imports/templates/registry.js';

const SECURITY_ALIASES = ['security', 'security code', 'isin', 'scrip', 'scrip code', 'symbol', 'scheme code'];

/** Statement template code for each kind of reconciliation. */
export const TEMPLATE_FOR_KIND = { holdings: 'custodian_holdings', cash: 'bank_balances', transactions: 'custodian_transactions' };

const statement = (handler) => registerTemplate({ target: 'statement', postable: false, requiresApproval: false, ...handler });

statement({
  code: 'custodian_holdings',
  name: 'Custodian holdings statement',
  description: 'Holdings as reported by the custodian, for reconciliation. Nothing is posted.',
  columns: [
    req('account', 'Account code or custody client ID', 'code', { lookup: 'account_or_custody', aliases: ['account', 'account code', 'client id', 'demat id', 'dp client id', 'custody account', 'client code'], example: '1200000000012345' }),
    req('security', 'Security ISIN or code', 'code', { lookup: 'security', aliases: SECURITY_ALIASES, example: 'INE000A01010' }),
    req('quantity', 'Quantity', 'number', { aliases: ['qty', 'holding', 'balance', 'units', 'free balance', 'total balance'], example: '250' }),
    req('as_of', 'As-of date', 'date', { aliases: ['as of', 'date', 'holding date', 'statement date'], example: '2025-03-31' }),
  ],
});

statement({
  code: 'bank_balances',
  name: 'Bank balances statement',
  description: 'Bank balances as reported by the bank, for reconciliation. Nothing is posted.',
  columns: [
    req('account', 'Account code or bank account number', 'code', { lookup: 'account_or_bank', aliases: ['account', 'account code', 'account number', 'account no', 'bank account', 'bank account number'], example: '000123456789' }),
    req('date', 'Date', 'date', { aliases: ['as of', 'balance date', 'statement date', 'as-of date'], example: '2025-03-31' }),
    req('balance', 'Balance', 'number', { aliases: ['closing balance', 'available balance', 'amount', 'ledger balance'], example: '1,50,000.00 Cr' }),
  ],
});

statement({
  code: 'custodian_transactions',
  name: 'Custodian transactions statement',
  description: 'Transactions as reported by the custodian, for reconciliation. Nothing is posted.',
  columns: [
    req('account', 'Account code or custody client ID', 'code', { lookup: 'account_or_custody', aliases: ['account', 'account code', 'client id', 'demat id', 'dp client id', 'client code'], example: '1200000000012345' }),
    req('security', 'Security ISIN or code', 'code', { lookup: 'security', aliases: SECURITY_ALIASES, example: 'INE000A01010' }),
    req('trade_date', 'Trade date', 'date', { aliases: ['date', 'transaction date', 'txn date'], example: '2025-03-14' }),
    col('type', 'Type', 'text', { aliases: ['transaction type', 'buy/sell', 'side', 'txn type'], example: 'BUY' }),
    req('quantity', 'Quantity', 'number', { aliases: ['qty', 'units'], example: '100' }),
    col('amount', 'Amount', 'number', { aliases: ['net amount', 'settlement amount', 'value', 'consideration'], example: '25195.34' }),
    col('reference', 'Reference', 'text', { aliases: ['ref', 'external reference', 'contract note', 'trade id', 'transaction id'], example: 'CN-000123' }),
  ],
  validateRow(ctx, row) {
    return D(row.parsed.quantity).isZero() ? [{ path: 'quantity', message: 'Cannot be zero' }] : [];
  },
});
