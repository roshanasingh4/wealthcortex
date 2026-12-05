// Helpers for tests of the actions that need a second approver. Not used by the application.

/**
 * Ask for an action as `maker` and approve it as `checker`. Returns the approval response (200, body
 * `{ request, result }`), or the maker's response when the request itself was refused (anything but 202).
 * A `reason` is added when the body has none.
 */
export async function askAndApprove(maker, checker, url, body = {}) {
  const asked = await maker.post(url, { reason: 'Agreed with the client', ...body });
  if (asked.status !== 202) return asked;
  return checker.post(`/api/action-requests/${asked.body.action_request.id}/approve`);
}
