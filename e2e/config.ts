// Shared settings of the end-to-end tests (docs/adr/0016). Every value is fictional and only
// lives in the throw-away instance that e2e/serve.ts starts on an empty database.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const E2E = {
  /** The built CMS (apps/cms/build), started by Playwright's webServer. */
  cms: 'http://localhost:4173',
  cmsPort: 4173,
  /** The built example frontend (examples/minimal-site/build), started by the test itself. */
  site: 'http://localhost:4174',
  sitePort: 4174,
  /**
   * A webhook receiver in the test process that passes deliveries on to the example frontend and
   * can lose its answer or refuse them (docs/adr/0022). An IP address: the CMS checks it.
   */
  receiver: 'http://127.0.0.1:4175',
  receiverPort: 4175,
  /**
   * Takes every webhook delivery with a 200, in the CMS's process (e2e/serve.ts): the webhook
   * points here once its own test is over, so later tests do not fill the log with retries.
   */
  sink: 'http://127.0.0.1:4178',
  sinkPort: 4178,
  /** A mail server in the test process (docs/adr/0043): no mail ever leaves the machine. */
  smtpPort: 4176,
  /** Stands in for Cloudflare's Turnstile check, in the test process (docs/adr/0044). */
  turnstilePort: 4177,
  installToken: 'e2e-install-token-not-a-secret',
  /** The instance's backups folder, emptied on every start; tests put backup files there. */
  backupsDir: join(tmpdir(), 'bluepax-e2e-backups'),
  /** The instance's uploads folder, emptied on every start; tests damage media files there. */
  uploadsDir: join(tmpdir(), 'bluepax-e2e-uploads'),
  admin: {
    email: 'admin@e2e.example.com',
    name: 'E2E Admin',
    password: 'e2e admin password',
  },
  editor: {
    email: 'editor@e2e.example.com',
    name: 'E2E Editor',
    password: 'e2e editor password',
  },
} as const;
