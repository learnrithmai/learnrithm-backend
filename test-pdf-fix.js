#!/usr/bin/env node
/**
 * Test the fixed PDF extraction functionality
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');

async function testPDFExtraction() {
  console.log('🧪 Testing Fixed PDF Extraction\n');
  console.log('='.repeat(50));

  try {
    // Import the fixed fileService
    const { extractTextFromFile } = await import('./dist/services/fileService.js');

    console.log('✅ File service loaded\n');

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

    console.log('\n🚀 Testing PDF extraction with fixed code...\n');

    // Test the extraction with the fixed function
    const startTime = Date.now();

    const result = await extractTextFromFile(
      pdfBuffer,
      'PETER OKAFOR CV MAIN.pdf',
      'application/pdf',
      fileSize
    );

    const endTime = Date.now();
    const processingTime = endTime - startTime;

    console.log('✅ SUCCESS! PDF extraction worked!\n');
    console.log('📊 Results:');
    console.log(`   • File Name: ${result.fileName}`);
    console.log(`   • File Type: ${result.fileType}`);
    console.log(`   • Text Length: ${result.textLength} characters`);
    console.log(`   • Original Size: ${result.originalSize} bytes`);
    console.log(`   • Truncated: ${result.truncated}`);
    console.log(`   • Processing time: ${processingTime}ms`);

    // Show a preview of the extracted text
    if (result.content && result.content.length > 0) {
      const textPreview = result.content.substring(0, 300);
      console.log('\n📝 Text Preview (first 300 chars):');
      console.log(`"${textPreview}..."`);

      console.log('\n🎉 PDF extraction is working perfectly!');
      console.log('\n📋 The upload should now work correctly!');
    } else {
      console.log('\n⚠️  Warning: No text was extracted from the PDF');
    }

    process.exit(0);

  } catch (error) {
    console.error('\n❌ PDF extraction FAILED:\n');
    console.error('Error:', error.message);
    if (error.stack) {
      console.error('\nStack trace:', error.stack);
    }

    process.exit(1);
  }
}

// Run the test
console.log('📋 Fixed PDF Extraction Test');
console.log('='.repeat(50) + '\n');

testPDFExtraction();