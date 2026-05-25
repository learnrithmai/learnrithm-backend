/**
 * Vitest setup file
 *
 * This file is automatically loaded by Vitest before running tests.
 * It sets up the test environment and any global test utilities.
 */

import { vi } from 'vitest';

// Mock console methods in tests to reduce noise
global.console = {
  ...console,
  // Comment out or modify these if you need to see debug logs during testing
  // log: vi.fn(),
  // debug: vi.fn(),
  // info: vi.fn(),
  // warn: vi.fn(),
  // error: console.error, // Keep error logging for test failures
};

// Set test environment variables
process.env.NODE_ENV = 'development';

// Mock environment variables that might be required
process.env.JWT_SECRET = 'test-jwt-secret';
process.env.OPENAI_API_KEY = 'test-openai-key';
process.env.COST_TRACKER_ENABLED = 'false';
process.env.ALLOWED_ORIGINS = JSON.stringify(['http://localhost:3000']);

// Global test utilities
export const mockJobId = 'test-job-' + Date.now();
export const mockUserId = 'test-user-' + Date.now();