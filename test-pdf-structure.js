const pdfParse = require('pdf-parse');
const fs = require('fs');

console.log('Module structure:');
console.log('- Type:', typeof pdfParse);
console.log('- Keys:', Object.keys(pdfParse));
console.log('- Has default:', pdfParse.default !== undefined);
console.log('- Default type:', typeof pdfParse.default);

const buffer = fs.readFileSync('PETER OKAFOR CV MAIN.pdf');

console.log('\nTrying different ways to call pdf-parse...');

// Try 1: Direct call
console.log('\n1. Trying pdfParse(buffer)...');
try {
  pdfParse(buffer).then(r => {
    console.log('✅ SUCCESS! Pages:', r.numpages, 'Text:', r.text ? r.text.substring(0, 50) : 'none');
  }).catch(e => {
    console.log('❌ Error:', e.message);
  });
} catch(e) {
  console.log('❌ Not a function:', e.message);
}

// Try 2: Default export
console.log('\n2. Trying pdfParse.default(buffer)...');
try {
  pdfParse.default(buffer).then(r => {
    console.log('✅ SUCCESS! Pages:', r.numpages, 'Text:', r.text ? r.text.substring(0, 50) : 'none');
  }).catch(e => {
    console.log('❌ Error:', e.message);
  });
} catch(e) {
  console.log('❌ Not callable:', e.message);
}

// Try 3: Constructor
console.log('\n3. Trying new pdfParse.PDFParse(buffer)...');
try {
  const result = new pdfParse.PDFParse(buffer);
  console.log('Result object:', Object.keys(result));
  console.log('Pages:', result.numPages);
  console.log('Text:', result.text ? result.text.substring(0, 50) : 'none');
} catch(e) {
  console.log('❌ Error:', e.message);
}