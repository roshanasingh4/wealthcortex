import { describe, expect, it } from 'vitest';
import { passwordProblem } from '../lib/password.js';
import { DEMO_PASSWORD, SeedRefused, checkSeedSafety, demoPasswordProblem, runSeed } from './index.js';
import { DEMO_USERS } from './masters.js';

describe('seeding demo data safely', () => {
  it('refuses in production unless explicitly allowed', () => {
    expect(() => checkSeedSafety({ production: true, allowProduction: false, password: 'Quiet-Harbour-Lantern-71', passwordIsExplicit: true })).toThrow(SeedRefused);
  });

  it('in production needs a strong password that was set on purpose, never the demo default', () => {
    const base = { production: true, allowProduction: true };
    expect(() => checkSeedSafety({ ...base, password: DEMO_PASSWORD, passwordIsExplicit: false })).toThrow(/SEED_PASSWORD/);
    expect(() => checkSeedSafety({ ...base, password: DEMO_PASSWORD, passwordIsExplicit: true })).toThrow(/SEED_PASSWORD/);
    expect(() => checkSeedSafety({ ...base, password: 'short-one', passwordIsExplicit: true })).toThrow(/not strong enough/);
    expect(checkSeedSafety({ ...base, password: 'Quiet-Harbour-Lantern-71', passwordIsExplicit: true })[0]).toMatch(/PRODUCTION/);
  });

  it('warns about the well-known password outside production', () => {
    expect(checkSeedSafety({ production: false, allowProduction: false, password: DEMO_PASSWORD, passwordIsExplicit: false })[0]).toMatch(/well-known password/);
    expect(checkSeedSafety({ production: false, allowProduction: false, password: 'something-else-entirely', passwordIsExplicit: true })).toEqual([]);
  });

  it('gives every demo sign-in a password the application itself would accept', () => {
    // the default is long enough for the administrator (14 characters) and is not on the list of common passwords
    expect(DEMO_PASSWORD.length).toBeGreaterThanOrEqual(14);
    expect(demoPasswordProblem(DEMO_PASSWORD)).toBeNull();
    for (const [login, roles] of DEMO_USERS) expect(passwordProblem(DEMO_PASSWORD, { login, email: `${login}@example.com`, roles }), login).toBeNull();
    expect(DEMO_USERS.filter(([, roles]) => roles.includes('compliance')).map(([login]) => login)).toEqual(['compliance', 'compliance2']);
    // one password for all of them: the administrator's minimum applies, and no login name may be part of it
    const base = { production: false, allowProduction: false, passwordIsExplicit: true };
    expect(() => checkSeedSafety({ ...base, password: 'thirteen-char' })).toThrow(/SEED_PASSWORD is not strong enough.*"admin".*14 characters/);
    expect(() => checkSeedSafety({ ...base, password: 'compliance-desk-2031' })).toThrow(/"compliance".*login name/);
    expect(() => checkSeedSafety({ ...base, password: 'demo-password' })).toThrow(SeedRefused);
    expect(() => checkSeedSafety({ ...base, password: 'a'.repeat(80) })).toThrow(/72/);
  });

  it('runSeed refuses a password that breaks the policy before it touches the database', async () => {
    await expect(runSeed({ password: 'too-short-1', reset: true, log: () => {} })).rejects.toThrow(/not strong enough/);
  });

  it('runSeed stops before touching the database when production is not allowed', async () => {
    await expect(runSeed({ production: true, reset: true, log: () => {} })).rejects.toBeInstanceOf(SeedRefused);
  });
});
