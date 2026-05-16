/**
 * Upload Controller — File upload with text extraction
 */

import { Request, Response } from "express";
import {
  extractTextFromFile,
  ALLOWED_DOCUMENT_TYPES,
  ALLOWED_IMAGE_TYPES,
  MAX_DOCUMENT_SIZE,
} from "@/services/fileService";
import multer from "multer";

// In-memory storage — files are processed and discarded, never saved to disk
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_SIZE },
  fileFilter: (_req, file, cb) => {
    const isDocument = ALLOWED_DOCUMENT_TYPES.includes(file.mimetype);
    const isImage = ALLOWED_IMAGE_TYPES.includes(file.mimetype);
    
    if (isDocument || isImage) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "Unsupported file type. Please upload PDF, DOCX, TXT, or image files only."
        )
      );
    }
  },
}).single("file");

/**
 * POST /api/v2/upload/extract
 * Accepts a single file via multipart form-data, extracts text for documents, returns image info for images.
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
      const isImage = ALLOWED_IMAGE_TYPES.includes(req.file.mimetype);
      
      if (isImage) {
        // For images, return image info without text extraction
        res.json({
          success: true,
          fileName: req.file.originalname,
          fileType: req.file.mimetype,
          isImage: true,
          extractedText: null,
          textLength: 0,
          originalSize: req.file.size,
        });
      } else {
        // For documents, extract text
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
          isImage: false,
          extractedText: result.content,
          textLength: result.textLength,
          originalSize: result.originalSize,
        });
      }
    } catch (error) {
      console.error("[upload] File processing failed:", error);
      res.status(500).json({
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Failed to process file",
      });
    }
  });
};
