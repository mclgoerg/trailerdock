/**
 * Maintenance commands, run inside the container:
 * - `node dist/cli.js backup`: consistent copy of the live database to `$DATA_DIR/backup/trailerdock.sqlite`
 *   (SQLite online backup; the live `*.sqlite*` files are not safe to copy while the server runs).
 * - `node dist/cli.js verify-backup [file]`: restores the backup into a scratch directory, checks integrity, applies
 *   the migrations and prints row counts. Never touches the live data.
 * - `node dist/cli.js baseline [--hours N]`: prints the performance baseline (markdown).
 * - `node dist/cli.js seed <file> [--profile ID] [--priority N]`: puts a title list (`movie tt0003419` per line) into the
 *   indexer's work list (default priority 2, the default profile); titles that already have an answer are skipped.
 * - `node dist/cli.js idmap`: prints which id map is loaded (source, build time, counts per column).
 * - `node dist/cli.js profiles`: prints id, name, language, who manages it (UI, env or file) and the manifest URL of
 *   every profile, tab-separated.
 * - `node dist/cli.js hash-password`: asks for the admin password (or reads it from stdin) and prints the value for
 *   `ADMIN_PASSWORD_HASH`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from './cache/store.js';
import { hashPassword, MIN_PASSWORD_LENGTH } from './auth/password.js';
import { loadEnv } from './config/env.js';
import { baselineReport, backupDatabase, seedTitles, verifyBackup } from './maintenance.js';
import { managedIds, readManaged } from './settings/managed.js';
import { createProfiles } from './settings/store.js';
import { openDb } from './db/index.js';

const [command, ...flags] = process.argv.slice(2);

/** A line typed without echo (a terminal), or everything piped in (without the trailing newline). */
async function readSecret(prompt: string): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    let text = '';
    for await (const chunk of stdin) text += String(chunk);
    return text.replace(/\r?\n$/, '');
  }
  stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve) => {
    let typed = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stderr.write('\n');
          return resolve(typed);
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          stderr.write('\n');
          process.exit(130);
        }
        typed = ch === '\u007f' || ch === '\b' ? typed.slice(0, -1) : typed + ch;
      }
    };
    stdin.on('data', onData);
  });
}

if (command === 'hash-password') {
  const password = await readSecret(`Admin password (at least ${MIN_PASSWORD_LENGTH} characters): `);
  if (password.length < MIN_PASSWORD_LENGTH) {
    console.error(`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`);
    process.exit(1);
  }
  // Compose treats `$` in a value as a variable, hence the note.
  console.log(hashPassword(password));
  console.error(
    'Set this as ADMIN_PASSWORD_HASH. Compose reads $ as a variable: write each $ as $$ in compose.yaml, or put the value in single quotes in a .env file.',
  );
  process.exit(0);
}

const env = loadEnv();
const dataDir = env.DATA_DIR.replace(/\/+$/, '');
const livePath = `${dataDir}/trailerdock.sqlite`;
const backupPath = `${dataDir}/backup/trailerdock.sqlite`;

if (command === 'backup') {
  try {
    console.log(JSON.stringify(await backupDatabase(livePath, backupPath), null, 2));
  } catch (error) {
    console.error(`backup failed: ${(error as Error).message}`);
    process.exitCode = 1;
  }
} else if (command === 'verify-backup') {
  const file = flags.find((f) => !f.startsWith('--')) ?? backupPath;
  const scratch = mkdtempSync(join(tmpdir(), 'td-restore-'));
  try {
    console.log(JSON.stringify(verifyBackup(file, scratch), null, 2));
  } catch (error) {
    console.error(`restore test failed: ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
} else if (command === 'baseline') {
  const at = flags.indexOf('--hours');
  const hours = at >= 0 ? Number(flags[at + 1]) || 24 : 24;
  console.log(baselineReport(livePath, hours));
} else if (command === 'seed') {
  const file = flags.find((f) => !f.startsWith('--'));
  const option = (name: string) => flags[flags.indexOf(name) + 1];
  if (!file) {
    console.error('usage: node dist/cli.js seed <file> [--profile ID] [--priority N]');
    process.exit(2);
  }
  const db = openDb(livePath);
  const profiles = createProfiles(db);
  const profile = flags.includes('--profile') ? profiles.get(option('--profile') ?? '') : profiles.list()[0];
  if (!profile) {
    console.error('unknown profile');
    process.exit(1);
  }
  const priority = flags.includes('--priority') ? Number(option('--priority')) : 2;
  console.log(
    JSON.stringify(
      {
        profile: profile.id,
        priority,
        ...seedTitles(db, profile.id, readFileSync(file, 'utf8'), { priority }),
      },
      null,
      2,
    ),
  );
  db.close();
} else if (command === 'profiles') {
  const db = openDb(livePath);
  const list = createProfiles(db).list();
  const managed = managedIds(readManaged(env), list);
  const base = env.PUBLIC_URL.replace(/\/+$/, '');
  if (!list.length) console.log('No profile yet: start the server once to create it.');
  for (const p of list) {
    console.log(
      [
        p.id,
        p.name,
        p.settings.preferredLanguage,
        managed.get(p.id) ? `managed by ${managed.get(p.id)}` : 'managed in the UI',
        `${base}/p/${p.id}/manifest.json`,
      ].join('\t'),
    );
  }
  db.close();
} else if (command === 'idmap') {
  const db = openDb(livePath);
  const titles = (db.prepare('SELECT COUNT(*) AS n FROM idmap').get() as { n: number }).n;
  console.log(JSON.stringify({ titles, meta: createStore(db).get('idmap:meta')?.value ?? null }, null, 2));
  db.close();
} else {
  console.error(
    'usage: node dist/cli.js backup | verify-backup [file] | baseline [--hours N] | seed <file> | idmap | profiles | hash-password',
  );
  process.exit(2);
}
