import prisma from '@/config/db/prisma';
import { migrateCoursesToTopicOrder } from './courseMigration';
import { migrateQuizResults } from './quizResultMigration';
import { rollbackQuizFlowMigration } from './rollback';

interface MigrationResult {
  name: string;
  success: boolean;
  error?: Error;
  duration: number;
}

async function runMigration(
  name: string,
  migrationFn: () => Promise<void>
): Promise<MigrationResult> {
  const startTime = Date.now();
  console.log(`\n📋 Running: ${name}...`);

  try {
    await migrationFn();
    const duration = Date.now() - startTime;
    console.log(`✅ ${name} completed successfully (${duration}ms)`);
    return { name, success: true, duration };
  } catch (error) {
    const duration = Date.now() - startTime;
    console.error(`❌ ${name} failed after ${duration}ms:`, error);
    return {
      name,
      success: false,
      error: error as Error,
      duration
    };
  }
}

async function rollbackWithResults(results: MigrationResult[]): Promise<void> {
  console.log('\n⚠️  Migration failed. Starting rollback...');

  try {
    await rollbackQuizFlowMigration();
    console.log('✅ Rollback completed successfully');
  } catch (error) {
    console.error('❌ Rollback failed:', error);
    console.error('⚠️  Manual intervention required! Database may be in inconsistent state.');
    throw error;
  }

  // Report which migrations were rolled back
  const successfulMigrations = results.filter(r => r.success);
  if (successfulMigrations.length > 0) {
    console.log('\n📋 Rolled back the following migrations:');
    successfulMigrations.forEach(result => {
      console.log(`  - ${result.name} (${result.duration}ms)`);
    });
  }
}

export async function runAllMigrations(): Promise<void> {
  console.log('🚀 Starting migration sequence...');
  console.log('=====================================');

  const results: MigrationResult[] = [];

  // Run migrations in sequence
  results.push(await runMigration('Course Migration', migrateCoursesToTopicOrder));

  // Only continue if course migration succeeded
  if (results[0].success) {
    results.push(await runMigration('Quiz Result Migration', migrateQuizResults));
  }

  // Check for failures
  const hasFailures = results.some(r => !r.success);

  if (hasFailures) {
    await rollbackWithResults(results);

    // Detailed failure report
    console.log('\n❌ Migration Sequence Failed');
    console.log('=====================================');
    results.forEach(result => {
      const status = result.success ? '✅' : '❌';
      const duration = `${result.duration}ms`;
      console.log(`${status} ${result.name} - ${duration}`);
      if (result.error) {
        console.log(`   Error: ${result.error.message}`);
      }
    });

    throw new Error('Migration sequence failed. Rollback completed.');
  }

  // Success report
  console.log('\n✅ All Migrations Completed Successfully');
  console.log('=====================================');
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);
  console.log(`Total duration: ${totalDuration}ms`);

  results.forEach(result => {
    console.log(`✅ ${result.name} (${result.duration}ms)`);
  });

  console.log('\n🎉 Migration sequence completed successfully!');
}

// Runner for manual execution
if (require.main === module) {
  runAllMigrations()
    .then(() => {
      console.log('✅ All migrations completed successfully');
      process.exit(0);
    })
    .catch((error) => {
      console.error('❌ Migration sequence failed:', error.message);
      process.exit(1);
    });
}
