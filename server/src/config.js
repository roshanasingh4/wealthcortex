const isTest = process.env.NODE_ENV === 'test' || !!process.env.VITEST;

export const config = {
  isTest,
  port: Number(process.env.PORT || 4000),
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret-change-me',
  jwtTtl: process.env.JWT_TTL || '12h',
  bcryptRounds: isTest ? 4 : 10,
  db: {
    host: process.env.PGHOST || 'localhost',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || process.env.USER,
    password: process.env.PGPASSWORD || undefined,
    database: isTest
      ? process.env.WC_TEST_DB || 'wealthcortex_test'
      : process.env.PGDATABASE || 'wealthcortex',
  },
};
