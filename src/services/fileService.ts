/**
 * File Service — Text extraction from uploaded documents
 *
 * Supports PDF (via pdf-parse), DOCX (via mammoth), and plain TXT files.
 * Runs on the Backend to keep CPU-intensive parsing off the Frontend server.
 */

import mammoth from "mammoth";

// pdf-parse has no default ESM export; use dynamic import to load the CJS module
let pdfParse: (dataBuffer: Buffer) => Promise<{ text: string }>;
const pdfParseReady = import("pdf-parse").then((m) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdfParse = ((m as any).default ?? m) as typeof pdfParse;
});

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
    await pdfParseReady;
    const result = await pdfParse(buffer);
    return result.text;
  } catch (error) {
    console.error("Error extracting text from PDF:", error);
    throw new Error("Failed to extract text from PDF");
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

/** Maximum file size: 10 MB */
export const MAX_DOCUMENT_SIZE = 10 * 1024 * 1024;
