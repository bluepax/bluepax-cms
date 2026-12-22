// "关于" (chapter 5, docs/adr/0025): admins see the system status, the same as
// GET /api/manage/v1/system/status; for editors it is not even worked out.
import { describe, expect, it, vi } from 'vitest';
import { API_MANAGE } from '#lib/server/modules/api/manifest.ts';
import type { AuthUser } from '#lib/server/modules/users/auth.ts';
import { defaultEditor, testUser } from '#lib/server/testing.ts';
import { load } from './+page.server.ts';

const status = vi.hoisted(() => ({ status: 'ok' }));
const systemStatus = vi.hoisted(() => vi.fn(async () => status));

vi.mock('#lib/server/system/status.ts', () => ({ systemStatus }));
vi.mock('#lib/server/runtime.ts', () => ({
  getDatabase: () => ({}),
  getJobs: () => ({}),
  uploadsDir: () => '/data/uploads',
  backupsDir: () => '/data/backups',
}));

const run = (user: AuthUser) =>
  (load as (event: never) => Promise<Record<string, unknown>>)({
    locals: { user, sessionId: null },
    // As a gateway behind Cloudflare hands the request over (docs/adr/0052).
    request: new Request('https://cms.example.com/about', {
      headers: { 'cf-connecting-ip': '203.0.113.7' },
    }),
    getClientAddress: () => '172.71.10.20',
  } as never);

describe('about page', () => {
  it('shows editors the build only', async () => {
    const data = await run(defaultEditor());
    expect(data.status).toBeNull();
    expect(data).toHaveProperty('version');
    expect(systemStatus).not.toHaveBeenCalled();
  });

  it('shows the system status to admins and to roles with api.manage', async () => {
    expect((await run(testUser('admin', []))).status).toBe(status);
    expect((await run(testUser('ops', [API_MANAGE]))).status).toBe(status);
    expect(systemStatus).toHaveBeenCalledTimes(2);
    expect(systemStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        uploadsDir: '/data/uploads',
        backupsDir: '/data/backups',
        visitor: { address: '203.0.113.7', viaCloudflare: true, peer: '172.71.10.20' },
      }),
    );
  });
});
