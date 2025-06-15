import { Router } from "express";
import parentRemindersRoutes from "./parent-reminders.js";
import inactiveUsersRoutes from "./inactive-users.js";

const router = Router({ mergeParams: true });

// Test routes - only for development and testing
router.use("/parent-reminders", parentRemindersRoutes);
router.use("/inactive-users", inactiveUsersRoutes);

export default router;
