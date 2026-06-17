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
}).single("document");

/**
 * POST /api/v2/upload/extract
 * Accepts a single file via multipart form-data, extracts text for documents, returns image info for images.
 */
export const uploadAndExtract = (req: Request, res: Response): void => {
  console.log('[upload] Document upload request received');

  upload(req, res, async (err) => {
    // Log upload middleware errors
    if (err) {
      console.error('[upload] Upload middleware error:', err);

      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          console.error('[upload] File size exceeded limit');
          res.status(400).json({
            success: false,
            message: `File size too large (max ${MAX_DOCUMENT_SIZE / (1024 * 1024)}MB)`,
            error: "FILE_TOO_LARGE"
          });
          return;
        }
        if (err.code === "LIMIT_UNEXPECTED_FILE") {
          console.error('[upload] Unexpected file field');
          res.status(400).json({
            success: false,
            message: "Unexpected file field. Please use 'document' as the field name.",
            error: "UNEXPECTED_FILE_FIELD"
          });
          return;
        }
        console.error('[upload] Multer error:', err.code, err.message);
        res.status(400).json({ success: false, message: err.message, error: err.code });
        return;
      }

      console.error('[upload] General upload error:', err);
      res.status(400).json({ success: false, message: (err as Error).message });
      return;
    }

    // Log file details
    console.log('[upload] File received:', {
      hasFile: !!req.file,
      fileName: req.file?.originalname,
      mimeType: req.file?.mimetype,
      size: req.file?.size,
      fieldname: req.file?.fieldname
    });

    if (!req.file) {
      console.error('[upload] No file in request');
      res
        .status(400)
        .json({ success: false, message: "No file provided" });
      return;
    }

    try {
      const isImage = ALLOWED_IMAGE_TYPES.includes(req.file.mimetype);
      console.log('[upload] File type check:', { isImage, mimeType: req.file.mimetype });

      if (isImage) {
        // For images, return image info without text extraction
        console.log('[upload] Processing as image');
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
        console.log('[upload] Processing as document, starting extraction...');
        try {
          const result = await extractTextFromFile(
            req.file.buffer,
            req.file.originalname,
            req.file.mimetype,
            req.file.size
          );

          console.log('[upload] Document extraction successful:', {
            fileName: result.fileName,
            textLength: result.textLength,
            truncated: result.truncated
          });

          res.json({
            success: true,
            fileName: result.fileName,
            fileType: result.fileType,
            isImage: false,
            extractedText: result.content,
            textLength: result.textLength,
            originalSize: result.originalSize,
            truncated: result.truncated,
          });
        } catch (extractionError) {
          console.error("[upload] Document extraction failed:", extractionError);
          // Provide more specific error messages for common PDF issues
          const errorMessage = extractionError instanceof Error ? extractionError.message : "Failed to extract text from document";

          if (errorMessage.includes("No readable content")) {
            console.log('[upload] No readable content error');
            res.status(400).json({
              success: false,
              message: "This document appears to have no extractable text. It may be an image-based PDF, scanned document, or corrupted file. Please try a different document with text content.",
              error: "NO_TEXT_CONTENT"
            });
          } else if (errorMessage.includes("Unsupported file type")) {
            console.log('[upload] Unsupported file type error');
            res.status(400).json({
              success: false,
              message: `File type not supported: ${req.file.mimetype}. Please upload PDF, DOCX, or TXT files.`,
              error: "UNSUPPORTED_TYPE"
            });
          } else if (errorMessage.includes("Failed to extract text from PDF")) {
            console.log('[upload] PDF extraction failed');
            res.status(400).json({
              success: false,
              message: "Unable to extract text from this PDF. It may be password-protected, corrupted, or using an unsupported PDF format. Please try a different PDF file.",
              error: "PDF_EXTRACTION_FAILED"
            });
          } else {
            console.log('[upload] Generic processing failed');
            res.status(400).json({
              success: false,
              message: `Document processing failed: ${errorMessage}`,
              error: "PROCESSING_FAILED"
            });
          }
        }
      }
    } catch (error) {
      console.error("[upload] Unexpected error:", error);
      res.status(500).json({
        success: false,
        message: "An unexpected error occurred while processing your file",
      });
    }
  });
};
