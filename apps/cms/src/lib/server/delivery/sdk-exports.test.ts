// The SDK's main entry names the contract's types one by one, so a new one is easily left out
// (docs/adr/0041). Checked here because the SDK's own tests run without Node's types.
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('the main entry of @bluepax/cms-client exports every type of the contract', async () => {
  const source = (name: string) =>
    readFile(new URL(`../../../../../../packages/cms-client/src/${name}`, import.meta.url), 'utf8');
  const contract = await source('contract.ts');
  const entry = await source('index.ts');
  const types = [...contract.matchAll(/^export (?:type|interface) (\w+)/gm)].map((m) => m[1]!);
  expect(types.length).toBeGreaterThan(50);
  const exported = /export type \{([^}]*)\} from '\.\/contract\.ts'/.exec(entry)![1]!;
  const names = new Set(exported.split(',').map((name) => name.trim()));
  expect(types.filter((name) => !names.has(name))).toEqual([]);
});
