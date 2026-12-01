// Every name in the demo data comes from this file. All of it is invented: no real firm, client,
// broker, custodian, bank, fund house, index or listed company is meant, and identifiers use
// patterns that cannot be real (ISIN bodies starting with Z, tax ids starting ZZZ, phone numbers
// starting 00000, e-mail at example.com).

export const FIRM = {
  name: 'Northfield Capital Advisors', short_name: 'Northfield', registration_no: 'INP000000000', tax_id: 'ZZZFN0000Z',
  address: '4th Floor, Lakeview Chambers, Residency Road, Bengaluru 560025',
};

export const BRANCHES = [
  { code: 'BLR', name: 'Bengaluru head office', city: 'Bengaluru', state: 'Karnataka' },
  { code: 'MUM', name: 'Mumbai office', city: 'Mumbai', state: 'Maharashtra' },
];

export const FIRST_NAMES_M = ['Arjun', 'Vikram', 'Rohan', 'Sanjay', 'Karthik', 'Nikhil', 'Manish', 'Deepak', 'Rahul', 'Suresh', 'Anand', 'Prakash', 'Gaurav', 'Ashwin', 'Harish', 'Vivek', 'Rajesh', 'Ajay', 'Naveen', 'Kiran'];
export const FIRST_NAMES_F = ['Priya', 'Anita', 'Kavita', 'Meera', 'Sunita', 'Neha', 'Pooja', 'Lakshmi', 'Divya', 'Rekha', 'Shalini', 'Nandini', 'Swati', 'Asha', 'Geeta', 'Radhika', 'Sneha', 'Pallavi', 'Madhuri', 'Revathi'];
export const LAST_NAMES = ['Sharma', 'Iyer', 'Reddy', 'Mehta', 'Nair', 'Gupta', 'Kulkarni', 'Banerjee', 'Shetty', 'Agarwal', 'Menon', 'Chopra', 'Pillai', 'Desai', 'Saxena', 'Hegde', 'Bose', 'Rao', 'Joshi', 'Kapoor', 'Verma', 'Naidu'];
export const CITIES = [['Bengaluru', 'Karnataka', '560001'], ['Mumbai', 'Maharashtra', '400001'], ['Chennai', 'Tamil Nadu', '600001'], ['Pune', 'Maharashtra', '411001'], ['Hyderabad', 'Telangana', '500001'], ['Kochi', 'Kerala', '682001'], ['Ahmedabad', 'Gujarat', '380001']];
export const COMPANY_OWNERS = ['Kadamba Holdings Pvt Ltd', 'Tungabhadra Exports Pvt Ltd'];

export const STAFF = [
  { code: 'FM01', role: 'fund_manager', branch: 0 }, { code: 'FM02', role: 'fund_manager', branch: 1 },
  { code: 'RM01', role: 'relationship_manager', branch: 0 }, { code: 'RM02', role: 'relationship_manager', branch: 1 },
  { code: 'AD01', role: 'advisor', branch: 0 }, { code: 'DL01', role: 'dealer', branch: 1 },
  { code: 'OP01', role: 'operations', branch: 0 }, { code: 'CO01', role: 'compliance', branch: 0 },
];

export const DISTRIBUTORS = [
  { code: 'DST01', name: 'Maplewood Wealth Partners', default_share_pct: '30', approval_status: 'approved' },
  { code: 'DST02', name: 'Coral Reef Financial Distribution', default_share_pct: '25', approval_status: 'approved' },
  { code: 'DST03', name: 'Sandalwood Investor Services', default_share_pct: '20', approval_status: 'pending' },
  { code: 'DST04', name: 'Bluepine Advisory Associates', default_share_pct: '35', approval_status: 'pending' },
];

