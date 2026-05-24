#!/usr/bin/env node

/**
 * Generate a Test Apple Private Key for Development
 *
 * This creates a valid ES256 private key for testing Apple OAuth flow.
 * Note: This is for development/testing only - not for production use.
 */

const crypto = require('crypto');

console.log('🔑 Generating Test Apple Private Key...\n');

// Generate ES256 private key (ECDSA)
const { privateKey } = crypto.generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});

console.log('✅ Test Private Key Generated!\n');
console.log('⚠️  This is for DEVELOPMENT ONLY!\n');
console.log('Paste this into your .env.development.local:\n');
console.log('APPLE_PRIVATE_KEY="', privateKey.trim(), '"');
console.log('\nNote: For production, get a real key from Apple Developer Portal.');