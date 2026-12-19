/**
 * Admin suspension of a student account.
 *
 * Self-deletion and an admin suspension both set `archived: true`; the
 * suspension is told apart by its reason, which the admin dashboard stores as
 * "admin_disabled: <why>". Both lock the account out everywhere. Only the
 * wording differs: a suspended student is told to contact support instead of
 * being told the account was permanently deleted.
 */
export const ADMIN_DISABLED_PREFIX = "admin_disabled";
export const SUSPENDED_MESSAGE = "This account has been suspended. Contact support@learnrithm.com.";
export const SUSPENDED_CODE = "ACCOUNT_SUSPENDED";

export function isAdminSuspended(
  user: { archived?: boolean | null; archivedReason?: string | null } | null | undefined,
): boolean {
  return (
    !!user?.archived &&
    typeof user.archivedReason === "string" &&
    user.archivedReason.startsWith(ADMIN_DISABLED_PREFIX)
  );
}

/** The 403 body sent to a suspended account at sign-in / sign-up / refresh. */
export function suspendedBody() {
  return { error: SUSPENDED_MESSAGE, errorMsg: SUSPENDED_MESSAGE, code: SUSPENDED_CODE };
}

/**
 * The refusal for an archived account at a sign-in path, or null when the
 * account is active. Suspended accounts get the suspension wording; accounts
 * the student deleted keep the "permanently deleted" answer.
 */
export function archivedRefusal(
  user: { archived?: boolean | null; archivedReason?: string | null } | null | undefined,
): { status: number; body: Record<string, unknown> } | null {
  if (!user?.archived) return null;
  if (isAdminSuspended(user)) return { status: 403, body: suspendedBody() };
  return {
    status: 410,
    body: { error: "This account was permanently deleted.", code: "ACCOUNT_PERMANENTLY_DELETED" },
  };
}
