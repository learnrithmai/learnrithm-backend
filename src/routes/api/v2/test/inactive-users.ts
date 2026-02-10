import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import { Request, Response } from "express";
import logger from "@/utils/chalkLogger";

// Import the service functions we need
import { getInactiveUsers } from "@/services/scheduler/inactiveUserEmailService";

const router = Router({ mergeParams: true });

// Count inactive users who need re-engagement emails
router.get(
  "/count",
  asyncWrapper(async (_req: Request, res: Response) => {
    try {
      // Get first batch to see how many there are
      const inactiveUsers = await getInactiveUsers(100, 0);
      
      res.status(200).json({
        success: true,
        count: inactiveUsers.length,
        message: `Found ${inactiveUsers.length} inactive users eligible for re-engagement emails`
      });
    } catch (error: unknown) {
      const err = error as Error;
      logger.error(`Failed to count inactive users: ${err.message}`);
      res.status(500).json({
        success: false,
        message: "Failed to count inactive users",
        error: err.message
      });
    }
  })
);

// Process a batch of inactive users for re-engagement emails
router.post(
  "/process-batch",
  asyncWrapper(async (_req: Request, res: Response) => {
    try {
      const inactiveUsers = await getInactiveUsers(10, 0);
      
      res.status(200).json({
        success: true,
        processed: inactiveUsers.length,
        users: inactiveUsers.map(u => ({ id: u.id, email: u.email, name: u.name })),
        message: `Found ${inactiveUsers.length} inactive users to process`
      });
    } catch (error: unknown) {
      const err = error as Error;
      logger.error(`Failed to process inactive users batch: ${err.message}`);
      res.status(500).json({
        success: false,
        message: "Failed to process inactive users batch",
        error: err.message
      });
    }
  })
);

export default router;
