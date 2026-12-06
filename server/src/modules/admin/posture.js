// A read-only summary of the firm's security settings, for the administrator's screens.
// Nothing here returns a secret: only whether things are set, and counts.

import { requireRole } from '../../auth.js';
import { config } from '../../config.js';
import { one } from '../../db.js';
import { asyncHandler } from '../../http.js';
import { requiredRoles } from '../../lib/mfa.js';
import { getParam } from '../../lib/params.js';
import { secondApprovalRequired } from '../../lib/secondApproval.js';

/**
 * @returns {
 *   production, second_approval_required, mfa_required_roles: [role], sso_configured,
 *   password_sign_in_allowed (for users who are not administrators; administrators always may),
 *   data_key_present (false = the built-in development key is in use),
 *   active_users, users_without_mfa, admins_without_mfa (active users with no two-step sign-in set up)
 * }
 */
export async function securityPosture(db, cfg = config) {
  const sso = !!cfg.oidc?.enabled;
  const users = await one(db, `
    select count(*)::int as active,
      count(*) filter (where m.enabled_at is null)::int as without_mfa,
      count(*) filter (where m.enabled_at is null and 'admin' = any(u.roles))::int as admins_without_mfa
    from app_user u left join user_mfa m on m.user_id = u.id where u.active`);
  return {
    production: !!cfg.isProduction,
    second_approval_required: await secondApprovalRequired(db),
    mfa_required_roles: await requiredRoles(db),
    sso_configured: sso,
    password_sign_in_allowed: !sso || (await getParam(db, 'sso_password_sign_in', true)) !== false,
    data_key_present: !cfg.usingDevDataKey,
    active_users: users.active,
    users_without_mfa: users.without_mfa,
    admins_without_mfa: users.admins_without_mfa,
  };
}

export function registerPostureRoutes(router) {
  router.get('/admin/security-posture', requireRole('admin'), asyncHandler(async (req, res) => {
    res.json(await securityPosture(req.db));
  }));
}
