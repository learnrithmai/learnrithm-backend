// Standalone boot probe: importing the env schema module runs the boot-time
// zod validation. When a required env var is missing the module-level
// handleZodError throw escapes module evaluation and this process exits
// non-zero — exactly what the real server boot would do.
import '@/validations/envSchema';

console.log('ENV_BOOT_OK');
