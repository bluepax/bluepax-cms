// Behaviour every StorageDriver shares (chapter 10: "新增驱动只实现接口并登记"). The local driver
// runs it against a temporary folder, the r2 driver against the S3 emulator (docs/adr/0027).
import { Readable } from 'node:stream';
import { expect, it } from 'vitest';
import { StorageKeyError, type ObjectInfo, type StorageDriver } from './driver.ts';

const hash = 'cd'.repeat(32);

async function text(stream: ReadableStream<Uint8Array> | null): Promise<string | null> {
  return stream ? new Response(stream).text() : null;
}

async function listed(driver: StorageDriver, prefix?: string): Promise<ObjectInfo[]> {
  const objects: ObjectInfo[] = [];
  for await (const o of driver.list(prefix)) objects.push(o);
  return objects;
}

async function keysOf(driver: StorageDriver, prefix?: string): Promise<string[]> {
  return (await listed(driver, prefix)).map((o) => o.key);
}

/** Registers the shared driver tests; `driver()` is called inside each test. */
export function driverConformance(driver: () => StorageDriver, publicBase: () => string): void {
  it('writes, reads, stats and deletes objects', async () => {
    const d = driver();
    const key = `2026/11/${hash}.txt`;
    expect(await d.exists(key)).toBe(false);
    expect(await d.get(key)).toBeNull();
    expect(await d.stat(key)).toBeNull();

    const info = await d.put(key, new TextEncoder().encode('hello world'), {
      contentType: 'text/plain',
    });
    expect(info).toMatchObject({ key, size: 11 });
    expect(await d.exists(key)).toBe(true);
    expect(await d.stat(key)).toMatchObject({ key, size: 11 });
    expect(await text(await d.get(key))).toBe('hello world');
    expect(await text(await d.get(key, { start: 6, end: 10 }))).toBe('world');

    await d.put(key, Readable.from([Buffer.from('repl'), Buffer.from('aced')]), {
      contentType: 'text/plain',
      size: 8,
    });
    expect(await text(await d.get(key))).toBe('replaced');
    expect((await d.stat(key))?.size).toBe(8);

    await d.delete(key);
    await d.delete(key);
    expect(await d.exists(key)).toBe(false);
  });

  it('lists objects in key order, also below a prefix', async () => {
    const d = driver();
    const keys = [`2027/01/${hash}.png`, `2027/01/${hash}/w480.webp`, `2027/02/${hash}.pdf`];
    for (const key of [...keys].reverse()) {
      await d.put(key, new Uint8Array([1, 2, 3]), { contentType: 'application/octet-stream' });
    }
    expect(await keysOf(d, '2027/')).toEqual(keys);
    expect(await keysOf(d, '2027/01/')).toEqual(keys.slice(0, 2));
    expect(await keysOf(d, `2027/01/${hash}/`)).toEqual([keys[1]]);
    expect(await keysOf(d, `2027/01/${hash}`)).toEqual(keys.slice(0, 2));
    expect(await keysOf(d, '2099/')).toEqual([]);
    const [first] = await listed(d, '2027/02/');
    expect(first).toMatchObject({ key: keys[2], size: 3 });
    expect(first!.modifiedAt).toBeInstanceOf(Date);
    for (const key of keys) await d.delete(key);
  });

  it('builds public URLs and refuses invalid keys', async () => {
    const d = driver();
    expect(d.publicUrl(`2026/11/${hash}.png`)).toBe(`${publicBase()}/2026/11/${hash}.png`);
    expect(() => d.publicUrl('../x')).toThrow(StorageKeyError);
    await expect(d.get('../outside')).rejects.toThrow(StorageKeyError);
    await expect(d.stat('a//b')).rejects.toThrow(StorageKeyError);
    await expect(d.put('a/../../b', new Uint8Array(), { contentType: 'x' })).rejects.toThrow(
      StorageKeyError,
    );
    await expect(listed(d, '../')).rejects.toThrow(StorageKeyError);
  });
}
