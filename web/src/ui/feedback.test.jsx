import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../lib/api.js';
import { Button, IconButton } from './Button.jsx';
import { ErrorState, NoAccess, ProgressBar, STATUS_TONES, statusTone } from './feedback.jsx';
import { Field } from './Field.jsx';
import { TextInput } from './inputs.jsx';
import { MetricCard } from './layout.jsx';

// Every value of a status check constraint in server/migrations (and the few the routes
// compute). A status the server can send must map to a tone on purpose, not fall to neutral
// by accident: when a migration adds one, add it here and to STATUS_TONES.
const SERVER_STATUSES = {
  positive: ['active', 'approved', 'posted', 'done', 'published', 'completed', 'applied', 'paid', 'filled', 'resolved', 'open', 'allotted', 'filed', 'valid', 'matched', 'orders_created'],
  warning: ['pending', 'draft', 'pending_approval', 'part_filled', 'paused', 'declared', 'entered', 'uploaded'],
  negative: ['rejected', 'failed', 'error', 'blocked', 'expired'],
  neutral: ['closed', 'cancelled', 'reversed', 'superseded', 'skipped', 'suspended', 'deleted', 'discarded', 'explained'],
  info: ['running', 'sent', 'verified', 'validated', 'acknowledged', 'allocated', 'reviewed', 'posting'],
};

describe('status tones', () => {
  it('maps every status the server uses to a deliberate tone', () => {
    for (const [tone, statuses] of Object.entries(SERVER_STATUSES)) {
      for (const status of statuses) {
        expect(STATUS_TONES, `"${status}" is not in STATUS_TONES`).toHaveProperty(status);
        expect(statusTone(status), status).toBe(tone);
      }
    }
    expect(statusTone('Part filled')).toBe('warning');
    expect(statusTone('something-new')).toBe('neutral');
  });
});

describe('ErrorState and NoAccess', () => {
  it('draws a 403 as "no access": the reason, no retry, not an alert', () => {
    const retry = vi.fn();
    render(<ErrorState error={new ApiError(403, 'forbidden', 'This covers every client, and your access is limited to some of them')} onRetry={retry} />);
    expect(screen.getByText('You do not have access to this')).toBeInTheDocument();
    expect(screen.getByText(/This covers every client, and your access is limited to some of them\. Ask an administrator if you need it\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('offers no retry for a record that is not there, and one for a failure', () => {
    const { unmount } = render(<ErrorState error={new ApiError(404, 'not_found', 'Fund not found')} onRetry={() => {}} />);
    expect(screen.getByText('Fund not found')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    unmount();
    render(<ErrorState error={new ApiError(500, 'internal', 'Something went wrong')} onRetry={() => {}} />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('does not ask for an administrator twice', () => {
    render(<NoAccess reason="Your role does not allow this action. Ask an administrator for access." />);
    expect(screen.getByText('Your role does not allow this action. Ask an administrator for access.')).toBeInTheDocument();
  });
});

describe('buttons the user may not use', () => {
  it('stay focusable, say why, and do nothing', async () => {
    const onClick = vi.fn();
    render(
      <MemoryRouter>
        <Button onClick={onClick} disabledReason="Only operations and administrators can do this.">Run day</Button>
        <IconButton icon={() => null} label="Delete file" onClick={onClick} disabledReason="Only administrators can do this." />
      </MemoryRouter>,
    );
    const run = screen.getByRole('button', { name: 'Run day' });
    expect(run).toHaveAttribute('aria-disabled', 'true');
    expect(run).not.toBeDisabled();
    await userEvent.click(run);
    await userEvent.click(screen.getByRole('button', { name: 'Delete file' }));
    expect(onClick).not.toHaveBeenCalled();
    run.focus();
    expect(run).toHaveFocus();
    await userEvent.hover(run);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Only operations and administrators can do this.');
  });
});

describe('small additions', () => {
  it('ProgressBar takes an aria-label when it has no label to show', () => {
    render(<ProgressBar value={30} aria-label="Equity: 30% of the portfolio" />);
    expect(screen.getByRole('progressbar', { name: 'Equity: 30% of the portfolio' })).toHaveAttribute('aria-valuenow', '30');
  });

  it('Field shows a help tip beside the label and describes the control with it', async () => {
    render(
      <Field label="Day basis" helpTip="Actual uses 366 days in a leap year.">
        <TextInput value="" onChange={() => {}} />
      </Field>,
    );
    const tip = screen.getByRole('button', { name: 'About day basis' });
    expect(tip.closest('.wc-field__labelrow')).not.toBeNull();
    expect(screen.getByLabelText('Day basis')).toHaveAccessibleDescription('Actual uses 366 days in a leap year.');
    await userEvent.hover(tip);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Actual uses 366 days in a leap year.');
  });

  it('MetricCard colours its value by tone', () => {
    render(
      <dl>
        <MetricCard label="Open breaches" value="3" tone="negative" />
        <MetricCard label="Plain" value="7" />
      </dl>,
    );
    expect(screen.getByText('3')).toHaveClass('wc-metric__value--negative');
    expect(screen.getByText('7').className).not.toMatch(/wc-metric__value--/);
  });
});
