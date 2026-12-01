import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Field } from './Field.jsx';
import { RefPicker } from './RefPicker.jsx';
import { mockFetch } from '../test/helpers.jsx';

const BROKERS = [
  { id: 1, label: 'Northfield Broking' },
  { id: 2, label: 'Harbour Securities' },
  { id: 3, label: 'Northgate Capital' },
];

function routes() {
  return {
    'GET /api/brokers': (url) => {
      const q = (new URL(url, 'http://test').searchParams.get('q') || '').toLowerCase();
      return BROKERS.filter((b) => b.label.toLowerCase().includes(q));
    },
    'GET /api/brokers/2': { id: 2, code: 'HS', name: 'Harbour Securities' },
  };
}

function Harness({ initial = null, onChange }) {
  const [value, setValue] = useState(initial);
  return (
    <Field label="Broker">
      <RefPicker
        resource="brokers"
        value={value}
        onChange={(id, option) => {
          setValue(id);
          if (onChange) onChange(id, option);
        }}
      />
    </Field>
  );
}

afterEach(() => vi.unstubAllGlobals());

describe('RefPicker', () => {
  it('searches as the user types and selects with the mouse', async () => {
    const fetchMock = mockFetch(routes());
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByRole('combobox', { name: 'Broker' });

    await userEvent.type(input, 'north');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Northfield Broking', 'Northgate Capital']);
    const lastUrl = fetchMock.mock.calls.at(-1)[0];
    expect(lastUrl).toContain('lookup=1');
    expect(lastUrl).toContain('q=north');

    await userEvent.click(options[1]);
    expect(onChange).toHaveBeenCalledWith(3, { id: 3, label: 'Northgate Capital' });
    expect(input).toHaveValue('Northgate Capital');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('is keyboard navigable', async () => {
    mockFetch(routes());
    const onChange = vi.fn();
    render(<Harness onChange={onChange} />);
    const input = screen.getByRole('combobox', { name: 'Broker' });
    await userEvent.click(input);
    await screen.findAllByRole('option');
    await userEvent.keyboard('{ArrowDown}');
    expect(input).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1].id);
    await userEvent.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith(2, { id: 2, label: 'Harbour Securities' });
    expect(input).toHaveValue('Harbour Securities');
  });

  it('shows the label of an existing value and can be cleared', async () => {
    mockFetch(routes());
    const onChange = vi.fn();
    render(<Harness initial={2} onChange={onChange} />);
    const input = screen.getByRole('combobox', { name: 'Broker' });
    await waitFor(() => expect(input).toHaveValue('Harbour Securities'));
    await userEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(onChange).toHaveBeenCalledWith(null, null);
    expect(input).toHaveValue('');
  });

  it('says so when nothing matches', async () => {
    mockFetch(routes());
    render(<Harness />);
    await userEvent.type(screen.getByRole('combobox', { name: 'Broker' }), 'zzz');
    expect(await screen.findByText(/Nothing matches "zzz"/)).toBeInTheDocument();
  });
});
