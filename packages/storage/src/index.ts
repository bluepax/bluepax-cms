import { createLocalDriver } from './local.ts';
import { createR2Driver } from './r2.ts';

export * from './driver.ts';
export * from './keys.ts';
export * from './local.ts';
export {
  connectionTestKey,
  createR2Driver,
  isR2AccountId,
  isR2BucketName,
  r2Endpoint,
  R2_JURISDICTIONS,
  type R2DriverOptions,
  type R2Jurisdiction,
} from './r2.ts';

/** Built-in drivers by name (chapter 10). */
export const DRIVERS = { local: createLocalDriver, r2: createR2Driver } as const;
export type DriverName = keyof typeof DRIVERS;
