import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes, useLocation } from 'react-router-dom';
import { ThemeProvider } from '../lib/theme.jsx';
import { Providers, mockFetch } from '../test/helpers.jsx';
import { CommandMenuProvider, fuzzyScore, useCommandMenu } from './CommandMenu.jsx';

function Where() {
  const { pathname } = useLocation();
  return <p data-testid="where">{pathname}</p>;
}

function Opener() {
  const command = useCommandMenu();
  return (
    <button type="button" onClick={() => command.setOpen(true)}>
      Open search
    </button>
  );
}

function setup() {
  mockFetch({
    'GET /api/meta/resources': { resources: [{ name: 'brokers', label: 'Broker', labelPlural: 'Brokers', group: 'Reference', fields: [] }] },
    'GET /api/clients/search': [{ kind: 'account', id: 4, name: 'Sharma Growth', code: 'AC004', status: 'active' }],
    'GET /api/securities/search': [],
  });
  render(
    <Providers route="/somewhere">
      <ThemeProvider>
        <CommandMenuProvider>
          <Opener />
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </CommandMenuProvider>
      </ThemeProvider>
    </Providers>,
  );
  return userEvent.setup();
}

describe('CommandMenu keyboard', () => {
  it('opens with the shortcut, with focus in the search box, and Escape returns focus to where it was', async () => {
    const user = setup();
    const opener = screen.getByRole('button', { name: 'Open search' });
    opener.focus();
    await user.keyboard('{Control>}k{/Control}');
    const dialog = screen.getByRole('dialog', { name: 'Command menu' });
    const input = within(dialog).getByRole('combobox');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(within(dialog).getByRole('listbox', { name: 'Results' })).toBeInTheDocument();
    // The footer spells out the keys.
    expect(within(dialog).getByText('to move')).toBeInTheDocument();
    expect(within(dialog).getByText('actions only')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('moves the active option with the arrows (wrapping) while focus stays in the input, and Enter opens it', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: 'Open search' }));
    const input = screen.getByRole('combobox');
    const options = () => screen.getAllByRole('option');
    await screen.findAllByRole('option');
    expect(options()[0]).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', options()[0].id);

    await user.keyboard('{ArrowDown}');
    expect(options()[1]).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', options()[1].id);
    expect(input).toHaveFocus();
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(options()[options().length - 1]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Home}');
    expect(options()[0]).toHaveAttribute('aria-selected', 'true');

    // The first action is "New transaction".
    expect(options()[0]).toHaveTextContent('New transaction');
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/transactions/new');
  });

  it('narrows to actions with a leading ">" and says so; nothing found is a clear empty state', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: 'Open search' }));
    await screen.findAllByRole('option');
    expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toContain('Pages');
    await user.keyboard('>');
    expect(screen.getByText('Actions only')).toBeInTheDocument();
    expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(['Actions']);

    await user.keyboard('imp');
    expect(screen.getAllByRole('option')[0]).toHaveTextContent('Import data');

    await user.keyboard('{Backspace}{Backspace}{Backspace}zzzz');
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('No action matches "zzzz"');
    expect(screen.getByRole('status')).toHaveTextContent('Remove the >');
  });

  it('lists the newer pages and the account security page', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: 'Open search' }));
    const input = screen.getByRole('combobox');
    const first = async (text) => {
      await user.clear(input);
      await user.type(input, text);
      return screen.getAllByRole('option')[0];
    };
    expect(await first('feed setup')).toHaveTextContent('Feed setup');
    expect(await first('feed history')).toHaveTextContent('Feed history');
    expect(await first('feeds')).toHaveTextContent('Feeds');
    expect(await first('parallel')).toHaveTextContent('Parallel run');
    expect(await first('regulatory formats')).toHaveTextContent('Regulatory formats');
    expect(await first('filing register')).toHaveTextContent('Filing register');
    expect(await first('account security')).toHaveTextContent('Account security');
    expect(await first('two-step')).toHaveTextContent('Account security');
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('where')).toHaveTextContent('/account/security');
  });

  it('keeps Tab inside the menu', async () => {
    const user = setup();
    await user.click(screen.getByRole('button', { name: 'Open search' }));
    const dialog = screen.getByRole('dialog', { name: 'Command menu' });
    for (let i = 0; i < 4; i += 1) {
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it('ranks a match at the start above one inside a word above scattered letters', () => {
    expect(fuzzyScore('Transactions', 'tra')).toBeGreaterThan(fuzzyScore('New transaction', 'tra'));
    expect(fuzzyScore('New transaction', 'tra')).toBeGreaterThan(fuzzyScore('Portfolio returns', 'tra'));
    expect(fuzzyScore('Holdings', 'xyz')).toBe(0);
  });
});
