// The commands of `offsite.js` (docs/adr/0032), the restore helper for the off-site backups that
// ships in the image as build/cli/offsite.js. On a new server there is no database yet, so the
// bucket's credentials come from the environment of this one run and are never stored:
//   BLUEPAX_OFFSITE_ACCOUNT_ID, BLUEPAX_OFFSITE_JURISDICTION (default, eu or fedramp; optional),
//   BLUEPAX_OFFSITE_BUCKET, BLUEPAX_OFFSITE_ACCESS_KEY_ID, BLUEPAX_OFFSITE_SECRET_ACCESS_KEY,
// ENCRYPTION_KEY (the instance's, to decrypt), BLUEPAX_BACKUPS_DIR (where `download` writes,
// default /data/backups) and BLUEPAX_R2_ENDPOINT (development: the S3 emulator).
import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { parseArgs } from 'node:util';
import {
  BackupDecryptionError,
  decryptBackupToFile,
  listOffsiteObjects,
  OFFSITE_OVERHEAD_BYTES,
  offsiteKey,
  offsiteKeyId,
  offsiteObjectKey,
  parseEncryptionKey,
} from '@bluepax/jobs/offsite';
import {
  createR2Driver,
  isR2AccountId,
  isR2BucketName,
  R2_JURISDICTIONS,
  type R2Jurisdiction,
  type StorageDriver,
} from '@bluepax/storage';

export const USAGE = `Off-site backups of BluePax CMS (docs: deploy/README.md, "Off-site backup").

Usage: node build/cli/offsite.js <command>

  key-id                       Fingerprint of the key ENCRYPTION_KEY gives; compare it with
                               Settings -> Backups -> Off-site backup.
  list                         Backups in the off-site bucket, newest first.
  download <file|latest> [--dir <folder>]
                               Downloads and decrypts a backup into the backups folder
                               (BLUEPAX_BACKUPS_DIR, default /data/backups); never overwrites.
  decrypt <input.enc> <output.dump>
                               Decrypts a copy downloaded some other way.

Environment: ENCRYPTION_KEY (key-id, download, decrypt); for list and download the bucket:
BLUEPAX_OFFSITE_ACCOUNT_ID, BLUEPAX_OFFSITE_BUCKET, BLUEPAX_OFFSITE_ACCESS_KEY_ID,
BLUEPAX_OFFSITE_SECRET_ACCESS_KEY and, for an EU or FedRAMP bucket, BLUEPAX_OFFSITE_JURISDICTION.
`;

export interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** A refusal with a message for the operator; the command exits with 1. */
class CliError extends Error {}

function key(env: NodeJS.ProcessEnv): Buffer {
  if (!env.ENCRYPTION_KEY) throw new CliError('ENCRYPTION_KEY is not set');
  try {
    return offsiteKey(parseEncryptionKey(env.ENCRYPTION_KEY));
  } catch (error) {
    throw new CliError((error as Error).message);
  }
}

function bucket(env: NodeJS.ProcessEnv): StorageDriver {
  const accountId = env.BLUEPAX_OFFSITE_ACCOUNT_ID?.trim().toLowerCase() ?? '';
  const name = env.BLUEPAX_OFFSITE_BUCKET?.trim() ?? '';
  const jurisdiction = (env.BLUEPAX_OFFSITE_JURISDICTION?.trim() || 'default') as R2Jurisdiction;
  const accessKeyId = env.BLUEPAX_OFFSITE_ACCESS_KEY_ID?.trim() ?? '';
  const secretAccessKey = env.BLUEPAX_OFFSITE_SECRET_ACCESS_KEY?.trim() ?? '';
  const missing = [
    !isR2AccountId(accountId) && 'BLUEPAX_OFFSITE_ACCOUNT_ID (32 hex digits)',
    !isR2BucketName(name) && 'BLUEPAX_OFFSITE_BUCKET',
    !R2_JURISDICTIONS.includes(jurisdiction) &&
      'BLUEPAX_OFFSITE_JURISDICTION (default, eu or fedramp)',
    !accessKeyId && 'BLUEPAX_OFFSITE_ACCESS_KEY_ID',
    !secretAccessKey && 'BLUEPAX_OFFSITE_SECRET_ACCESS_KEY',
  ].filter((m): m is string => !!m);
  if (missing.length > 0) throw new CliError(`missing or invalid: ${missing.join(', ')}`);
  return createR2Driver({
    accountId,
    jurisdiction,
    bucket: name,
    accessKeyId,
    secretAccessKey,
    endpoint: env.BLUEPAX_R2_ENDPOINT || undefined,
  });
}

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

/** Runs one command; returns the exit code. */
export async function runOffsiteCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: CliIo,
): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { dir: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (error) {
    io.err((error as Error).message);
    io.err(USAGE);
    return 2;
  }
  const [command, ...rest] = parsed.positionals;
  if (parsed.values.help || command === 'help') {
    io.out(USAGE);
    return 0;
  }
  if (!command) {
    io.err(USAGE);
    return 2;
  }
  try {
    switch (command) {
      case 'key-id':
        io.out(offsiteKeyId(key(env)));
        return 0;
      case 'list': {
        const copies = await listOffsiteObjects(bucket(env));
        if (copies.length === 0) {
          io.out('No backups in the bucket.');
          return 0;
        }
        for (const copy of copies) {
          io.out(
            `${copy.name}  ${copy.takenAt.toISOString()}  ${mb(copy.bytes - OFFSITE_OVERHEAD_BYTES)}`,
          );
        }
        return 0;
      }
      case 'download': {
        const wanted = rest[0];
        if (!wanted || rest.length > 1)
          throw new CliError('download needs one file name or latest');
        const k = key(env);
        const driver = bucket(env);
        let name = wanted;
        if (wanted === 'latest') {
          const [newest] = await listOffsiteObjects(driver);
          if (!newest) throw new CliError('no backups in the bucket');
          name = newest.name;
        } else if (wanted.endsWith('.enc')) {
          name = wanted.slice(0, -'.enc'.length);
        }
        const dir = parsed.values.dir ?? env.BLUEPAX_BACKUPS_DIR ?? '/data/backups';
        const stream = await driver.get(offsiteObjectKey(name));
        if (!stream) throw new CliError(`${name} is not in the bucket`);
        const file = join(dir, name);
        const { bytes } = await decryptBackupToFile(
          // The DOM and Node typings of web streams differ; the stream is Node's (as in mirror.ts).
          Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0]),
          k,
          file,
        );
        io.out(`${file}  ${mb(bytes)}`);
        return 0;
      }
      case 'decrypt': {
        const [input, output] = rest;
        if (!input || !output || rest.length > 2) {
          throw new CliError('decrypt needs an input and an output file');
        }
        const { bytes } = await decryptBackupToFile(createReadStream(input), key(env), output);
        io.out(`${output}  ${mb(bytes)}`);
        return 0;
      }
      default:
        io.err(`unknown command: ${command}`);
        io.err(USAGE);
        return 2;
    }
  } catch (error) {
    if (error instanceof CliError || error instanceof BackupDecryptionError) {
      io.err(`offsite: ${error.message}`);
      return 1;
    }
    io.err(`offsite: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
