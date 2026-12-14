import { auditQuotes } from './quoteAudit';
import { backupData, restoreData } from './data';

async function main(args: string[]) {
  process.umask(0o077);
  const [mode, first, second, third, fourth] = args;
  if (mode === 'backup' && args.length === 5) {
    await backupData({ database: first, config: second, session: third }, fourth);
  } else if (mode === 'restore' && args.length === 3) {
    await restoreData(first, second);
  } else if (mode === 'quote-audit' && (args.length === 3 || args.length === 4)) {
    console.log(JSON.stringify(auditQuotes(first, second, third), null, 2));
  } else {
    console.error('Usage: data backup <db> <config> <session> <new-dir> | data restore <backup-dir> <new-dir> | data quote-audit <db> <recent|version> [manifest-file]');
    process.exitCode = 2;
  }
}

main(process.argv.slice(2)).catch(() => {
  console.error('Data operation failed. Check file permissions, SQLite integrity and that the destination is new.');
  process.exitCode = 1;
});
