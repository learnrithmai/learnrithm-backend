/**
 * File Service — Text extraction from uploaded documents
 *
 * Supports PDF (via pdf-parse), DOCX (via mammoth), and plain TXT files.
 * Runs on the Backend to keep CPU-intensive parsing off the Frontend server.
 */

import mammoth from "mammoth";
import { PDFParse } from "pdf-parse";

export interface ExtractedDocument {
  content: string;
  fileName: string;
  fileType: string;
  textLength: number;
  originalSize: number;
  truncated: boolean;
}

const MAX_CONTENT_LENGTH = 50_000;

/**
 * Extract text from a file buffer based on content type.
 */
export async function extractTextFromFile(
  buffer: Buffer,
  fileName: string,
  contentType: string,
  fileSize: number
): Promise<ExtractedDocument> {
  let extractedText = "";

  if (contentType === "application/pdf") {
    extractedText = await extractFromPDF(buffer);
  } else if (
    contentType ===
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    extractedText = await extractFromDOCX(buffer);
  } else if (contentType === "text/plain") {
    extractedText = buffer.toString("utf-8");
  } else {
    throw new Error(`Unsupported file type: ${contentType}`);
  }

  if (!extractedText.trim()) {
    throw new Error("No readable content found in document");
  }

  const truncated = extractedText.length > MAX_CONTENT_LENGTH;
  const content = truncated
    ? extractedText.substring(0, MAX_CONTENT_LENGTH) + "... [Content truncated]"
    : extractedText;

  return {
    content,
    fileName,
    fileType: contentType,
    textLength: extractedText.length,
    originalSize: fileSize,
    truncated,
  };
}

async function extractFromPDF(buffer: Buffer): Promise<string> {
  try {
    const parser = new PDFParse({ data: buffer });
    const result = await parser.getText();
    await parser.destroy();

    if (!result.text || result.text.trim().length === 0) {
      console.warn("PDF extracted but no text found - might be image-based PDF");
      throw new Error("No readable content found in PDF - it may be image-based or scanned");
    }

    return result.text;
  } catch (error) {
    console.error("Error extracting text from PDF:", error);

    // Provide more specific error messages
    if (error instanceof Error) {
      if (error.message.includes("No readable content")) {
        throw new Error("This PDF appears to be image-based or scanned and contains no extractable text");
      }
      if (error.message.includes("password") || error.message.includes("encrypted")) {
        throw new Error("This PDF is password-protected and cannot be processed");
      }
      if (error.message.includes("corrupted") || error.message.includes("invalid")) {
        throw new Error("This PDF file appears to be corrupted or invalid");
      }
    }

    throw new Error("Failed to extract text from PDF - the file may be in an unsupported format");
  }
}

async function extractFromDOCX(buffer: Buffer): Promise<string> {
  try {
    const result = await mammoth.extractRawText({ buffer });
    return result.value;
  } catch (error) {
    console.error("Error extracting text from DOCX:", error);
    throw new Error("Failed to extract text from DOCX");
  }
}

/** Supported MIME types for document upload */
export const ALLOWED_DOCUMENT_TYPES = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "text/plain",
];

/** Supported MIME types for image upload */
export const ALLOWED_IMAGE_TYPES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
];

/** Maximum file size: 10 MB */
export const MAX_DOCUMENT_SIZE = 10 * 1024 * 1024;
