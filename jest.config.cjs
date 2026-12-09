module.exports = {
  preset: 'ts-jest',
  setupFiles: ['<rootDir>/tests/setup.cjs'],
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.ts'],
  transform: { '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.test.json' }] },
  testTimeout: 20000,
  collectCoverageFrom: ['src/**/*.ts', '!src/scripts/**', '!src/server.ts', '!src/workers/main.ts'],
  coverageReporters: ['text', 'json-summary', 'lcov'],
};
