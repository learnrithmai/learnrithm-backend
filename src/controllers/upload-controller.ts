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
      // Typed so the handler below can return a distinct error code instead
      // of a bare message (invalid-format bucket of the error taxonomy).
      cb(
        Object.assign(
          new Error(
            "Unsupported file type. Please upload PDF, DOCX, TXT, or image files only."
          ),
          { code: "UNSUPPORTED_TYPE" }
        )
      );
    }
  },
}).single("document");

/**
 * Minimum amount of visible content required to consider an extraction
 * "usable". Guards against whitespace-only or control-character extraction
 * results slipping past the empty check and reaching quiz generation.
 * Script-agnostic: counts any non-whitespace, non-control character so
 * non-Latin documents (Arabic, Devanagari, …) are never falsely rejected.
 */
const MIN_USABLE_TEXT_CHARS = 20;

const countUsableChars = (text: string): number =>
  text.replace(/\s|[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202F]/g, "")
    .length;

/**
 * Map a text-extraction failure to a distinct, intelligible 4xx response.
 * 5xx is reserved for genuine unexpected server failures (outer catch).
 */
const extractionErrorResponse = (
  res: Response,
  extractionError: unknown,
  mimetype: string
): void => {
  // Never log raw document text — extraction errors carry parser metadata only.
  console.error("[upload] Document extraction failed:", extractionError);
  const errorMessage =
    extractionError instanceof Error
      ? extractionError.message
      : "Failed to extract text from document";

  if (
    errorMessage.includes("password-protected") ||
    errorMessage.includes("password") ||
    errorMessage.includes("encrypted")
  ) {
    res.status(400).json({
      success: false,
      message:
        "This PDF is password-protected. Please remove the password or upload an unlocked copy.",
      error: "PASSWORD_PROTECTED",
    });
    return;
  }

  if (
    errorMessage.includes("corrupted") ||
    errorMessage.includes("corrupt") ||
    errorMessage.includes("invalid") ||
    errorMessage.includes("Failed to extract text from DOCX") ||
    errorMessage.includes("Failed to extract text from PDF")
  ) {
    res.status(400).json({
      success: false,
      message:
        "This file appears to be malformed or corrupted and could not be read. Please try re-saving or exporting it again.",
      error: "CORRUPT_DOCUMENT",
    });
    return;
  }

  if (
    errorMessage.includes("No readable content") ||
    errorMessage.includes("image-based") ||
    errorMessage.includes("scanned")
  ) {
    res.status(400).json({
      success: false,
      message:
        "This document appears to have no extractable text. It may be an image-based PDF, scanned document, or corrupted file. Please try a different document with text content.",
      error: "NO_TEXT_CONTENT",
    });
    return;
  }

  if (errorMessage.includes("Unsupported file type")) {
    res.status(400).json({
      success: false,
      message: `File type not supported: ${mimetype}. Please upload PDF, DOCX, or TXT files.`,
      error: "UNSUPPORTED_TYPE",
    });
    return;
  }

  res.status(400).json({
    success: false,
    message: `Document processing failed: ${errorMessage}`,
    error: "PROCESSING_FAILED",
  });
};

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
          // err.field names the offending multipart field (metadata only).
          console.error('[upload] Unexpected file field:', err.field);
          res.status(400).json({
            success: false,
            message: `Unexpected file field '${err.field ?? "unknown"}'. Please send the file as 'document'.`,
            error: "UNEXPECTED_FILE_FIELD"
          });
          return;
        }
        console.error('[upload] Multer error:', err.code, err.message);
        res.status(400).json({ success: false, message: err.message, error: err.code });
        return;
      }

      // Non-multer errors (e.g. the typed fileFilter rejection above).
      const typedCode = (err as { code?: string })?.code;
      console.error('[upload] General upload error:', typedCode ?? "", (err as Error)?.message);
      if (typedCode === "UNSUPPORTED_TYPE") {
        res.status(400).json({
          success: false,
          message: (err as Error).message,
          error: "UNSUPPORTED_TYPE"
        });
        return;
      }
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

          // Validate the extraction actually produced usable text before the
          // caller builds a quiz from it — never generate a quiz from nothing.
          const usableChars = countUsableChars(result.content);
          if (usableChars < MIN_USABLE_TEXT_CHARS) {
            console.log('[upload] Extraction has no usable text:', {
              fileName: result.fileName,
              usableChars
            });
            res.status(400).json({
              success: false,
              message:
                "We couldn't find enough readable text in this document to build a quiz from. It may be scanned, image-based, or contain only images/diagrams. Please try a document with selectable text.",
              error: "NO_TEXT_CONTENT"
            });
            return;
          }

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
          extractionErrorResponse(res, extractionError, req.file.mimetype);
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
