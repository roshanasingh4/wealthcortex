// The password rule in words. The server is the judge (server/src/lib/password.js): forms
// only check that something was typed, send it, and show the server's field error. This
// file exists so that every form states the same rule before the user types.

const isAdmin = (roles) => Array.isArray(roles) && roles.includes('admin');

/** Minimum length the server asks of a user holding these roles. */
export const passwordMinLength = (roles) => (isAdmin(roles) ? 14 : 10);

/**
 * One line of help under a new-password input.
 *   passwordHint(user.roles)            // the user's own password
 *   passwordHint(values.roles, 'login') // "their login" when an administrator sets it
 */
export function passwordHint(roles, whose = 'your') {
  const length = isAdmin(roles) ? '14 characters (administrators need longer passwords)' : '10 characters (14 for administrators)';
  return `At least ${length}. It cannot contain ${whose} login or be a common password.`;
}
