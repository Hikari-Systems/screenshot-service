/** Tests are TypeScript; ts-jest compiles them (and the lib modules they import). */
module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.ts'],
  transform: { '^.+\\.ts$': 'ts-jest' },
};
