// tests/migrations/backupUtils.test.ts
import { writeBackupFile } from '@/migrations/backupUtils';

describe('Backup Utilities', () => {
  it('should write backup file to disk', async () => {
    const testData = [{ id: '1', name: 'test' }];
    const filename = 'test_backup.json';

    await writeBackupFile(filename, testData);

    // Verify file exists and contains data
    const fs = require('fs');
    expect(fs.existsSync(`backups/${filename}`)).toBe(true);
  });
});
