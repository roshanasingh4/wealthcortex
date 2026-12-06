import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Providers } from '../../test/helpers.jsx';
import { ReportResult } from './ReportResult.jsx';

describe('ReportResult', () => {
  it('shows the dates in the subtitle and section titles readably', () => {
    const result = {
      title: 'Attribution', subtitle: '2026-04-01 to 2026-12-04', row_count: 0,
      sections: [{ title: 'Holdings on 2026-12-04', columns: [{ key: 'name', label: 'Name', type: 'text' }], rows: [] }],
    };
    render(
      <Providers>
        <ReportResult result={result} />
      </Providers>,
    );
    expect(screen.getByText('1 Apr 2026 to 4 Dec 2026')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Holdings on 4 Dec 2026' })).toBeInTheDocument();
  });
});
