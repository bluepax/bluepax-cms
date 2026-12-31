// Environment variables, see docs/spec/README.md chapter 21. Secrets only come from here.
// Secrets are optional at build time and checked at startup (docs/adr/0005).
import { defineEnvVars } from '@sveltejs/kit/env';
import { z } from 'zod';
import { parseRoles } from './lib/server/roles.ts';

export const variables = defineEnvVars({
  DATABASE_URL: {
    description: 'PostgreSQL connection string (required at runtime)',
    schema: z
      .string()
      .regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL')
      .optional(),
  },
  APP_SECRET: {
    description: 'Secret for sessions and signatures, at least 32 characters (required at runtime)',
    schema: z.string().min(32, 'must be at least 32 characters').optional(),
  },
  ENCRYPTION_KEY: {
    description: 'Key for encrypting stored credentials: 32 bytes as base64 (required at runtime)',
    schema: z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes as base64')
      .optional(),
  },
  BLUEPAX_INSTALL_TOKEN: {
    description:
      'One-time install token the setup wizard asks for, at least 16 characters (chapter 3)',
    schema: z.string().min(16, 'must be at least 16 characters').optional(),
  },
  BLUEPAX_CONFIG_FILE: {
    description:
      'Instance config (YAML) that initialises an empty instance unattended at startup (chapter 3)',
    schema: (value) => value || undefined,
  },
  BLUEPAX_ROLES: {
    description:
      'Roles started by this process: web (admin UI and APIs), worker (background jobs) or both ' +
      '(default web,worker)',
    schema: (value) => parseRoles(value),
  },
  BLUEPAX_UPLOADS_DIR: {
    description:
      'Root folder of the local media storage (chapter 10); defaults to /data/uploads, the uploads volume',
    schema: (value) => value || undefined,
  },
  BLUEPAX_BACKUPS_DIR: {
    description:
      'Folder for database backups (chapter 23): before migrations, daily and manual; defaults to ' +
      '/data/backups, the backups volume. Without it `vite dev` takes no backups at all',
    schema: (value) => value || undefined,
  },
  BLUEPAX_IMAGE_CONCURRENCY: {
    description:
      'Image jobs (derived files of media) a worker process runs side by side, 1–16 (default 2, ' +
      "chapter 2). Above 4, raise UV_THREADPOOL_SIZE too: sharp works in libuv's thread pool",
    schema: z
      .string()
      .regex(/^\d+$/, 'must be a whole number')
      .transform(Number)
      .pipe(z.int().min(1).max(16))
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_R2_ENDPOINT: {
    description:
      'Development and tests only: S3 endpoint used for R2 instead of ' +
      'https://<account>.r2.cloudflarestorage.com, e.g. the local S3 emulator ' +
      'http://127.0.0.1:7070 (docs/adr/0027). Also allows http and private addresses for the ' +
      'public domain in the connection test',
    schema: z
      .string()
      .regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_CLOUDFLARE_IPS_ENDPOINT: {
    description:
      'Development and tests only: address asked instead of ' +
      'https://api.cloudflare.com/client/v4/ips?networks=jdcloud for the address ranges of ' +
      'Cloudflare (docs/adr/0052)',
    schema: z
      .string()
      .regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_CRAWLER_RANGES_ENDPOINT: {
    description:
      "Development and tests only: address asked instead of the crawlers' operators for their " +
      'address ranges, with the official address as `?source=` (docs/adr/0057)',
    schema: z
      .string()
      .regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_AI_ENDPOINT: {
    description:
      'Development and tests only: the one address below which the base address of an AI ' +
      'provider may be http or private, and what stands in for the official addresses when a ' +
      'monitoring engine is imported as a provider, e.g. a local stand-in ' +
      'http://127.0.0.1:7175/ai (docs/adr/0074). A built (production) instance ignores it, ' +
      'unless BLUEPAX_INSIGHTS_SCHEDULES=off marks a test run (docs/adr/0081)',
    schema: z
      .string()
      .regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_GEO_ENDPOINT: {
    description:
      'Development and tests only: address asked instead of the monitoring engines of citation ' +
      'monitoring (OpenAI, Anthropic, Perplexity, Google Gemini, DeepSeek), e.g. a local ' +
      'stand-in http://127.0.0.1:4177/engines (docs/adr/0060, 0063)',
    schema: z
      .string()
      .regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_INSIGHTS_SCHEDULES: {
    description:
      'Tests only: `off` keeps the worker from starting the timed jobs of the dashboards by ' +
      'itself (the daily content scan, the Search Console and GA4 syncs, the daily look of ' +
      'citation monitoring), so a test run cannot meet one of them; what is started by hand ' +
      'still runs (docs/adr/0062)',
    schema: z
      .enum(['on', 'off'])
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_GOOGLE_ENDPOINT: {
    description:
      'Development and tests only: address asked instead of Google (the token endpoint, Search ' +
      'Console) for the data sources of the dashboards, e.g. a local stand-in ' +
      'http://127.0.0.1:4177/google (docs/adr/0058)',
    schema: z
      .string()
      .regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  BLUEPAX_TURNSTILE_ENDPOINT: {
    description:
      'Development and tests only: address asked instead of ' +
      'https://challenges.cloudflare.com/turnstile/v0/siteverify to check the Turnstile token of ' +
      'an inquiry (docs/adr/0044)',
    schema: z
      .string()
      .regex(/^https?:\/\/[^\s]+$/, 'must be an http(s) URL')
      .optional()
      .or(z.literal('').transform(() => undefined)),
  },
  // Read by adapter-node itself; declared here so startup can check them (docs/adr/0015).
  ORIGIN: {
    description:
      'Public URL of the CMS, e.g. https://cms.example.com (required in production): media URLs, ' +
      'the links in mails and the CSRF check use it',
    schema: (value) => value || undefined,
  },
  BODY_SIZE_LIMIT: {
    description:
      'Largest request body adapter-node accepts, e.g. 256M (the image default); must exceed ' +
      'the largest upload limit',
    schema: (value) => value || undefined,
  },
  BLUEPAX_MIGRATIONS_DIR: {
    description:
      'Folder with the migration sets; defaults to packages/db/migrations in the repository',
    schema: (value) => value || undefined,
  },
});
