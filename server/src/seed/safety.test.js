import { describe, expect, it } from 'vitest';
import { DEMO_PASSWORD, SeedRefused, checkSeedSafety, runSeed } from './index.js';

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

  it('runSeed stops before touching the database when production is not allowed', async () => {
    await expect(runSeed({ production: true, reset: true, log: () => {} })).rejects.toBeInstanceOf(SeedRefused);
  });
});
