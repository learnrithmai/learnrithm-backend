/**
 * Upload Routes
 *
 * POST /upload/extract — Upload file and extract text content
 */

import { Router } from "express";
import { uploadAndExtract } from "@/controllers/upload-controller";

const router = Router();

router.post("/extract", uploadAndExtract);

export default router;
