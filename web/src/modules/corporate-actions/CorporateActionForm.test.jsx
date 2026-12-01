import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { Providers, mockFetch } from '../../test/helpers.jsx';
import { CorporateActionForm } from './CorporateActionForm.jsx';

const SECURITIES = [{ id: 4, label: 'Cobalt Foods' }, { id: 9, label: 'Fjord Holdings' }];
const routes = (extra = {}) => ({
  'GET /api/securities': (url) => {
    const q = (new URL(url, 'http://test').searchParams.get('q') || '').toLowerCase();
    return SECURITIES.filter((s) => s.label.toLowerCase().includes(q));
  },
  ...extra,
});

function renderForm(route = '/corporate-actions/new') {
  return render(
    <Providers route={route}>
      <Routes>
        <Route path="/corporate-actions/new" element={<CorporateActionForm />} />
        <Route path="/corporate-actions/:id/edit" element={<CorporateActionForm />} />
        <Route path="/corporate-actions/:id" element={<p>Corporate action page</p>} />
      </Routes>
    </Providers>,
  );
}

const field = (text) => screen.queryByLabelText(new RegExp(`^${text}`));
const explanation = () => screen.getByRole('note', { name: 'What will happen' });

afterEach(() => vi.unstubAllGlobals());

describe('CorporateActionForm', () => {
  it('shows only the security and the kind until a kind is chosen', () => {
    mockFetch(routes());
    renderForm();
    expect(field('Security')).toBeInTheDocument();
    expect(field('Kind')).toBeInTheDocument();
    expect(field('Ex-date')).not.toBeInTheDocument();
    expect(screen.getByText('Choose a kind to see the fields it needs.')).toBeInTheDocument();
    expect(screen.queryByRole('note')).not.toBeInTheDocument();
  });

  it('shows the fields of the chosen kind and explains what will happen as they are filled in', async () => {
    const user = userEvent.setup();
    mockFetch(routes());
    renderForm();

    await user.selectOptions(field('Kind'), 'Bonus issue');
    for (const shown of ['Ex-date', 'Record date', 'Effective date', 'Bonus shares', 'For every shares held', 'Fractions of a share']) expect(field(shown)).toBeInTheDocument();
    for (const hidden of ['Dividend per share', 'Payment date', 'Tax deducted at source', 'New security', 'Cash per whole share']) expect(field(hidden)).not.toBeInTheDocument();
    expect(explanation()).toHaveTextContent('Enter the ratio to see what each holder receives.');

    await user.type(field('Bonus shares'), '1');
    await user.type(field('For every shares held'), '2');
    expect(explanation()).toHaveTextContent(
      'Each holder receives 1 bonus share for every 2 held. Cost of the original shares is unchanged; bonus shares come in at zero cost and keep the acquisition date of the shares they were issued on. Fractions of a share are dropped.');

    await user.selectOptions(field('Fractions of a share'), 'Paid in cash');
    expect(field('Cash per whole share')).toBeInTheDocument();
    await user.type(field('Cash per whole share'), '130');
    expect(explanation()).toHaveTextContent('Fractions of a share are paid in cash at 130.00 a share.');

    await user.selectOptions(field('Kind'), 'Cash dividend');
    for (const shown of ['Ex-date', 'Payment date', 'Dividend per share', 'Tax deducted at source']) expect(field(shown)).toBeInTheDocument();
    for (const hidden of ['Bonus shares', 'Effective date', 'Fractions of a share', 'Cash per whole share']) expect(field(hidden)).not.toBeInTheDocument();
    expect(screen.getByLabelText('The rate is a percent of face value')).not.toBeChecked();
    await user.type(field('Dividend per share'), '2.5');
    expect(explanation()).toHaveTextContent('Each holder receives 2.50 a share on the shares held at the close of the day before the ex-date.');

    await user.selectOptions(field('Kind'), 'Demerger (spin-off)');
    for (const shown of ['New security', 'New shares received', 'Cost moved to the new security']) expect(field(shown)).toBeInTheDocument();
    expect(field('Dividend per share')).not.toBeInTheDocument();

    await user.selectOptions(field('Kind'), 'Name change');
    for (const shown of ['Effective date', 'New name', 'New code', 'New ISIN']) expect(field(shown)).toBeInTheDocument();
    expect(field('Ex-date')).not.toBeInTheDocument();
  });

  it('checks required fields before sending', async () => {
    const user = userEvent.setup();
    const fetchMock = mockFetch(routes());
    renderForm();
    await user.selectOptions(field('Kind'), 'Bonus issue');
    await user.click(screen.getByRole('button', { name: 'Save corporate action' }));
    expect((await screen.findByText('The corporate action was not saved.')).closest('[role="alert"]')).toHaveTextContent('Fill in the fields marked below.');
    expect(screen.getAllByText('Required').length).toBe(3); // security and both sides of the ratio
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it('saves only the fields of the kind and opens the corporate action', async () => {
    const user = userEvent.setup();
    let sent = null;
    mockFetch(routes({
      'POST /api/corporate-actions': (url, init) => {
        sent = JSON.parse(init.body);
        return [201, { id: 31, ...sent, status: 'draft', approval_status: 'pending' }];
      },
    }));
    renderForm();
    await user.type(screen.getByRole('combobox', { name: /^Security/ }), 'cob');
    await user.click(await screen.findByRole('option', { name: 'Cobalt Foods' }));
    await user.selectOptions(field('Kind'), 'Cash dividend');
    await user.type(field('Dividend per share'), '2.5');
    await user.type(field('Tax deducted at source'), '10');
    await user.type(field('Ex-date'), '2025-01-15');
    await user.type(field('Payment date'), '2025-01-31');
    await user.click(screen.getByRole('button', { name: 'Save corporate action' }));

    expect(await screen.findByText('Corporate action page')).toBeInTheDocument();
    expect(screen.getByText('Corporate action saved')).toBeInTheDocument();
    expect(sent).toMatchObject({
      security_id: 4, kind: 'dividend', ex_date: '2025-01-15', payment_date: '2025-01-31', rate: '2.5', tds_rate: '10', rate_is_percent: false, taxable: true,
      ratio_old: null, ratio_new: null, new_security_id: null, effective_date: null, fraction_rate: null, payload: {},
    });
  });

  it('shows what the server rejects against the field', async () => {
    const user = userEvent.setup();
    mockFetch(routes({
      'GET /api/corporate-actions/31/full': { id: 31, kind: 'dividend', security_id: 4, security_name: 'Cobalt Foods', ex_date: '2025-01-15', rate: '2.500000', taxable: true, status: 'draft', approval_status: 'pending', payload: {}, updated_at: 'x' },
      'PUT /api/corporate-actions/31': [400, { error: { code: 'validation', message: 'Some fields are not valid', details: [{ path: 'rate', message: 'Must be greater than zero' }] } }],
    }));
    renderForm('/corporate-actions/31/edit');
    expect(await screen.findByDisplayValue('2.5')).toBeInTheDocument();
    expect(field('Kind')).toHaveValue('dividend');
    await user.click(screen.getByRole('button', { name: 'Save corporate action' }));
    expect(await screen.findByText('Must be greater than zero')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('The corporate action was not saved.').closest('[role="alert"]')).toHaveTextContent('Some fields are not valid'));
  });
});
