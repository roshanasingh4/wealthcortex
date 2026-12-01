// One password policy for creating a user, resetting a password and changing one's own.
import { config } from '../config.js';
import { badRequest } from '../http.js';

const COMMON = new Set([
  'password', 'password1', 'password12', 'password123', 'password1234', 'passw0rd', 'p@ssw0rd', 'p@ssword1', 'qwertyuiop', 'qwerty123', 'qwerty12345',
  '1234567890', '12345678910', '0123456789', '1q2w3e4r5t', 'iloveyou12', 'letmein123', 'welcome123', 'welcome1234', 'admin12345', 'administrator',
  'changeme123', 'change-me', 'wealthcortex', 'wealthcortex1', 'wealthcortex123', 'demo-password', 'demopassword',
]);

/** Minimum length for a user with these roles (administrators need longer passwords). */
export const minPasswordLength = (roles = []) => (roles.includes('admin') ? config.password.adminMinLength : config.password.minLength);

/**
 * Why a password is not acceptable for this user, or null when it is fine. `user` is { login, name, email, roles }.
 */
export function passwordProblem(password, user = {}) {
  if (typeof password !== 'string') return 'Required';
  const min = minPasswordLength(user.roles || []);
  if (password.length < min) return `Use at least ${min} characters`;
  // bcrypt only reads the first 72 bytes; anything longer would be silently cut.
  if (Buffer.byteLength(password, 'utf8') > 72) return 'Use at most 72 characters';
  const lower = password.toLowerCase();
  const login = String(user.login || '').toLowerCase();
  if (login && (lower === login || (login.length >= 4 && lower.includes(login)))) return 'Do not use the login name in the password';
  const email = String(user.email || '').toLowerCase();
  if (email && lower === email) return 'Do not use the email address as the password';
  if (COMMON.has(lower)) return 'This password is too common';
  if (new Set(password).size < 5) return 'Use more different characters';
  return null;
}

/** Throw a 400 on `path` when the password does not meet the policy. */
export function assertPassword(password, user, path = 'password') {
  const problem = passwordProblem(password, user);
  if (problem) throw badRequest(problem, [{ path, message: problem }]);
}
