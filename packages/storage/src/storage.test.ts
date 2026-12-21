import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { driverConformance } from './conformance.ts';
import {
  assertValidKey,
  createLocalDriver,
  isMediaKey,
  originalKey,
  StorageKeyError,
  variantKey,
  withoutTrailingSlashes,
  type StorageDriver,
} from './index.ts';

const hash = 'ab'.repeat(32);

describe('object keys', () => {
  it('builds original keys from the UTC year and month', () => {
    expect(originalKey(new Date('2026-01-31T23:30:00Z'), hash, 'jpg')).toBe(`2026/01/${hash}.jpg`);
    expect(() => originalKey(new Date(), 'nothex', 'jpg')).toThrow();
    expect(() => originalKey(new Date(), hash, 'J PG')).toThrow();
  });

  it('puts variants in a folder named after the original hash', () => {
    const original = `2026/11/${hash}.png`;
    expect(variantKey(original, 'w960', 'webp')).toBe(`2026/11/${hash}/w960.webp`);
    expect(() => variantKey(`2026/11/${hash}/w960.webp`, 'og', 'jpg')).toThrow();
    expect(() => variantKey(original, '../x', 'jpg')).toThrow();
  });

  it('recognises media keys', () => {
    expect(isMediaKey(`2026/11/${hash}.png`)).toBe(true);
    expect(isMediaKey(`2026/11/${hash}/apple-touch.png`)).toBe(true);
    expect(isMediaKey(`2026/11/${hash}/../x.png`)).toBe(false);
    expect(isMediaKey('etc/passwd')).toBe(false);
  });

  it('rejects keys that could leave the storage root', () => {
    for (const key of ['', '/abs', '../x', 'a/../b', 'a//b', 'a\\b', '.hidden', 'a/./b']) {
      expect(() => assertValidKey(key), key).toThrow(StorageKeyError);
    }
    expect(() => assertValidKey('2026/11/file.webp')).not.toThrow();
  });
});

describe('local driver', () => {
  let root: string;
  let driver: StorageDriver;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'bluepax-storage-'));
    driver = createLocalDriver({ root: join(root, 'uploads'), publicBaseUrl: '/uploads/' });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  driverConformance(
    () => driver,
    () => '/uploads',
  );

  it('skips its temporary files when listing', async () => {
    const keys = [`2026/11/${hash}.png`, `2026/11/${hash}/w480.webp`, `2026/12/${hash}.pdf`];
    for (const key of keys) {
      await driver.put(key, new Uint8Array([1, 2, 3]), { contentType: 'application/octet-stream' });
    }
    await mkdir(join(root, 'uploads', '.tmp'), { recursive: true });
    await writeFile(join(root, 'uploads', '.tmp', 'x.part'), 'partial');
    const all: string[] = [];
    for await (const o of driver.list()) all.push(o.key);
    expect(all).toEqual(keys);
  });

  it('removes empty variant folders on delete', async () => {
    await driver.delete(`2026/11/${hash}/w480.webp`);
    expect(await readdir(join(root, 'uploads', '2026', '11'))).toEqual([`${hash}.png`]);
  });

  it('trims trailing slashes of the public base URL quickly', () => {
    expect(withoutTrailingSlashes('https://cms.example.com/uploads///')).toBe(
      'https://cms.example.com/uploads',
    );
    expect(withoutTrailingSlashes('///')).toBe('');
    expect(withoutTrailingSlashes('/uploads')).toBe('/uploads');
    // `/\/+$/` needs seconds for this; the loop needs microseconds.
    const started = performance.now();
    expect(withoutTrailingSlashes(`${'/'.repeat(200_000)}x`)).toHaveLength(200_001);
    expect(performance.now() - started).toBeLessThan(500);
    const other = createLocalDriver({ root, publicBaseUrl: 'https://cms.example.com/uploads//' });
    expect(other.publicUrl(`2026/11/${hash}.png`)).toBe(
      `https://cms.example.com/uploads/2026/11/${hash}.png`,
    );
  });
});
