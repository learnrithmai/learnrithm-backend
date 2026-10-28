import { Router } from "express";
import { asyncWrapper } from "@/middleware/asyncWrapper";
import requireAdminKey from "@/middleware/requireAdminKey";
import { Request, Response } from "express";
import {
  getInactiveUsers,
  processInactiveUserBatch,
  processAllInactiveUsers
} from "@/services/scheduler/inactiveUserEmailService";

const router = Router();

/**
 * SECURITY (dd remediation): these routes trigger tenant-wide reengagement
 * email campaigns from the company's sending domains and enumerate inactive
 * users — they shipped with NO guard ("Admin only (to be enforced with
 * middleware)" never happened). Every route now requires the server
 * x-admin-key (same gate as /admin/backfill-kit). No app-internal callers —
 * the scheduler invokes the service layer directly.
 */
router.use(requireAdminKey);

/**
 * Get count of inactive users
 * @route GET /api/v2/admin/notifications/inactive-users/count
 */
router.get(
  "/inactive-users/count",
  asyncWrapper(async (req: Request, res: Response) => {
    const inactiveUsers = await getInactiveUsers(1000);
    
    res.status(200).json({
      count: inactiveUsers.length,
      message: `Found ${inactiveUsers.length} inactive users who haven't received a reengagement email recently`
    });
  })
);

/**
 * Process a single batch of inactive users
 * @route POST /api/v2/admin/notifications/inactive-users/process-batch
 */
router.post(
  "/inactive-users/process-batch",
  asyncWrapper(async (req: Request, res: Response) => {
    const emailsSent = await processInactiveUserBatch();
    
    res.status(200).json({
      success: true,
      emailsSent,
      message: `Successfully processed a batch of inactive users and sent ${emailsSent} reengagement emails`
    });
  })
);

/**
 * Process all inactive users
 * @route POST /api/v2/admin/notifications/inactive-users/process-all
 */
router.post(
  "/inactive-users/process-all",
  asyncWrapper(async (req: Request, res: Response) => {
    const emailsSent = await processAllInactiveUsers();
    
    res.status(200).json({
      success: true,
      emailsSent,
      message: `Successfully processed all inactive users and sent ${emailsSent} reengagement emails`
    });
  })
);

export default router;
