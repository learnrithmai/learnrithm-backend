import {
  GetStreakHandler,
  StreakHandler,
} from "@/controllers/streak-controller";
import { Router } from "express";
import frontendSessionAuth from "@/middleware/auth/frontendSessionAuth";

const router = Router({ mergeParams: true });

/* Configure the Routes */
// SECURITY (dd remediation): both routes shipped with no auth middleware and
// trusted the body email — anyone could create/log activity on (or read) any
// account's streak by posting an arbitrary email. They now require an
// authenticated frontend session, and the controllers use the session user's
// email (body email is ignored).
router.post("/streak", frontendSessionAuth, StreakHandler);

router.post("/streakStatus", frontendSessionAuth, GetStreakHandler);

export default router;