export const EXCHANGES = [{ code: 'NX', name: 'National Exchange' }, { code: 'MX', name: 'Mumbai Exchange' }];
export const BROKERS = [
  { code: 'KEST', name: 'Kestrel Securities', default_brokerage_pct: '0.10' },
  { code: 'BANY', name: 'Banyan Broking', default_brokerage_pct: '0.12' },
  { code: 'TAMR', name: 'Tamarind Capital Markets', default_brokerage_pct: '0.08' },
  { code: 'LOTB', name: 'Lotus Bridge Institutional Equities', default_brokerage_pct: '0.10' },
];
export const CUSTODIANS = [
  { code: 'HARB', name: 'Harbourline Custody Services' },
  { code: 'GREY', name: 'Greywharf Securities Services' },
];
export const BANKS = [
  { code: 'MERD', name: 'Meridian Bank', branch_name: 'Residency Road', ifsc: 'MERD0000001' },
  { code: 'NILG', name: 'Nilgiri Coastal Bank', branch_name: 'Fort', ifsc: 'NILG0000001' },
  { code: 'SAMU', name: 'Samudra National Bank', branch_name: 'Anna Salai', ifsc: 'SAMU0000001' },
  { code: 'LAKS', name: 'Lakshya Cooperative Bank', branch_name: 'Deccan', ifsc: 'LAKS0000001' },
];
export const COUNTERPARTIES = [
  { code: 'CPTY01', name: 'Kestrel Securities - debt desk' },
  { code: 'CPTY02', name: 'Meridian Bank - treasury' },
  { code: 'CPTY03', name: 'Peepal Tree Asset Management' },
];

export const BENCHMARKS = [
  { code: 'NLC50', name: 'Northfield Large Cap 50 Index', kind: 'index', drift: 0.11, vol: 0.13, beta: 1, start: 18500 },
  { code: 'NBM500', name: 'Northfield Broad Market 500 Index', kind: 'index', drift: 0.12, vol: 0.15, beta: 1.03, start: 14200 },
  { code: 'NSTB', name: 'Northfield Short Term Bond Index', kind: 'index', drift: 0.072, vol: 0.012, beta: 0.02, start: 4100 },
  { code: 'NBAL6535', name: 'Northfield Balanced 65/35 Blend', kind: 'blend', components: [['NLC50', '65'], ['NSTB', '35']] },
];

// flavour drives how the simulation builds a portfolio
export const STRATEGIES = [
  { code: 'NCE', name: 'Northfield Core Equity', kind: 'pms', flavour: 'large', benchmark: 'NLC50', fm: 0, approach: 'Large-cap quality at a reasonable price', min_investment: '5000000' },
  { code: 'NEO', name: 'Northfield Emerging Opportunities', kind: 'pms', flavour: 'midsmall', benchmark: 'NBM500', fm: 1, approach: 'Mid and small caps, bottom-up', min_investment: '5000000' },
  { code: 'NMA', name: 'Northfield Multi-Asset', kind: 'pms', flavour: 'multi', benchmark: 'NBAL6535', fm: 0, approach: 'Equity, fixed income and gold', min_investment: '5000000' },
  { code: 'NSSF', name: 'Northfield Special Situations Fund I', kind: 'aif', flavour: 'concentrated', benchmark: 'NBM500', fm: 1, approach: 'Concentrated special situations (unitized fund, commitments and drawdowns)', min_investment: '10000000' },
  { code: 'NIOF', name: 'Northfield Income Opportunities Fund', kind: 'aif', flavour: 'credit', benchmark: 'NSTB', fm: 0, approach: 'Bonds and debt funds held for income (unitized fund, two unit classes)', min_investment: '10000000' },
];

const S = {
  FIN: 'Financials', IT: 'Information Technology', HC: 'Healthcare', STA: 'Consumer Staples', DIS: 'Consumer Discretionary',
  IND: 'Industrials', ENE: 'Energy and Utilities', MAT: 'Materials', TEL: 'Telecom and Media', RE: 'Real Estate',
};
export const SECTOR_GROUPS = {
  [S.FIN]: 'FINANCIAL', [S.IT]: 'GROWTH', [S.HC]: 'DEFENSIVE', [S.STA]: 'DEFENSIVE', [S.DIS]: 'CYCLICAL',
  [S.IND]: 'CYCLICAL', [S.ENE]: 'DEFENSIVE', [S.MAT]: 'CYCLICAL', [S.TEL]: 'GROWTH', [S.RE]: 'CYCLICAL',
};

