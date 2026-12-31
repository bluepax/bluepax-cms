// Starts the built CMS (apps/cms/build, run `pnpm build` first) for the end-to-end tests: an
// empty database `<TEST_DATABASE_URL's database>_e2e`, emptied upload and backup folders and
// throw-away secrets, so every run begins at the setup wizard (chapter 28, docs/adr/0016).
//   TEST_DATABASE_URL=postgres://… node e2e/serve.ts
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { freshTestDatabase } from '../packages/db/src/testing.ts';
import { E2E } from './config.ts';

const base = process.env.TEST_DATABASE_URL;
if (!base) {
  console.error(
    'e2e/serve.ts needs TEST_DATABASE_URL, e.g. postgres://bluepax:bluepax@127.0.0.1:5432/bluepax_test',
  );
  process.exit(1);
}

for (const dir of [E2E.backupsDir, E2E.uploadsDir]) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
}
Object.assign(process.env, {
  NODE_ENV: 'production',
  DATABASE_URL: await freshTestDatabase(base, 'e2e'),
  APP_SECRET: randomBytes(48).toString('base64'),
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  BLUEPAX_INSTALL_TOKEN: E2E.installToken,
  BLUEPAX_UPLOADS_DIR: E2E.uploadsDir,
  BLUEPAX_BACKUPS_DIR: E2E.backupsDir,
  BLUEPAX_MIGRATIONS_DIR: resolve('packages/db/migrations'),
  // As in deploy/docker-compose.yml: above the largest upload limit.
  BODY_SIZE_LIMIT: '256M',
  HOST: '127.0.0.1',
  PORT: String(E2E.cmsPort),
  ORIGIN: E2E.cms,
  BLUEPAX_TURNSTILE_ENDPOINT: `http://127.0.0.1:${E2E.turnstilePort}/siteverify`,
  // No request leaves the machine: the read of Cloudflare's address ranges fails, as on a
  // server that cannot reach Cloudflare, and the shipped ranges stay (docs/adr/0052).
  BLUEPAX_CLOUDFLARE_IPS_ENDPOINT: `http://127.0.0.1:${E2E.turnstilePort}/cloudflare-ips`,
  // The same for the address ranges of the crawlers: the shipped ones stay (docs/adr/0057).
  BLUEPAX_CRAWLER_RANGES_ENDPOINT: `http://127.0.0.1:${E2E.turnstilePort}/crawler-ranges`,
  // Google is a stand-in the 1.1 spec starts on the same port (e2e/fake-google.ts,
  // docs/adr/0058); while it is not running, a sync fails as on a server that cannot reach Google.
  BLUEPAX_GOOGLE_ENDPOINT: `http://127.0.0.1:${E2E.turnstilePort}/google`,
  BLUEPAX_GEO_ENDPOINT: `http://127.0.0.1:${E2E.turnstilePort}/engines`,
  // The providers of AI writing and translation are a stand-in too (e2e/fake-ai.ts,
  // docs/adr/0074), started by the 1.3 spec on the same port.
  BLUEPAX_AI_ENDPOINT: `http://127.0.0.1:${E2E.turnstilePort}/ai`,
  // Nothing of the dashboards starts by the clock during a run: the tests start every scan,
  // sync and monitoring run themselves and count what they asked (docs/adr/0062).
  BLUEPAX_INSIGHTS_SCHEDULES: 'off',
  // R2 goes to the S3 emulator when there is one (deploy/dev/compose.yaml, CI; docs/adr/0027).
  ...(process.env.TEST_S3_ENDPOINT ? { BLUEPAX_R2_ENDPOINT: process.env.TEST_S3_ENDPOINT } : {}),
});

// Where webhook deliveries go once the webhook's own test is over (E2E.sink).
createServer((request, response) => {
  request.resume();
  request.on('end', () => response.writeHead(200).end('{"ok":true}'));
}).listen(E2E.sinkPort, '127.0.0.1');

// A variable keeps TypeScript from resolving the build output, which does not exist before
// `pnpm build`.
const server = '../apps/cms/build/index.js';
await import(server);
