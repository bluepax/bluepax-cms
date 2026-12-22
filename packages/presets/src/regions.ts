// The `regions` section of the instance configuration (docs/spec/README.md chapter 3, "区域";
// chapter 9, "区域与分部"; docs/adr/0036): the relation types an office can have, e.g. subsidiary
// or distributor. They are a dictionary of the instance, so a config file rebuilds them; regions
// and offices themselves are site data and are entered in the admin.
import { z } from 'zod';

/** Most relation types of an instance. */
export const RELATION_TYPES_MAX = 50;
export const RELATION_TYPE_LABEL_MAX_LENGTH = 100;

const RELATION_TYPE_KEY = /^[a-z][a-z0-9-]{0,39}$/;

/** A relation type key: lowercase Latin letters, digits and hyphens, starting with a letter. */
export function isRelationTypeKey(value: string): boolean {
  return RELATION_TYPE_KEY.test(value);
}

const relationType = z.strictObject({
  key: z.string().regex(RELATION_TYPE_KEY),
  /** Name per content language. */
  label: z.record(z.string(), z.string().trim().max(RELATION_TYPE_LABEL_MAX_LENGTH)).default({}),
});

export const regionsConfigSchema = z
  .strictObject({
    relationTypes: z.array(relationType).max(RELATION_TYPES_MAX).default([]),
  })
  .prefault({});

export interface RelationType {
  key: string;
  /** Name per content language, in the order of the content languages; empty names are left out. */
  label: Record<string, string>;
}

export interface RegionsConfig {
  relationTypes: RelationType[];
}