// The first eight carry the corporate actions (see ROLES in masters.js) and are the whole equity universe of the
// tiny profile, so keep their order. [code, name, sector, market cap bucket]
export const EQUITIES = [
  ['MERIDIAN', 'Meridian Bank Ltd', S.FIN, 'Large'],
  ['TARANG', 'Tarang Software Ltd', S.IT, 'Large'],
  ['VINDHYA', 'Vindhya Power Grid Ltd', S.ENE, 'Large'],
  ['KAVERI', 'Kaveri Agro Foods Ltd', S.STA, 'Large'],
  ['TRIKUTA', 'Trikuta Heavy Electricals Ltd', S.IND, 'Large'],
  ['DHRUVA', 'Dhruva Petrochem Ltd', S.ENE, 'Large'],
  ['AROGYAM', 'Arogyam Lifesciences Ltd', S.HC, 'Large'],
  ['RATHIN', 'Rathin Motors Ltd', S.DIS, 'Large'],
  ['GIRNAR', 'Girnar Cement Works Ltd', S.MAT, 'Large'],
  ['TARANGA', 'Taranga Telecom Ltd', S.TEL, 'Large'],
  ['NILGIRI', 'Nilgiri Coastal Bank Ltd', S.FIN, 'Large'],
  ['QUILLON', 'Quillon Infotech Ltd', S.IT, 'Large'],
  ['MALNAD', 'Malnad Spices and Foods Ltd', S.STA, 'Large'],
  ['VAJRA', 'Vajra Engineering Works Ltd', S.IND, 'Large'],
  ['SUVARNA', 'Suvarnarekha Home Finance Ltd', S.FIN, 'Mid'],
  ['ZENITHRA', 'Zenithra Digital Services Ltd', S.IT, 'Mid'],
  ['HIMAVAT', 'Himavat Biologics Ltd', S.HC, 'Mid'],
  ['TULSIRAM', 'Tulsiram Beverages Ltd', S.STA, 'Mid'],
  ['GARUDA', 'Garuda Two Wheelers Ltd', S.DIS, 'Mid'],
  ['KONARK', 'Konark Bearings Ltd', S.IND, 'Mid'],
  ['SURYAKIRAN', 'Suryakiran Renewables Ltd', S.ENE, 'Mid'],
  ['LOHITYA', 'Lohitya Steel Tubes Ltd', S.MAT, 'Mid'],
  ['DHWANI', 'Dhwani Broadcast Network Ltd', S.TEL, 'Mid'],
  ['VASUNDHARA', 'Vasundhara Habitat Ltd', S.RE, 'Mid'],
  ['VARUNA', 'Varuna General Assurance Ltd', S.FIN, 'Mid'],
  ['SANJEEVAN', 'Sanjeevan Remedies Ltd', S.HC, 'Mid'],
  ['MAYURA', 'Mayura Retail Ventures Ltd', S.DIS, 'Mid'],
  ['SINDHU', 'Sindhu Logistics Ltd', S.IND, 'Mid'],
  ['PANCHGANGA', 'Panchganga Chemicals Ltd', S.MAT, 'Mid'],
  ['NARMADA', 'Narmada Gas Networks Ltd', S.ENE, 'Mid'],
  ['TRISHUL', 'Trishul Microcredit Ltd', S.FIN, 'Small'],
  ['BODHI', 'Bodhi Analytics Ltd', S.IT, 'Small'],
  ['PIXELKRAFT', 'Pixelkraft Systems Ltd', S.IT, 'Small'],
  ['MEDHAVI', 'Medhavi Diagnostics Ltd', S.HC, 'Small'],
  ['CALYX', 'Calyx Formulations Ltd', S.HC, 'Small'],
  ['SAHYADRI', 'Sahyadri Tea Estates Ltd', S.STA, 'Small'],
  ['NAVADHANYA', 'Navadhanya Consumer Ltd', S.STA, 'Small'],
  ['CHAKRA', 'Chakra Auto Components Ltd', S.DIS, 'Small'],
  ['INDIGOLEAF', 'Indigoleaf Apparels Ltd', S.DIS, 'Small'],
  ['ARAVALLI', 'Aravalli Infra Projects Ltd', S.IND, 'Small'],
  ['KANCHAN', 'Kanchan Alloys Ltd', S.MAT, 'Small'],
  ['DEVGIRI', 'Devgiri Paints Ltd', S.MAT, 'Small'],
  ['AKASHGANGA', 'Akashganga Broadband Ltd', S.TEL, 'Small'],
  ['AMARAVATI', 'Amaravati Township Developers Ltd', S.RE, 'Small'],
  ['KUTIR', 'Kutir Affordable Homes Ltd', S.RE, 'Small'],
];

