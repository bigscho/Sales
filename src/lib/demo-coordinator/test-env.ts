// Imported FIRST by security.test.ts (CJS require order) so @/lib/auth captures
// this SESSION_SECRET at module load — letting the test prove a sidebar JWT
// never verifies as a session cookie against the real raw-key verifier.
export const TEST_SESSION_SECRET = "unit-test-session-secret-0123456789abcdef";
process.env.SESSION_SECRET = TEST_SESSION_SECRET;
