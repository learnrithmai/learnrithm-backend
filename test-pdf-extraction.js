#!/usr/bin/env node
/**
 * PDF Extraction Test Script
 *
 * This script tests if the PDF extraction is working correctly
 * and helps identify common issues with PDF parsing.
 */

require('dotenv').config();

// Test common issues
function testCommonIssues() {
  console.log('🔍 Checking for common issues...\n');

  // Check if pdf-parse is installed
  try {
    require.resolve('pdf-parse');
    console.log('✅ pdf-parse is installed');
  } catch (e) {
    console.log('❌ pdf-parse is NOT installed');
    console.log('   Run: npm install pdf-parse @types/pdf-parse');
  }

  // Check environment variables
  if (process.env.MAX_DOCUMENT_SIZE) {
    console.log(`✅ MAX_DOCUMENT_SIZE is set: ${process.env.MAX_DOCUMENT_SIZE}`);
  } else {
    console.log('⚠️  MAX_DOCUMENT_SIZE not set (using default 10MB)');
  }
}

// Test PDF extraction
async function testPDFExtraction() {
  console.log('🧪 Testing PDF Extraction...\n');

  // Load pdf-parse dynamically (it's an ES module)
  let pdfParse;
  try {
    const pdfParseModule = await import('pdf-parse');
    pdfParse = pdfParseModule.default || pdfParseModule;
    console.log('✅ pdf-parse library loaded successfully\n');
  } catch (error) {
    console.error('❌ Failed to load pdf-parse library');
    console.error('   Error:', error.message);
    console.log('   Make sure pdf-parse is installed: npm install pdf-parse');
    process.exit(1);
  }

  // Create a simple test buffer (test PDF)
  const testBuffer = Buffer.from('%PDF-1.4\n1 0 obj\n<<\n/Type /Catalog\n/Pages 2 0 R\n>>\nendobj\n2 0 obj\n<<\n/Type /Pages\n/Count 1\n/Kids [3 0 R]\n>>\nendobj\n3 0 obj\n<<\n/Type /Page\n/Parent 2 0 R\n/Resources <<\n/Font <<\n/F1 4 0 R\n>>\n>>\n/MediaBox [0 0 612 792]\n/Contents 5 0 R\n>>\nendobj\n4 0 obj\n<<\n/Type /Font\n/Subtype /Type1\n/BaseFont /Helvetica\n>>\nendobj\n5 0 obj\n<<\n/Length 44\n>>\nstream\nBT\n/F1 12 Tf\n50 700 Td\n(Test PDF) Tj\nET\nendstream\nendobj\nxref\n0 6\n0000000000 65535 f\n0000000009 00000 n\n0000000058 00000 n\n0000000115 00000 n\n0000000262 00000 n\n0000000345 00000 n\ntrailer\n<<\n/Size 6\n/Root 1 0 R\n>>\nstartxref\n415\n%%EOF');

  try {
    console.log('🚀 Testing PDF extraction with sample PDF...');
    const result = await pdfParse(testBuffer);

    console.log('✅ SUCCESS! PDF extraction is working\n');
    console.log('📊 Test Results:');
    console.log(`   • Pages: ${result.numpages}`);
    console.log(`   • Text extracted: "${result.text.trim()}"`);
    console.log(`   • Text length: ${result.text.length} characters`);

    if (result.text.trim()) {
      console.log('\n🎉 PDF extraction is working correctly!');
      console.log('\n💡 If you still see 400 errors when uploading PDFs, the issue might be:');
      console.log('   1. Client-side file upload issue (check frontend FormData)');
      console.log('   2. File size exceeds 10MB limit');
      console.log('   3. File type detection issue (wrong MIME type)');
      console.log('   4. PDF is password-protected or corrupted');
      console.log('   5. PDF has no extractable text (images only, scanned document)');
      console.log('   6. PDF format is not supported by pdf-parse library');
    }

    process.exit(0);

  } catch (error) {
    console.error('❌ PDF extraction test failed:\n');
    console.error(`   Error: ${error.message}`);

    console.log('\n💡 Troubleshooting steps:');
    console.log('   1. Verify pdf-parse is correctly installed');
    console.log('   2. Check if there are any missing dependencies for pdf-parse');
    console.log('   3. Make sure the PDF file is valid and not corrupted');
    console.log('   4. Ensure the PDF is not password-protected');
    console.log('   5. Try with a simple, text-based PDF first');

    process.exit(1);
  }
}

// Run the tests
console.log('📋 PDF Extraction Diagnostic Tool\n');
console.log('=' .repeat(50));
testCommonIssues();
console.log('\n' + '='.repeat(50));
testPDFExtraction();