// Extra equity-like instruments that exist in every profile.
export const SPECIAL_EQUITIES = {
  ipo: ['ORBITAL', 'Orbital Payments Ltd', S.FIN, 'Mid'],
  demerged: ['TRIKUTARE', 'Trikuta Renewable Energy Ltd', S.ENE, 'Mid'],
  unlisted: ['NIMBUSLT', 'Nimbus Ledger Technologies Pvt Ltd (unlisted)', S.FIN, 'Small'],
  // valued by the manager: a mark that moves once a quarter
  unlistedMarked: ['HALCYONBIO', 'Halcyon Bioprocess Pvt Ltd (unlisted)', S.HC, 'Small'],
  etf: ['NLC50ETF', 'Northfield Large Cap 50 ETF', null, null],
  gold: ['SWARNAETF', 'Swarna Gold ETF', null, null],
};

export const PENDING_SECURITIES = [
  ['YAMUNA', 'Yamuna Specialty Papers Ltd', S.MAT, 'Small'],
  ['KESARI', 'Kesari Hospitality Ltd', S.DIS, 'Small'],
  ['UDAYGIRI', 'Udaygiri Precision Tools Ltd', S.IND, 'Small'],
];

export const FUND_HOUSES = [{ code: 'PEEPAL', name: 'Peepal Tree Mutual Fund' }, { code: 'SAFFRON', name: 'Saffron Peak Mutual Fund' }];
// [code, name, subtype, option, house, drift, vol, beta, start NAV]
export const FUNDS = [
  ['PTLCG', 'Peepal Tree Large Cap Fund - Growth', 'MF_EQ_OPEN', 'growth', 0, 0.115, 0.05, 0.95, 68.4],
  ['PTDBG', 'Peepal Tree Corporate Bond Fund - Growth', 'MF_DEBT_OPEN', 'growth', 0, 0.074, 0.012, 0.02, 31.2],
  ['SPFXP', 'Saffron Peak Flexicap Fund - Payout', 'MF_EQ_OPEN', 'payout', 1, 0.12, 0.06, 1.02, 24.6],
  ['PTLQG', 'Peepal Tree Liquid Fund - Growth', 'MF_LIQUID', 'growth', 0, 0.066, 0.001, 0, 2840.5],
  ['SPBAG', 'Saffron Peak Balanced Advantage Fund - Growth', 'MF_HYB_OPEN', 'growth', 1, 0.095, 0.035, 0.6, 41.9],
  ['PTMCG', 'Peepal Tree Midcap Opportunities Fund - Growth', 'MF_EQ_OPEN', 'growth', 0, 0.14, 0.08, 1.15, 112.3],
  ['SPSDP', 'Saffron Peak Short Duration Fund - Payout', 'MF_DEBT_OPEN', 'payout', 1, 0.07, 0.01, 0.01, 12.8],
  ['SPOLG', 'Saffron Peak Overnight Liquid Fund - Growth', 'MF_LIQUID', 'growth', 1, 0.062, 0.0008, 0, 1210.7],
];

