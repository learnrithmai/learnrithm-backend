#!/usr/bin/env node
/**
 * PDF Extraction Test with Real File
 *
 * Tests PDF extraction with the actual sample file
 * to identify the exact problem
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');

async function testPDFExtraction() {
  console.log('🧪 Testing PDF Extraction with Sample File\n');
  console.log('=' .repeat(50));

  try {
    // Import pdf-parse
    const pdfParseModule = await import('pdf-parse');

    console.log('✅ PDF parsing library loaded\n');

    // Read the sample PDF file
    const pdfPath = path.join(__dirname, 'PETER OKAFOR CV MAIN.pdf');

    console.log('📄 Reading PDF file:', pdfPath);

    if (!fs.existsSync(pdfPath)) {
      console.error('❌ PDF file not found:', pdfPath);
      process.exit(1);
    }

    const pdfBuffer = fs.readFileSync(pdfPath);
    const fileSize = fs.statSync(pdfPath).size;

    console.log('📊 File Info:');
    console.log(`   • Size: ${fileSize} bytes (${(fileSize / 1024).toFixed(2)} KB)`);
    console.log(`   • Max allowed: 10485760 bytes (10.00 MB)`);
    console.log(`   • Size OK: ${fileSize <= 10485760 ? '✅' : '❌'}`);

    if (fileSize > 10485760) {
      console.log('❌ File size exceeds maximum allowed size');
      process.exit(1);
    }

    console.log('\n🚀 Testing PDF extraction...\n');

    // Test the extraction with pdf-parse directly
    const startTime = Date.now();

    // Use the PDFParse constructor
    const pdfData = new (pdfParseModule.default || pdfParseModule).PDFParse(pdfBuffer);
    const endTime = Date.now();
    const processingTime = endTime - startTime;

    console.log('✅ SUCCESS! PDF extraction worked!\n');
    console.log('📊 Results:');
    console.log(`   • Pages: ${pdfData.numpages}`);
    console.log(`   • Text length: ${pdfData.text ? pdfData.text.length : 0} characters`);
    console.log(`   • Processing time: ${processingTime}ms`);

    // Show a preview of the extracted text
    if (pdfData.text && pdfData.text.length > 0) {
      const textPreview = pdfData.text.substring(0, 300);
      console.log('\n📝 Text Preview (first 300 chars):');
      console.log(`"${textPreview}..."`);

      // Test if we got meaningful content
      const trimmedText = pdfData.text.trim();
      console.log('\n🎉 PDF extraction is working perfectly!');
      console.log('\n📋 Full Extraction Results:');
      console.log(`   • Extracted ${trimmedText.length} characters`);
      console.log(`   • Has content: ${trimmedText.length > 50 ? 'Yes (good amount)' : 'Yes (small amount)'}`);
      console.log(`   • Processing time: ${processingTime}ms`);

      console.log('\n💡 If uploads still fail, the issue is likely:');
      console.log('   1. Frontend file upload configuration');
      console.log('   2. Request format/multipart boundary issues');
      console.log('   3. Network/proxy issues during upload');
      console.log('   4. Client-side file reading problems');
      console.log('   5. CORS or authentication issues');
    } else {
      console.log('\n⚠️  Warning: No text was extracted from the PDF');
      console.log('   This PDF might be image-based or corrupted');
    }

    process.exit(0);

  } catch (error) {
    console.error('\n❌ PDF extraction FAILED:\n');
    console.error('Error:', error.message);
    if (error.stack) {
      console.error('\nStack trace:', error.stack);
    }

    console.log('\n💡 Troubleshooting:');
    console.log('   1. Check if pdf-parse is installed: npm install pdf-parse');
    console.log('   2. Verify the PDF file is not corrupted');
    console.log('   3. Make sure the PDF is not password-protected');
    console.log('   4. Try a different PDF file to test');
    console.log('   5. Check if there are any missing dependencies');

    process.exit(1);
  }
}

// Run the test
console.log('📋 PDF Extraction Test with Sample File');
console.log('=' .repeat(50) + '\n');

testPDFExtraction();