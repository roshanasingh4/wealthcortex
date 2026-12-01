import { describe, expect, it } from 'vitest';
import { loginPath, safeReturnPath } from './returnTo.js';

describe('safeReturnPath', () => {
  it('keeps paths inside the app, with their query and hash', () => {
    for (const path of ['/', '/clients', '/clients/accounts/4?tab=fees', '/r/brokers/12?return_to=%2Fclients', '/reports#latest', '/search?q=a%20b', '/securities/INE%2FZ1']) {
      expect(safeReturnPath(path)).toBe(path);
    }
  });

  it('refuses absolute and protocol-relative URLs', () => {
    for (const bad of ['https://example.com', 'http://example.com/clients', '//example.com', '///example.com', 'example.com', 'javascript:alert(1)', 'data:text/html,x', 'mailto:a@example.com', '']) {
      expect(safeReturnPath(bad)).toBe('/');
    }
  });

  it('refuses backslashes, which browsers read as slashes', () => {
    for (const bad of ['/\\example.com', '\\\\example.com', '/\\/example.com', '/clients\\..\\..', '\\/example.com']) {
      expect(safeReturnPath(bad)).toBe('/');
    }
  });

  it('refuses the same things behind percent-encoding, however many rounds', () => {
    for (const bad of ['/%2Fexample.com', '/%2F%2Fexample.com', '/%5Cexample.com', '/%255Cexample.com', '/%252Fexample.com', '/%25252Fexample.com', '%2F%2Fexample.com', '/%09/example.com', '/%0A/example.com', '/./%2Fexample.com']) {
      expect(safeReturnPath(bad)).toBe('/');
    }
  });

  it('refuses whitespace and control characters, and dot segments that climb to a host', () => {
    for (const bad of ['/\t/example.com', '/\n/example.com', ' /clients', '/.//example.com', '/..//example.com']) {
      expect(safeReturnPath(bad)).toBe('/');
    }
  });

  it('refuses things that are not paths at all, and the sign-in page itself', () => {
    expect(safeReturnPath(null)).toBe('/');
    expect(safeReturnPath(undefined, '/home')).toBe('/home');
    expect(safeReturnPath({})).toBe('/');
    expect(safeReturnPath('/login')).toBe('/');
    expect(safeReturnPath('/login?return_to=/x')).toBe('/');
    expect(safeReturnPath(`/${'a'.repeat(3000)}`)).toBe('/');
  });
});

describe('loginPath', () => {
  it('carries a safe path and drops anything else', () => {
    expect(loginPath('/clients/accounts/4?tab=fees')).toBe('/login?return_to=%2Fclients%2Faccounts%2F4%3Ftab%3Dfees');
    expect(loginPath('/')).toBe('/login');
    expect(loginPath('//example.com')).toBe('/login');
  });
});
