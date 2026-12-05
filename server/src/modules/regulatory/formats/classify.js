// Category lists of the regulator's formats, and how a category is derived when nobody has set one.
// A derived category is only a starting point: validation reports every derived value so that compliance can confirm it.

export const PMS_INVESTOR_CATEGORIES = [
  { value: 'pf_epfo', label: 'Domestic: PF/EPFO' }, { value: 'corporate', label: 'Domestic: corporates' }, { value: 'non_corporate', label: 'Domestic: non-corporates' },
  { value: 'non_resident', label: 'Foreign: non-residents' }, { value: 'fpi', label: 'Foreign: FPI' }, { value: 'foreign_other', label: 'Foreign: others' },
];
export const PMS_CATEGORY_KEYS = PMS_INVESTOR_CATEGORIES.map((c) => c.value);

/** Investor category for the portfolio manager formats from the owner's kind and the account's residency; null when it cannot be told. */
export function derivePmsCategory(ownerKind, residency) {
  if (residency === 'resident') {
    if (ownerKind === 'company') return 'corporate';
    return ['individual', 'huf', 'partnership', 'trust'].includes(ownerKind) ? 'non_corporate' : null;
  }
  if (residency === 'nri' && ['individual', 'huf'].includes(ownerKind)) return 'non_resident';
  return null; // a foreign entity may be an FPI or not: someone has to say
}

export const SEBI_STRATEGIES = [{ value: 'equity', label: 'Equity' }, { value: 'debt', label: 'Debt' }, { value: 'hybrid', label: 'Hybrid' }, { value: 'multi_asset', label: 'Multi Asset' }];
export const strategyLabel = (value) => SEBI_STRATEGIES.find((s) => s.value === value)?.label ?? null;

export const PMS_ASSET_BUCKETS = [
  { value: 'equity_listed', label: 'Equity: listed' }, { value: 'equity_unlisted', label: 'Equity: unlisted' },
  { value: 'plain_debt_listed', label: 'Plain debt: listed' }, { value: 'plain_debt_unlisted', label: 'Plain debt: unlisted' },
  { value: 'structured_debt_listed', label: 'Structured debt: listed' }, { value: 'structured_debt_unlisted', label: 'Structured debt: unlisted' },
  { value: 'derivatives_equity', label: 'Derivatives: equity' }, { value: 'derivatives_commodity', label: 'Derivatives: commodity' }, { value: 'derivatives_others', label: 'Derivatives: others' },
  { value: 'mutual_funds', label: 'Mutual funds' }, { value: 'others', label: 'Others' },
];

/** Asset column of the monthly report for a holding. `listed` is whether the security has an exchange in the master. */
export function derivePmsBucket({ security_family: family, security_subtype_code: subtype }, listed) {
  switch (family) {
    case 'equity': return subtype === 'EQ_UNLISTED' ? 'equity_unlisted' : 'equity_listed';
    case 'fund': return 'mutual_funds';
    case 'debt': return `${subtype === 'MLD_STD' ? 'structured_debt' : 'plain_debt'}_${listed || subtype === 'BOND_GSEC' ? 'listed' : 'unlisted'}`;
    case 'discounted': return subtype === 'MMD_TBILL' ? 'plain_debt_listed' : 'plain_debt_unlisted';
    case 'future': case 'option': return 'derivatives_equity';
    default: return 'others';
  }
}

