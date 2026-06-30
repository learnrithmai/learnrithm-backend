/**
 * TopicProgress Migration Script
 *
 * This script handles the migration of TopicProgress records to support the new
 * course-centric navigation system while maintaining backward compatibility.
 *
 * Changes:
 * 1. Add new fields: currentTopicIndices, lastCompletedIndices
 * 2. Keep old fields for backward compatibility: currentTopic, lastCompletedTopic
 * 3. Migrate existing data from old format to new format where applicable
 */

import { PrismaClient } from '@/config/db/prisma';

const prisma = new PrismaClient();

interface MigrationResult {
  success: boolean;
  totalRecords: number;
  migratedRecords: number;
  skippedRecords: number;
  failedRecords: number;
  errors: string[];
  duration: number;
}

/**
 * Main migration function
 */
export async function runTopicProgressMigration(): Promise<MigrationResult> {
  const startTime = Date.now();
  let migratedRecords = 0;
  let skippedRecords = 0;
  let failedRecords = 0;
  const errors: string[] = [];

  console.log('🔄 Starting TopicProgress migration...');

  try {
    // Get all TopicProgress records
    const totalRecords = await prisma.topicProgress.count();
    console.log(`📊 Found ${totalRecords} TopicProgress records to process`);

    // Process in batches to avoid memory issues
    const batchSize = 100;
    let processedCount = 0;

    while (processedCount < totalRecords) {
      const records = await prisma.topicProgress.findMany({
        take: batchSize,
        skip: processedCount,
        select: {
          id: true,
          userId: true,
          courseIdentifier: true,
          currentTopic: true,
          lastCompletedTopic: true,
          currentTopicIndices: true,
          lastCompletedIndices: true,
        }
      });

      console.log(`📦 Processing batch ${Math.floor(processedCount / batchSize) + 1} (${records.length} records)`);

      // Process each record
      for (const record of records) {
        try {
          // Skip if already migrated (has new fields populated)
          if (record.currentTopicIndices && record.lastCompletedIndices) {
            skippedRecords++;
            continue;
          }

          // Parse old topic ID format to extract indices
          const currentMatch = record.currentTopic?.match(/virtual-.*-(\d+)-(\d+)/);
          const lastCompletedMatch = record.lastCompletedTopic?.match(/virtual-.*-(\d+)-(\d+)/);

          if (currentMatch || lastCompletedMatch) {
            // Extract indices from virtual topic IDs
            const [, currentModule, currentLesson] = currentMatch || [null, null, null];
            const [, lastCompletedModule, lastCompletedLesson] = lastCompletedMatch || [null, null, null];

            // Update record with new fields
            await prisma.topicProgress.update({
              where: { id: record.id },
              data: {
                currentTopicIndices: currentMatch ? `${currentModule}-${currentLesson}` : null,
                lastCompletedIndices: lastCompletedMatch ? `${lastCompletedModule}-${lastCompletedLesson}` : null
              }
            });

            migratedRecords++;
            console.log(`✅ Migrated record for user ${record.userId}, course ${record.courseIdentifier}`);

          } else {
            // Record doesn't have virtual topic IDs, skip
            skippedRecords++;
            console.log(`⏭️ Skipped record ${record.id} (no virtual topic IDs to parse)`);
          }

        } catch (error) {
          failedRecords++;
          const errorMsg = `Failed to migrate record ${record.id}: ${error instanceof Error ? error.message : 'Unknown error'}`;
          errors.push(errorMsg);
          console.error(`❌ ${errorMsg}`);
        }
      }

      processedCount += records.length;
      console.log(`📈 Progress: ${processedCount}/${totalRecords} records processed`);
    }

    const duration = Date.now() - startTime;
    const success = failedRecords === 0;

    console.log('🎉 Migration completed!');
    console.log(`⏱️ Duration: ${duration}ms`);
    console.log(`✅ Success: ${success}`);
    console.log(`📊 Results: ${migratedRecords} migrated, ${skippedRecords} skipped, ${failedRecords} failed`);

    if (errors.length > 0) {
      console.log(`❌ Errors encountered:`);
      errors.forEach((error, index) => console.log(`  ${index + 1}. ${error}`));
    }

    return {
      success,
      totalRecords,
      migratedRecords,
      skippedRecords,
      failedRecords,
      errors,
      duration
    };

  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMsg = `Migration failed: ${error instanceof Error ? error.message : 'Unknown error'}`;
    console.error(`❌ ${errorMsg}`);

    return {
      success: false,
      totalRecords: 0,
      migratedRecords,
      skippedRecords,
      failedRecords: failedRecords + 1,
      errors: [...errors, errorMsg],
      duration
    };
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Rollback function to remove new fields if needed
 */
export async function rollbackTopicProgressMigration(): Promise<void> {
  console.log('🔄 Starting TopicProgress migration rollback...');

  try {
    // Clear new fields from all records
    const result = await prisma.topicProgress.updateMany({
      data: {
        currentTopicIndices: null,
        lastCompletedIndices: null
      }
    });

    console.log(`✅ Rollback completed. Cleared ${result.count} records.`);
    console.log('⚠️ Note: Old fields (currentTopic, lastCompletedTopic) are preserved');

  } catch (error) {
    console.error('❌ Rollback failed:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

/**
 * Validation function to check migration success
 */
export async function validateTopicProgressMigration(): Promise<{
  valid: boolean;
  issues: string[];
  statistics: {
    totalRecords: number;
    recordsWithNewFields: number;
    recordsWithOldFields: number;
    recordsWithBoth: number;
  };
}> {
  console.log('🔍 Validating TopicProgress migration...');

  try {
    const totalRecords = await prisma.topicProgress.count();

    const recordsWithNewFields = await prisma.topicProgress.count({
      where: {
        AND: [
          { currentTopicIndices: { not: null } },
          { lastCompletedIndices: { not: null } }
        ]
      }
    });

    const recordsWithOldFields = await prisma.topicProgress.count({
      where: {
        AND: [
          { currentTopic: { not: null } },
          { lastCompletedTopic: { not: null } }
        ]
      }
    });

    const recordsWithBoth = await prisma.topicProgress.count({
      where: {
        AND: [
          { currentTopicIndices: { not: null } },
          { lastCompletedIndices: { not: null } },
          { currentTopic: { not: null } },
          { lastCompletedTopic: { not: null } }
        ]
      }
    });

    const issues: string[] = [];

    // Check for data consistency
    if (recordsWithNewFields === 0 && totalRecords > 0) {
      issues.push('No records have new fields populated');
    }

    if (recordsWithOldFields === 0 && totalRecords > 0) {
      issues.push('No records have old fields - data may be lost');
    }

    const statistics = {
      totalRecords,
      recordsWithNewFields,
      recordsWithOldFields,
      recordsWithBoth
    };

    const valid = issues.length === 0;

    console.log('📊 Migration Statistics:', statistics);
    console.log(`${valid ? '✅' : '❌'} Validation ${valid ? 'passed' : 'failed'}`);

    if (issues.length > 0) {
      console.log('⚠️ Issues found:');
      issues.forEach(issue => console.log(`  - ${issue}`));
    }

    return { valid, issues, statistics };

  } catch (error) {
    console.error('❌ Validation failed:', error);
    throw error;
  } finally {
    await prisma.$disconnect();
  }
}

// Run migration if executed directly
if (require.main === module) {
  runTopicProgressMigration()
    .then(result => {
      if (result.success) {
        console.log('✅ Migration completed successfully');
        process.exit(0);
      } else {
        console.error('❌ Migration completed with errors');
        process.exit(1);
      }
    })
    .catch(error => {
      console.error('❌ Migration failed:', error);
      process.exit(1);
    });
}