const pdfParse = require('pdf-parse');
const fs = require('fs');

console.log('Testing PDF getText() method...\n');

const buffer = fs.readFileSync('PETER OKAFOR CV MAIN.pdf');
console.log('File size:', buffer.length, 'bytes');

// Create PDFParse instance
const result = new pdfParse.PDFParse(buffer);

console.log('Result has getText:', typeof result.getText);
console.log('Result has getText:', typeof result.getText);

// Try calling getText
console.log('\nCalling getText() method...');
try {
  const text = result.getText();
  console.log('✅ getText() returned text!');
  console.log('Text length:', text.length);
  console.log('Text preview:', text.substring(0, 200));
} catch(e) {
  console.log('❌ getText() error:', e.message);
}

// Try callback
console.log('\nTrying with callback...');
result.getText(function(err, text) {
  if (err) {
    console.log('❌ Callback error:', err.message);
  } else {
    console.log('✅ Callback SUCCESS!');
    console.log('Text length:', text ? text.length : 'undefined');
    console.log('Text preview:', text ? text.substring(0, 200) : 'no text');
  }
});

// Wait and check if result changes
setTimeout(() => {
  console.log('\nChecking if result has text property after callback...');
  console.log('Has text property:', typeof result.text);
  console.log('Text value:', result.text ? result.text.substring(0, 200) : 'no text');
  process.exit(0);
}, 2000);