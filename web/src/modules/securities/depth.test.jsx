import { describe, expect, it } from 'vitest';
import { movedText } from './PriceEntry.jsx';
import { formerText, listingText } from './SecurityPage.jsx';
import { COMMON_FIELDS } from './families.js';

describe('security detail wording', () => {
  it('says since when a security has been suspended or delisted', () => {
    expect(listingText({ listing_status: 'suspended', listing_status_date: '2025-02-01' })).toBe('Trading suspended since 1 Feb 2025');
    expect(listingText({ listing_status: 'delisted', listing_status_date: null })).toBe('Delisted');
  });

  it('lists former identifiers with the last day each was used', () => {
    expect(formerText([
      { kind: 'code', value: 'OLDCODE', valid_until: '2025-02-28' },
      { kind: 'isin', value: 'INX000T01012', valid_until: '2025-02-28' },
    ])).toBe('OLDCODE (code, until 28 Feb 2025); INX000T01012 (ISIN, until 28 Feb 2025)');
    expect(formerText(undefined)).toBe('');
  });

  it('the form asks for listing status and settlement days', () => {
    for (const name of ['listing_status', 'listing_status_date', 'settlement_days']) expect(COMMON_FIELDS).toContain(name);
  });
});

describe('price entry', () => {
  it('words a price that moved a lot', () => {
    expect(movedText({ change_pct: '25.00', previous_close: '100.000000', previous_date: '2025-05-02' })).toBe('+25.00% (100.00 on 2 May 2025)');
    expect(movedText({ change_pct: '-20.80', previous_close: '125.000000', previous_date: '2025-05-05' })).toBe('-20.80% (125.00 on 5 May 2025)');
  });
});
