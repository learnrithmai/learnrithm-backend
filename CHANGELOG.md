# Changelog

All notable changes to Learnrithm Backend will be documented in this file.

## [2.0.0] - 2026-05-01

### Added
- Standardized scheduler utilities for background task management
- Development and diagnostic utility scripts
- Health check endpoint and controller with monitoring
- OpenAI custom base URL configuration support
- Comprehensive deployment documentation
- Build and task queue fix documentation

### Fixed
- Removed unused expo dependency (reduced package count by 313)
- Resolved 17 moderate security vulnerabilities
- Fixed parent subscription reminder scheduler memory leak
- Resolved TypeScript compilation errors
- Fixed UUID import conflicts
- Corrected OAuth controller type issues
- Fixed OpenAI streaming async iterator types
- Resolved SMTP configuration property references
- Fixed OAuth route validation schemas
- Improved rate limiter configuration

### Changed
- Implemented parallel scheduler initialization to prevent blocking
- Enhanced server startup reliability and error handling
- Improved scheduler health monitoring and status reporting
- Updated TypeScript configuration for compatibility
- Enhanced development workflow with automated port management
- Improved error handling and logging throughout the application

### Security
- Eliminated PostCSS XSS vulnerability
- Fixed UUID buffer bounds check vulnerability
- Added comprehensive security overrides for dependencies
- Improved API security with proper validation schemas
- Enhanced rate limiting configuration

### Performance
- Reduced dependency tree by 20% (1567 → 1252 packages)
- Improved build performance with cleaner dependency management
- Enhanced server startup speed with parallel initialization
- Optimized scheduler execution and resource management

### Documentation
- Added comprehensive CLAUDE.md with project guidance
- Created deployment guide with setup instructions
- Documented all fixes and improvements
- Added troubleshooting guides and best practices

## [1.0.0] - Previous Release

Initial release with core functionality.
