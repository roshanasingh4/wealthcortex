// Test factories for the trading modules.
import { makeAccount, makePrice, makeSecurity, postTxn } from '../../../test/helpers.js';

/** An active account with cash: a deposit on 2025-01-02. */
export async function fundedAccount(amount, o = {}) {
  const account = await makeAccount(o);
  await postTxn({ account_id: account.id, type: 'DEPOSIT', trade_date: '2025-01-02', gross_amount: String(amount) });
  return account;
}

/** A security with a price on 2025-01-01. */
export async function pricedSecurity(price, o = {}) {
  const security = await makeSecurity(o);
  await makePrice(security.id, '2025-01-01', String(price));
  return security;
}

export const buy = (account, security, quantity, price, date = '2025-01-03') =>
  postTxn({ account_id: account.id, type: 'BUY', security_id: security.id, trade_date: date, quantity: String(quantity), price: String(price) });
