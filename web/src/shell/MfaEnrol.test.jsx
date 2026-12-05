import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Providers, mockFetch } from '../test/helpers.jsx';
import { MfaEnrol, RecoveryCodes, groupSecret } from './MfaEnrol.jsx';

const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const setup = { secret: SECRET, uri: `otpauth://totp/WealthCortex:ops?secret=${SECRET}&issuer=WealthCortex&algorithm=SHA1&digits=6&period=30`, issuer: 'WealthCortex', account: 'ops' };
const CODES = Array.from({ length: 10 }, (_, i) => `AAAA-BBBB-CCCC-DDD${i}`);
const bodies = (fetchMock, path) => fetchMock.mock.calls.filter(([url]) => String(url) === path).map(([, init]) => JSON.parse(init.body));

afterEach(() => vi.unstubAllGlobals());

describe('MfaEnrol', () => {
  it('asks for the password, shows the code to scan and the key to type, then the recovery codes', async () => {
    const fetchMock = mockFetch({
      'POST /api/auth/mfa/setup': (url, init) => (JSON.parse(init.body).password === 'right-password' ? setup : [400, { error: { code: 'validation', message: 'Password is incorrect', details: [{ path: 'password', message: 'Incorrect' }] } }]),
      'POST /api/auth/mfa/enable': (url, init) => (JSON.parse(init.body).code === '123456' ? { recovery_codes: CODES } : [400, { error: { code: 'validation', message: 'That code is not right. Check the time on your phone and enter the newest code', details: [{ path: 'code', message: 'Not the current code' }] } }]),
    });
    const onDone = vi.fn();
    render(<Providers><MfaEnrol login="ops" onDone={onDone} onCancel={() => {}} /></Providers>);

    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter your password.');
    await userEvent.type(screen.getByLabelText('Your password'), 'wrong-password');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That password is not right. Try again.');
    await userEvent.clear(screen.getByLabelText('Your password'));
    await userEvent.type(screen.getByLabelText('Your password'), 'right-password');
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));

    // the QR code, and the same secret as text for people who cannot scan
    const qr = await screen.findByRole('img', { name: 'QR code to scan with your authenticator app' });
    expect(qr.querySelector('path').getAttribute('d').length).toBeGreaterThan(500);
    expect(screen.getByText(groupSecret(SECRET))).toBeInTheDocument();
    expect(screen.getByText(/Account: ops\. Issuer: WealthCortex\./)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('Code from the app'), '000000');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That code is not right. Check the time on your phone and enter the newest code');
    await userEvent.type(screen.getByLabelText('Code from the app'), '123456');
    await userEvent.click(screen.getByRole('button', { name: 'Turn on two-step sign-in' }));

    const list = await screen.findByRole('list', { name: 'Recovery codes' });
    expect(list.querySelectorAll('li')).toHaveLength(10);
    expect(list).toHaveTextContent('AAAA-BBBB-CCCC-DDD0');
    // cannot be closed before the codes are saved
    const done = screen.getByRole('button', { name: 'Done' });
    expect(done).toBeDisabled();
    await userEvent.click(screen.getByLabelText('I have saved these codes somewhere safe'));
    await userEvent.click(done);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(bodies(fetchMock, '/api/auth/mfa/setup')).toEqual([{ password: 'wrong-password' }, { password: 'right-password' }]);
  });

  it('skips the password for someone made to set it up, and offers another try when the server fails', async () => {
    let fail = true;
    const fetchMock = mockFetch({ 'POST /api/auth/mfa/setup': () => (fail ? [500, { error: { code: 'internal', message: 'Something went wrong on the server' } }] : setup) });
    render(<Providers><MfaEnrol needsPassword={false} login="ops" onDone={() => {}} /></Providers>);
    expect(await screen.findByText('Something went wrong on the server')).toBeInTheDocument();
    expect(screen.queryByLabelText('Your password')).not.toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Code from the app')).toBeInTheDocument();
    await waitFor(() => expect(bodies(fetchMock, '/api/auth/mfa/setup')).toEqual([{}, {}]));
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });
});

describe('RecoveryCodes', () => {
  it('copies all the codes at once', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<Providers><RecoveryCodes codes={CODES} login="ops" onDone={() => {}} /></Providers>);
    await userEvent.click(screen.getByRole('button', { name: 'Copy the codes' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CODES.join('\n')));
    expect(screen.getByRole('button', { name: 'Download as a text file' })).toBeInTheDocument();
  });

  it('groups a secret in fours', () => {
    expect(groupSecret('ABCDEFGHIJ')).toBe('ABCD EFGH IJ');
    expect(groupSecret('')).toBe('');
  });
});
