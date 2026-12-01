// Compliance reports (category "Compliance"). Each is one builder from builders.js; the same builders make up
// the sections of a filing pack. All are internal working reports prepared to assist regulatory filing.

import { badRequest } from '../../http.js';
import { accountFilter, visibility } from '../../lib/access.js';
import { registerReport } from '../../lib/reports.js';
import {
  WORKING_NOTE, aifFundSummary, assetsByCategory, clientAssetsSummary, complaintsSummary, disclosureStatement, feesAndExpenses, largeHoldings, performanceByStrategy,
  portfolioTurnover, relatedParties,
} from './builders.js';

const FROM = { name: 'from', label: 'From', type: 'date', required: true, default: 'fy_start' };
const TO = { name: 'to', label: 'To', type: 'date', required: true, default: 'processing_date' };
const STRATEGY = { name: 'strategy_id', label: 'Strategy', type: 'ref', resource: 'strategies', help: 'Leave empty for every strategy' };
export const COMPLIANCE_ROLES = ['compliance', 'operations', 'checker', 'fund_manager'];

function define(code, name, description, build, extra = []) {
  registerReport({
    code, name, description, category: 'Compliance', coverage: true, roles: COMPLIANCE_ROLES, params: [FROM, TO, STRATEGY, ...extra],
    async run(db, { accountIds, params, user }) {
      // `visibleAccountIds` (null = no limit) is for the builders that read more than `accountIds`: complaints and funds.
      const visibleAccountIds = accountFilter(await visibility(db, user));
      const s = await build(db, { ...params, accountIds, visibleAccountIds, from: params.from, to: params.to, strategy_id: params.strategy_id });
      return { title: s.title, subtitle: `${params.from} to ${params.to}`, sections: s.tables, notes: [...s.notes, WORKING_NOTE] };
    },
  });
  return code;
}

export const REGULATORY_REPORT_CODES = [
  define('reg-client-assets-summary', 'Clients and assets summary', 'Clients and assets by client category and service type, with the opening to closing assets reconciliation', clientAssetsSummary),
  define('reg-assets-by-category', 'Assets by investment category', 'Listed and unlisted equity, debt by type, mutual funds, derivatives, cash and others, with percent of total', assetsByCategory),
  define('reg-performance-by-strategy', 'Performance by investment approach', 'Time-weighted return after fees of each strategy against its benchmark for standard periods', performanceByStrategy),
  define('reg-portfolio-turnover', 'Portfolio turnover', 'Lesser of purchases and sales over average assets, by strategy and by account', portfolioTurnover),
  define('reg-fees-expenses', 'Fees and expenses charged', 'Management and performance fees, custody, brokerage, transaction charges and other expenses, as amounts and as a percent of average assets', feesAndExpenses),
  define('reg-related-parties', 'Related parties and brokers', 'Holdings and transactions in related-party securities, and brokerage paid by broker', relatedParties),
  define('reg-complaints-summary', 'Complaints register summary', 'Pending at start, received, resolved, pending at end and average days to resolve', complaintsSummary),
  define('reg-large-holdings', 'Large holdings and concentration', 'Securities above a percent of any portfolio and issuers above a percent of all assets', largeHoldings, [
    { name: 'security_limit_pct', label: 'Security limit %', type: 'decimal', help: 'Default: the parameter regulatory_security_limit_pct' },
    { name: 'issuer_limit_pct', label: 'Issuer limit %', type: 'decimal', help: 'Default: the parameter regulatory_issuer_limit_pct' },
  ]),
  define('reg-aif-fund-summary', 'Alternative fund summary', 'Corpus, commitments, drawn amounts, investments by type and sector, NAV and investors by category for each fund', aifFundSummary),
];

registerReport({
  code: 'investor-disclosure-statement', name: 'Investor disclosure statement', category: 'Compliance', coverage: true, splittable: true,
  description: 'The periodic statement for one account: value, flows, holdings, transactions, income, fees and performance against benchmark',
  params: [FROM, TO, { name: 'disclaimer', label: 'Disclaimer', type: 'text', help: 'Leave empty to use the parameter regulatory_disclosure_disclaimer' }],
  async run(db, { accountIds, params }) {
    if (accountIds.length !== 1) {
      throw badRequest('This statement is for one account. Choose an account as the coverage, or split the report by account.', [{ path: 'scope_id', message: 'Choose one account' }]);
    }
    const s = await disclosureStatement(db, { accountId: accountIds[0], from: params.from, to: params.to, disclaimer: params.disclaimer });
    return { title: s.title, subtitle: `${params.from} to ${params.to}`, sections: s.tables, notes: s.notes };
  },
});
REGULATORY_REPORT_CODES.push('investor-disclosure-statement');
