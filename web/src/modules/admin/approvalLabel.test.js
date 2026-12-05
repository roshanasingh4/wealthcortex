import { describe, expect, it } from 'vitest';
import { approvalLabel } from './approvalLabel.js';
import { formatDateTime } from '../../lib/format.js';

describe('approvalLabel', () => {
  it('shows a date inside a label the way the app shows dates', () => {
    expect(approvalLabel('Cash dividend, Northfield Industries, 2026-03-31')).toBe('Cash dividend, Northfield Industries, 31 Mar 2026');
    expect(approvalLabel('2026-01-05')).toBe('5 Jan 2026');
  });

  it('treats a timestamp at midnight as a date and never shows it raw', () => {
    expect(approvalLabel('dividend 2026-03-31T00:00:00.000Z #4')).toBe('dividend 31 Mar 2026 #4');
    expect(approvalLabel('2026-03-31T00:00:00Z')).toBe('31 Mar 2026');
    expect(approvalLabel('2026-03-31 00:00:00+00')).toBe('31 Mar 2026');
  });

  it('shows any other timestamp with its time', () => {
    expect(approvalLabel('Changed 2026-03-31T14:05:00.000Z')).toBe(`Changed ${formatDateTime('2026-03-31T14:05:00.000Z')}`);
  });

  it('leaves names, codes and things that only look like dates alone', () => {
    expect(approvalLabel('AC-001 - Growth Portfolio')).toBe('AC-001 - Growth Portfolio');
    expect(approvalLabel('Series 2026-13-40')).toBe('Series 2026-13-40');
    expect(approvalLabel(null)).toBe('');
    expect(approvalLabel('')).toBe('');
  });
});
