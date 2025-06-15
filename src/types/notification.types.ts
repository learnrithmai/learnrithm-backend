import { NotificationType } from "@prisma/client";

// Export the Prisma notification type for use throughout the application
export { NotificationType };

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
