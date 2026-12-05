// What an administrator can see and do about how another user signs in: their open sessions and their
// two-step sign-in. Registered by index.js. Every action here is audited and recorded as a security event.
import { requireRole, revokeTokens } from '../../auth.js';
import { one } from '../../db.js';
import { asyncHandler, notFound, rule } from '../../http.js';
import { audit } from '../../lib/audit.js';
import { mfaStatus, removeMfa } from '../../lib/mfa.js';
import { securityEvent } from '../../lib/security.js';
import { listSessions } from '../../lib/sessions.js';

const adminOnly = requireRole('admin');

export function registerUserSecurityRoutes(router) {
  const target = async (req) => {
    const user = await one(req.db, 'select id, login, roles from app_user where id = $1', [Number(req.params.id) || 0]);
    if (!user) throw notFound('User');
    return user;
  };

  router.get('/admin/users/:id/security', adminOnly, asyncHandler(async (req, res) => {
    const user = await target(req);
    res.json({ mfa: await mfaStatus(req.db, user), sessions: await listSessions(req.db, user.id) });
  }));

  // Sign a user out everywhere: every session ends and every token issued so far stops working.
  router.post('/admin/users/:id/revoke-sessions', adminOnly, asyncHandler(async (req, res) => {
    const user = await target(req);
    const open = (await listSessions(req.db, user.id)).length;
    await revokeTokens(req.db, user.id, 'revoked_by_admin');
    await audit(req.db, req.user, 'app_user', user.id, 'revoke_sessions', null, { sessions: open });
    securityEvent('sessions_revoked', { req, detail: { target_user_id: user.id, target_login: user.login, sessions: open } });
    res.json({ revoked: open });
  }));

  // For a user who lost their phone and their recovery codes. They sign in with the password alone afterwards
  // (and are made to set two-step sign-in up again when their role requires it).
  router.post('/admin/users/:id/mfa/reset', adminOnly, asyncHandler(async (req, res) => {
    const user = await target(req);
    // Your own second step is removed with your password and a code, so a borrowed session cannot strip it.
    if (user.id === req.user.id) throw rule('Turn off your own two-step sign-in from your security page, with your password and a code');
    const wasOn = await removeMfa(req.db, user.id);
    await revokeTokens(req.db, user.id, 'mfa_reset');
    await audit(req.db, req.user, 'app_user', user.id, 'reset_mfa', { mfa_enabled: wasOn }, { mfa_enabled: false });
    securityEvent('mfa_reset', { req, detail: { target_user_id: user.id, target_login: user.login, was_enabled: wasOn } });
    res.status(204).end();
  }));
}
