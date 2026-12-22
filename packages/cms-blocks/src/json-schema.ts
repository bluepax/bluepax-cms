// JSON Schemas of the blocks and of rich text (docs/spec/README.md chapters 7 and 17), generated
// from the Zod schemas, which stay the single definition (docs/adr/0009, 0012). They describe the
// data as the Delivery API returns it, defaults filled in; the rich text schema is the one with
// catalog item cards, which the fields that cannot hold them never contain. `GET /schema/blocks`
// serves them; the published package ships the same output as files (`dist/schemas/`,
// scripts/build.ts).
import { z } from 'zod';
import { blockSchemas } from './blocks.ts';
import { BLOCK_KEYS, type BlockKey } from './keys.ts';
import { richTextWithCardsSchema } from './rich-text.ts';

export type JsonSchema = Record<string, unknown>;

const options = { io: 'output', unrepresentable: 'any', target: 'draft-2020-12' } as const;

let cache: { richText: JsonSchema; blocks: Record<BlockKey, JsonSchema> } | undefined;

function all() {
  cache ??= {
    richText: z.toJSONSchema(richTextWithCardsSchema, options) as JsonSchema,
    blocks: Object.fromEntries(
      BLOCK_KEYS.map((key) => [key, z.toJSONSchema(blockSchemas[key], options) as JsonSchema]),
    ) as Record<BlockKey, JsonSchema>,
  };
  return cache;
}

/** The rich text schema and the schemas of the given blocks, in the order of the spec's table. */
export function blockJsonSchemas(keys: readonly BlockKey[] = BLOCK_KEYS): {
  richText: JsonSchema;
  blocks: Partial<Record<BlockKey, JsonSchema>>;
} {
  const { richText, blocks } = all();
  return {
    richText,
    blocks: Object.fromEntries(
      BLOCK_KEYS.filter((k) => keys.includes(k)).map((k) => [k, blocks[k]]),
    ),
  };
}