// Investor columns of the fund activity report's investor tables, in the template's order.
const FIVE = [
  ['resident_individual', 'Resident Individual'], ['non_resident_individual', 'Non-Resident Individual'], ['domestic_resident_non_individual', 'Domestic Owned and Controlled Resident Non-individual'],
  ['foreign_resident_non_individual', 'Foreign owned or Controlled Resident Non-individual'], ['foreign_non_resident_non_individual', 'Foreign owned or Controlled Non-Resident Non-individual'],
];
export const AIF_INVESTOR_CATEGORIES = [
  ...FIVE.map(([k, label]) => ({ value: `sponsor_${k}`, label, group: 'Sponsor' })),
  ...FIVE.map(([k, label]) => ({ value: `manager_${k}`, label, group: 'Manager' })),
  { value: 'sponsor_staff', label: 'Directors/ Partners/ Employees of Sponsor', group: null },
  { value: 'manager_staff', label: 'Directors/ Partners/ Employees of Manager', group: null },
  { value: 'manager_benefit_trust', label: 'Employee Benefit Trust of Manager', group: null },
  ...[['banks', 'Banks'], ['nbfcs', 'NBFCs'], ['insurance', 'Insurance Companies'], ['pension_funds', 'Pension Funds'], ['provident_funds', 'Provident Funds'], ['aifs', 'AIFs'],
    ['other_corporates', 'Other Corporates'], ['resident_individuals', 'Resident Individuals'], ['huf', 'HUF'], ['firm', 'Firm (Partnership firm and LLP)'],
    ['non_corporate', 'Non-Corporate (other than Trusts)'], ['government_agencies', 'Domestic Developmental Agencies / Government Agencies'], ['ngo_trusts', 'NGOs, charities, trusts'], ['others', 'Others'],
  ].map(([k, label]) => ({ value: `domestic_${k}`, label, group: 'Domestic' })),
  ...[['fpis', 'FPIs'], ['fvcis', 'FVCIs'], ['nris', 'NRIs'], ['others', 'Others']].map(([k, label]) => ({ value: `foreign_${k}`, label, group: 'Foreign' })),
];
export const AIF_CATEGORY_KEYS = AIF_INVESTOR_CATEGORIES.map((c) => c.value);

/** Investor column of the fund activity report; null when it cannot be told (companies may be banks, insurers, other funds...). */
export function deriveAifCategory(ownerKind, residency) {
  if (residency === 'resident') return { individual: 'domestic_resident_individuals', huf: 'domestic_huf', partnership: 'domestic_firm' }[ownerKind] ?? null;
  if (residency === 'nri' && ownerKind === 'individual') return 'foreign_nris';
  return null;
}

export const IA_CLIENT_CATEGORIES = [
  { value: 'ind_resident', label: 'Resident (A)', group: 'Individual' }, { value: 'ind_non_resident', label: 'Non-Resident (B)', group: 'Individual' }, { value: 'ind_fpi', label: 'FPI (C)', group: 'Individual' },
  { value: 'non_ind_resident', label: 'Resident (D)', group: 'Non-Individual' }, { value: 'non_ind_non_resident', label: 'Non-Resident (E)', group: 'Non-Individual' }, { value: 'non_ind_fpi', label: 'FPI (F)', group: 'Non-Individual' },
];
export function deriveIaCategory(ownerKind, residency) {
  const individual = ['individual', 'huf'].includes(ownerKind);
  if (residency === 'resident') return individual ? 'ind_resident' : 'non_ind_resident';
  if (residency === 'nri') return individual ? 'ind_non_resident' : null;
  return null;
}

export const AIF_SECURITY_TYPES = [
  'Listed/Proposed to be listed Equity', 'Unlisted Equity/Equity Linked', 'Listed/Proposed to be listed Debt', 'Unlisted Debt', 'Listed/Proposed to be listed equity on SME exchange',
  'Others (Listed)', 'Others (Unlisted)', 'units of Mutual Funds', 'units of Cat-1 AIFs', 'units of Cat-2 AIFs', 'units of Cat-3 AIFs', 'REITs/Invits', 'G-Sec', 'LLP Interest', 'Security Receipts',
  'Securitised Debt', 'Grants', 'Special Situation asset as provided in Reg 19I 2(a), (c)',
];
export const AIF_INVESTEE_TYPES = [
  'Company', 'LLP', 'AIF', 'REIT', 'InvIT', 'Mutual Fund (MF)', 'Venture Capital Undertaking', 'Startup', 'Trust set up by an Asset Reconstruction Company (ARC)', 'ARC', 'Micro enterprise',
  'Small enterprise', 'Medium enterprise', 'SPV', 'Social Enterprise', 'Social Venture', 'Public Charitable trusts', 'societies registered for charitable purposes or for promotion of science, literature or fine arts',
  'Section 8 companies', 'Microfinance institutions', 'Others', 'NA',
];

