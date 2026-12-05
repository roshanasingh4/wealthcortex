// The format catalogue. One file per format and version: a revised format is a new file added here with its own
// version and effective date, and the one in force on the last day of the period is used.
import aifComplaints from './aifComplaints.js';
import aifQuarterly from './aifQuarterly.js';
import iaComplaints from './iaComplaints.js';
import iaPeriodic from './iaPeriodic.js';
import pmsClientQuarterly from './pmsClientQuarterly.js';
import pmsComplaints from './pmsComplaints.js';
import pmsDisclosure from './pmsDisclosure.js';
import pmsMonthlySebi from './pmsMonthlySebi.js';

export const TEMPLATES = [pmsMonthlySebi, pmsClientQuarterly, pmsComplaints, pmsDisclosure, aifQuarterly, aifComplaints, iaComplaints, iaPeriodic];

export const VERIFICATION_LEVELS = {
  verified: 'Verified against the published annexure or template',
  regulation_text: 'Built from the regulation text',
  secondary: 'Built from secondary descriptions',
};
export const REVIEW_LINE = 'The firm\'s compliance officer must review this output against the regulator\'s current requirements before it is filed.';

// Formats asked about that are not produced, and why. Shown with the catalogue so that nobody assumes they exist.
export const NOT_COVERED = [
  { name: 'Alternative fund annual activity report', reason: 'The published workbook has 29 tables (service providers, key personnel, valuation, investor consent, borrowing, leverage by day and more); most of it is not held in this system.' },
  { name: 'Portfolio manager offsite inspection data (quarterly XML)', reason: 'A client-level and trade-level data submission with its own XML definition; it needs identifiers and enumerations that have not been mapped.' },
  { name: 'Alternative fund performance benchmarking data', reason: 'The benchmarking agencies\' input templates are not public.' },
  { name: 'Investment adviser annual compliance audit report', reason: 'No public data template was found; the audit is carried out and reported by an external auditor.' },
  { name: 'Portfolio manager annual certificates (net worth, compliance, corporate governance, performance reporting)', reason: 'Signed statements based on the firm\'s audited accounts and yes/no confirmations, not on portfolio data.' },
];

export const codes = () => [...new Set(TEMPLATES.map((t) => t.code))];
/** The version of a format in force on a date (the latest effective on or before it; the earliest one otherwise). */
export function templateFor(code, date = null) {
  const versions = TEMPLATES.filter((t) => t.code === code).sort((a, b) => a.effective_from.localeCompare(b.effective_from));
  if (!versions.length) return null;
  return versions.filter((t) => !date || t.effective_from <= date).pop() ?? versions[0];
}
