import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { ReverseDialog, reversalConsequence } from './ReverseDialog.jsx';
import { txn } from './testData.js';

describe('ReverseDialog', () => {
  it('states the consequence for cash and lots', () => {
    const text = reversalConsequence(txn());
    expect(text).toContain('A mirror entry is posted on 1 Dec 2026');
    expect(text).toContain("25,075.00 returns to the account's cash.");
    expect(text).toContain('The lots of Alpha Industries are rebuilt');
    expect(reversalConsequence(txn({ net_amount: '5000.0000', lot_action: 'none' }))).toContain("5,000.00 leaves the account's cash again.");
  });

  it('needs a reason before it reverses, then posts it', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    const fetchMock = mockFetch({ 'POST /api/transactions/41/reverse': { txn: txn({ status: 'reversed' }), reversal: txn({ id: 42 }) } });
    render(
      <Providers>
        <ReverseDialog txn={txn()} open onClose={() => {}} onDone={onDone} />
      </Providers>,
    );
    expect(screen.getByText('Reverse buy 41?')).toBeInTheDocument();
    expect(screen.getByText(/This cannot be undone/)).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Reverse transaction' });
    expect(confirm).toBeDisabled();
    await user.type(screen.getByLabelText(/^Reason/), '  Entered twice ');
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/api/transactions/41/reverse'));
    expect(JSON.parse(call[1].body)).toEqual({ reason: 'Entered twice' });
    expect(await screen.findByText('Transaction reversed')).toBeInTheDocument();
  });

  it('shows the server refusal and stays open', async () => {
    const user = userEvent.setup();
    const onDone = vi.fn();
    mockFetch({ 'POST /api/transactions/41/reverse': [422, { error: { code: 'business_rule', message: 'A later sale would exceed the holding without this transaction' } }] });
    render(
      <Providers>
        <ReverseDialog txn={txn()} open onClose={() => {}} onDone={onDone} />
      </Providers>,
    );
    await user.type(screen.getByLabelText(/^Reason/), 'Wrong account');
    await user.click(screen.getByRole('button', { name: 'Reverse transaction' }));
    expect(await screen.findByText('A later sale would exceed the holding without this transaction')).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });
});
