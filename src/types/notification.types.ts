/**
 * NotificationType — Notifier.notifyType is a String in schema, not an enum.
 * These are the known notification type values used across the app.
 */
const NotificationType = {
  all_user: "all_user",
  all_users: "all_users",
  individual: "individual",
  group: "group",
  course: "course",
} as const;

export { NotificationType };
export type NotificationType = typeof NotificationType[keyof typeof NotificationType];

// Create a union type that includes all types from the Prisma schema plus any custom types
export type ExtendedNotificationType = NotificationType;

// Helper function to ensure notification type compatibility
export function validateNotificationType(type: string): NotificationType {
  // Check if the type is already a valid NotificationType 
  if (Object.values(NotificationType).includes(type as NotificationType)) {
    return type as NotificationType;
  }

  // If not, return a default safe value
  console.warn(`Warning: "${type}" is not a valid NotificationType, using "all_user" as fallback`);
  return NotificationType.all_user;
}
