/**
 * Utility script to clear test assignment submissions
 * Run with: npx tsx clear-test-submissions.ts
 */

import prisma from "./src/config/db/prisma";
import logger from "./src/utils/chalkLogger";

async function clearTestSubmissions() {
  try {
    console.log("Starting to clear test assignment submissions...");

    // Get all submissions
    const allSubmissions = await prisma.assignmentSubmission.findMany();

    if (allSubmissions.length === 0) {
      console.log("No submissions found in database.");
      return;
    }

    console.log(`Found ${allSubmissions.length} submissions in database:`);

    for (const submission of allSubmissions) {
      console.log(`- Submission ID: ${submission.id}`);
      console.log(`  Assignment ID: ${submission.assignmentId}`);
      console.log(`  User: ${submission.userEmail}`);
      console.log(`  Status: ${submission.status}`);
      console.log(`  Submitted At: ${submission.submittedAt}`);
      console.log(`  Text Content Length: ${submission.textContent?.length || 0}`);
      console.log("");
    }

    // Ask for confirmation
    console.log("\nTo delete ALL submissions, run the following command:");
    console.log("npx ts-node clear-all-submissions.ts");

  } catch (error) {
    logger.error("Error clearing test submissions:", error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

async function deleteAllSubmissions() {
  try {
    console.log("⚠️  WARNING: This will DELETE ALL assignment submissions!");
    console.log("Press Ctrl+C to cancel...");

    // Wait 3 seconds for user to cancel
    await new Promise(resolve => setTimeout(resolve, 3000));

    console.log("\nDeleting all submissions...");

    const result = await prisma.assignmentSubmission.deleteMany({});

    console.log(`✅ Successfully deleted ${result.count} submissions.`);

    // Also delete associated grades
    const gradesResult = await prisma.assignmentGrade.deleteMany({});
    console.log(`✅ Successfully deleted ${gradesResult.count} grades.`);

  } catch (error) {
    logger.error("Error deleting submissions:", error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

// Check command line arguments
const command = process.argv[2];

if (command === '--delete-all') {
  deleteAllSubmissions();
} else {
  clearTestSubmissions();
  console.log("\nTo delete all submissions, run: npx ts-node clear-test-submissions.ts --delete-all");
}
