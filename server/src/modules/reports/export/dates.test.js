import { describe, expect, it } from 'vitest';
import { formatDatesInText } from '../format.js';
import { renderCsv } from './csv.js';

describe('dates in export text', () => {
  it('formats bare ISO dates inside a sentence', () => {
    expect(formatDatesInText('2026-04-01 to 2026-06-30')).toBe('1 Apr 2026 to 30 Jun 2026');
    expect(formatDatesInText('As of 2026-12-04')).toBe('As of 4 Dec 2026');
  });
  it('leaves codes, numbers and non-strings alone', () => {
    expect(formatDatesInText('INV/2026-27/0051')).toBe('INV/2026-27/0051');
    expect(formatDatesInText('file_2026-04-01.csv')).toBe('file_2026-04-01.csv');
    expect(formatDatesInText(null)).toBe(null);
  });
});

describe('CSV export header', () => {
  it('prints the period and section titles with readable dates', () => {
    const csv = String(renderCsv({
      title: 'Income', subtitle: '2026-04-01 to 2026-06-30',
      sections: [{ title: 'Received 2026-05-15', columns: [{ key: 'a', label: 'A', type: 'text' }], rows: [{ a: 'x' }], totals: null }],
    }));
    expect(csv).toContain('1 Apr 2026 to 30 Jun 2026');
    expect(csv).toContain('Received 15 May 2026');
    expect(csv).not.toContain('2026-04-01');
  });
});