/** Type of security of the fund activity report for a holding; null when it has to be set by hand. */
export function deriveAifSecurityType({ security_family: family, security_subtype_code: subtype }, listed) {
  switch (family) {
    case 'equity': return subtype === 'EQ_UNLISTED' ? 'Unlisted Equity/Equity Linked' : 'Listed/Proposed to be listed Equity';
    case 'fund': return 'units of Mutual Funds';
    case 'debt': if (subtype === 'BOND_GSEC') return 'G-Sec'; return listed ? 'Listed/Proposed to be listed Debt' : 'Unlisted Debt';
    case 'discounted': return subtype === 'MMD_TBILL' ? 'G-Sec' : 'Unlisted Debt';
    default: return null;
  }
}
/** Temporary investments (liquid funds, deposits, treasury bills and other money market paper) are left out of the holdings table. */
export const deriveTemporary = ({ security_family: family, security_subtype_code: subtype }) => subtype === 'MF_LIQUID' || family === 'deposit' || family === 'discounted' || family === 'cash';

// Sector list of the fund activity report (its last sheet), in the template's order.
export const AIF_SECTORS = `Agriculture & Allied activities|Aerospace & Defense|Air freight & logistics|Airways|Auto Components|Automobiles|Banks|Beverages|Biotechnology|BPOs|Building Products|Capital Markets|Cement|Chemicals|Commercial services & Supplies|Communications Equipment|Construction & Engineering|Construction materials|Consumer Durables|Consumer Finance|Containers & Packaging|Dairy Industry|Defence|Derivatives|Distributors|Diversified Consumer Services|Diversified Financial Services|Diversified Telecommunication Services|E-Commerce|Education & Training|Electric Utilities|Electrical Equipment|Electronic Equipment, Instruments & Components|Energy Equipment & Services|Engineering & Capital Goods|Entertainment|Equity Real Estate Investment Trusts (REITs)|Ferrous Metals|Fertilisers|Financial Services|FMCG|Food & Staples Retailing|Food Products|Gas Utilities|Gems & Jewellery|Hardware|Health Care Equipment & Supplies|Health Care Providers & Services|Health Care Technology|Hotels, Restaurants & Leisure|Household Durables|Household Products|Independent Power and Renewable Electricity Producers|Industrial Parks|Industrial Products|Insurance|Interactive Media & Services|Internet & Direct Marketing Retail|IT/ ITes|Leisure Products|Life Sciences Tools & Services|Logistics|Machinery|Manufacturing|Marine|Media & Entertainment|Metallurgy|Metals & Mining|Mortgage Real Estate Investment Trusts (REITs)|Multiline Retail|Multi-Utilities|Nanotechnology|NBFCs|Non - Ferrous Metals|Oil, Gas & Consumable Fuels|Packaging & Labelling|Paper & Forest Products|Personal Products|Pesticides|Petroleum Products|Pharmaceuticals|Poultry Industry|Power|Production of Bio-Fuels|Professional Services|Railways|Real Estate|Real Estate Management & Development|Renewable energy|Research & Development|Retail|Road Transport|Robotics|Science & Technology|Seed R&D|Semiconductors & Semiconductor Equipment|Shipping & Ports|Software|Specialty Retail|Technology Hardware, Storage & Peripherals|Telecom - Equipment and Accessories|Telecom - Services|Textiles, Apparel & Luxury Goods|Thrifts & Mortgage Finance|Tobacco|Tourism & Hospitality|Trading Companies & Distributors|Transportation infrastructure|Urban Infrastructure|Water Transport|Water Utilities|Wireless Telecommunication Services|Others`.split('|');
