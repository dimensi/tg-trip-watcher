import Database from 'better-sqlite3';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { validateBundleFiles } from './bundleValidation';

export interface DataFiles {
  database: string;
  config: string;
  session: string;
}

function bundle(directory: string): DataFiles {
  return {
    database: join(directory, 'tours.db'),
    config: join(directory, 'config.json'),
    session: join(directory, 'telegram.session'),
  };
}

async function privateCopy(source: string, destination: string) {
  if (!(await lstat(source)).isFile()) throw new Error('Expected a regular data file');
  await copyFile(source, destination, constants.COPYFILE_EXCL);
  await chmod(destination, 0o600);
}

function verifyDatabase(path: string) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const result = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    if (result.length !== 1 || result[0]?.integrity_check !== 'ok') {
      throw new Error('SQLite integrity check failed');
    }
  } finally {
    db.close();
  }
}

async function createBundle(destination: string, write: (files: DataFiles) => Promise<void>) {
  const target = resolve(destination);
  const staging = await mkdtemp(join(dirname(target), '.watcher-bundle-'));
  try {
    await write(bundle(staging));
    // Reserve the name without replacing existing data, then install the validated bundle.
    await mkdir(target, { mode: 0o700 });
    try {
      await rename(staging, target);
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function backupData(source: DataFiles, destination: string): Promise<void> {
  if (!source.database || source.database !== source.database.trim() ||
      source.database === ':memory:' || source.database.startsWith('file:') ||
      source.database.includes('\0')) {
    throw new Error('Expected a literal SQLite file path');
  }
  await createBundle(destination, async files => {
    if (!(await lstat(source.database)).isFile()) throw new Error('Expected a regular database file');
    const db = new Database(source.database, { readonly: true, fileMustExist: true });
    try {
      await db.backup(files.database);
    } finally {
      db.close();
    }
    await chmod(files.database, 0o600);
    verifyDatabase(files.database);
    await privateCopy(source.config, files.config);
    await privateCopy(source.session, files.session);
    await validateBundleFiles(files.config, files.session);
  });
}

export async function restoreData(source: string, destination: string): Promise<void> {
  const saved = bundle(source);
  // Snapshot again through SQLite so verification covers exactly what will be restored.
  await backupData(saved, destination);
}
