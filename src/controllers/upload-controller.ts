/**
 * Upload Controller — File upload with text extraction
 */

import { Request, Response } from "express";
import {
  extractTextFromFile,
  ALLOWED_DOCUMENT_TYPES,
  MAX_DOCUMENT_SIZE,
} from "@/services/fileService";
import multer from "multer";

// In-memory storage — files are processed and discarded, never saved to disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_SIZE },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_DOCUMENT_TYPES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "Unsupported file type. Please upload PDF, DOCX, or TXT files only."
        )
      );
    }
  },
}).single("file");

/**
 * POST /api/v2/upload/extract
 * Accepts a single file via multipart form-data, extracts text, returns JSON.
 */
export const uploadAndExtract = (req: Request, res: Response): void => {
  upload(req, res, async (err) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        res.status(400).json({
          success: false,
          message: `File size too large (max ${MAX_DOCUMENT_SIZE / (1024 * 1024)}MB)`,
        });
        return;
      }
      res.status(400).json({ success: false, message: err.message });
      return;
    }

    if (err) {
      res
        .status(400)
        .json({ success: false, message: (err as Error).message });
      return;
    }

    if (!req.file) {
      res
        .status(400)
        .json({ success: false, message: "No file provided" });
      return;
    }

    try {
      const result = await extractTextFromFile(
        req.file.buffer,
        req.file.originalname,
        req.file.mimetype,
        req.file.size
      );

      res.json({
        success: true,
        fileName: result.fileName,
        fileType: result.fileType,
        extractedText: result.content,
        textLength: result.textLength,
        originalSize: result.originalSize,
      });
    } catch (error) {
      console.error("[upload] Text extraction failed:", error);
      res.status(500).json({
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Failed to process document",
      });
    }
  });
};
