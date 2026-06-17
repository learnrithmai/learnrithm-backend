const pdfParse = require('pdf-parse');
const fs = require('fs');

console.log('Testing PDF parsing with callbacks and different methods...\n');

const buffer = fs.readFileSync('PETER OKAFOR CV MAIN.pdf');
console.log('File size:', buffer.length, 'bytes');

// Test 1: Using callback-style if available
console.log('\n1. Testing callback-style if available...');

// Test 2: Check if there's a method to extract text
const result = new pdfParse.PDFParse(buffer);
console.log('Result object:', result);
console.log('Result keys:', Object.keys(result));
console.log('Has doc:', !!result.doc);
console.log('Has options:', !!result.options);

// Try to access the parsed document
if (result.doc) {
  console.log('Doc object keys:', Object.keys(result.doc));
  console.log('Doc type:', typeof result.doc);
}

// Try different approaches
console.log('\n2. Testing as promise-like object...');
if (typeof result.then === 'function') {
  console.log('Result has .then() method, treating as promise');
  result.then(r => console.log('Promise resolved:', r))
    .catch(e => console.log('Promise rejected:', e));
}

// Test 3: Check if there's a getText or similar method
console.log('\n3. Looking for text extraction methods...');
console.log('Has getText:', typeof result.getText);
console.log('Has getText:', typeof result.getText);
console.log('Has text:', typeof result.text);

// Try 4: Wait a bit and see if result changes
setTimeout(() => {
  console.log('\n4. Checking result after timeout...');
  console.log('Keys after timeout:', Object.keys(result));
  console.log('Doc after timeout:', result.doc);
  process.exit(0);
}, 1000);