// role: 'matured' (maturity falls inside the history), 'maturing' (within 30 days after the as-of date), else years to maturity.
// [code, name, subtype, issuer code, issuer name, issuer kind, coupon, role or years, rating]
export const BONDS = [
  ['TRIK840', 'Trikuta Heavy Electricals 8.40% NCD', 'BOND_CORP', 'TRIKUTA', 'Trikuta Heavy Electricals Ltd', 'company', 8.4, 'matured', 'AA+'],
  ['VIND785', 'Vindhya Power Grid 7.85% NCD', 'BOND_CORP', 'VINDHYA', 'Vindhya Power Grid Ltd', 'company', 7.85, 'maturing', 'AAA'],
  ['MERD810', 'Meridian Bank 8.10% Tier II Bond', 'BOND_CORP', 'MERIDIAN', 'Meridian Bank Ltd', 'bank', 8.1, 4, 'AA+'],
  ['GS710', 'Government Security 7.10% (10 year)', 'BOND_GSEC', 'GOVT', 'Central Government', 'government', 7.1, 8, 'SOV'],
  ['GS680', 'Government Security 6.80% (5 year)', 'BOND_GSEC', 'GOVT', 'Central Government', 'government', 6.8, 3, 'SOV'],
  ['SETU735', 'Setu Infrastructure Finance 7.35% Tax-Free Bond', 'BOND_TAXFREE', 'SETU', 'Setu Infrastructure Finance Ltd', 'company', 7.35, 6, 'AAA'],
];
// [code, name, subtype, issuer code, rate]
export const DEPOSITS = [
  ['FDMERD725', 'Meridian Bank Fixed Deposit 7.25%', 'FD_BANK', 'MERIDIAN', 7.25],
  ['FDNILG760', 'Nilgiri Coastal Bank Fixed Deposit 7.60%', 'FD_BANK', 'NILGIRI', 7.6],
  ['FDSUVR800', 'Suvarnarekha Home Finance Deposit 8.00%', 'FD_CORP', 'SUVARNA', 8.0],
];
export const TBILLS = [
  ['TB091', '91-Day Treasury Bill'],
  ['TB364', '364-Day Treasury Bill'],
];
export const RATING_AGENCY = { code: 'NSTAR', name: 'Northstar Ratings' };
export const RATING_GRADES = ['SOV', 'AAA', 'AA+', 'AA', 'AA-', 'A+', 'A', 'BBB'];

export const DIMENSIONS = [
  { code: 'MCAP', name: 'Market capitalisation', values: [['LARGE', 'Large cap'], ['MID', 'Mid cap'], ['SMALL', 'Small cap']] },
  { code: 'SECGRP', name: 'Sector group', values: [['FINANCIAL', 'Financial'], ['GROWTH', 'Growth'], ['DEFENSIVE', 'Defensive'], ['CYCLICAL', 'Cyclical']] },
  { code: 'LISTING', name: 'Listing status', values: [['LISTED', 'Listed'], ['UNLISTED', 'Unlisted'], ['SUSPENDED', 'Suspended from trading']] },
];

// Fixed-date holidays (exchange-wide) plus a few floating ones as month-day pairs; weekends and the as-of date are dropped.
export const HOLIDAYS = [
  ['01-26', 'Republic Day'], ['05-01', 'Labour Day'], ['08-15', 'Independence Day'], ['10-02', 'Gandhi Jayanti'], ['12-25', 'Christmas'],
  ['03-14', 'Spring festival holiday'], ['04-14', 'Regional new year holiday'], ['09-05', 'Monsoon festival holiday'], ['11-04', 'Festival of lights holiday'],
];

export const NOTE_TEXTS = [
  'Client prefers quarterly review calls on the first Saturday after quarter end.',
  'Asked for capital gains statement to be shared with the family accountant every July.',
  'Wants no further exposure to real estate developers. Add to the no-buy list after the compliance review.',
  'Daughter turning 18 next year: discuss adding her as a joint holder.',
  'Requested a lower cash balance; comfortable being fully invested.',
  'Planning a withdrawal of about 40 lakh next quarter for a property purchase.',
  'KYC documents to be refreshed: address proof on file is more than three years old.',
  'Happy with performance, may add a further 1 crore after bonus season.',
  'Prefers e-mail for all statements; do not send physical copies.',
  'Discussed the performance fee structure; shared the worked example from the fee schedule.',
  'Nominee details changed after marriage. Form received, pending upload.',
  'Board resolution for the authorised signatory change expected next month.',
];
export const TASK_TEXTS = [
  ['Collect refreshed KYC documents', 'Address proof and latest photograph'],
  ['Send the quarterly review pack', 'Holdings, performance with benchmark, capital gains'],
  ['Follow up on the overdue drawdown payment', 'Second reminder sent; call the family office'],
  ['Confirm bank mandate change', 'New default bank account to be verified with a cancelled cheque'],
  ['Review concentration breach', 'Top holding above the 10% limit after the rally'],
  ['Explain the custodian holdings break', 'Quantity differs after the bonus issue'],
  ['Schedule the annual review meeting', null],
  ['Check missing prices before the month-end run', 'Two securities have had no price for over a week'],
  ['Prepare the fee invoice clarification', 'Client asked how the average daily value was worked out'],
  ['Upload the signed fee schedule', null],
];

// Appended to the note of a related-party entry.
export const ROLES_NOTE = 'Purchases need the sign-off of the investment committee.';
