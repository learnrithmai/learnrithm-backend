import fs from 'fs/promises';
import path from 'path';
import prisma from '@/config/db/prisma';

export async function writeBackupFile(filename: string, data: any[]): Promise<void> {
  const backupDir = path.join(process.cwd(), 'backups');

  // Ensure backup directory exists
  try {
    await fs.access(backupDir);
  } catch {
    await fs.mkdir(backupDir, { recursive: true });
  }

  const filePath = path.join(backupDir, filename);
  await fs.writeFile(filePath, JSON.stringify(data, null, 2));
  console.log(`Backup created: ${filePath}`);
}

export async function createCourseBackup(): Promise<void> {
  const courses = await prisma.course.findMany();
  await writeBackupFile('courses_backup.json', courses);
}

export async function createQuizResultBackup(): Promise<void> {
  const quizResults = await prisma.quizResult.findMany();
  await writeBackupFile('quiz_results_backup.json', quizResults);
}
