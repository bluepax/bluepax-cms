import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import * as ai from './schema/ai.ts';
import * as api from './schema/api.ts';
import * as catalog from './schema/catalog.ts';
import * as core from './schema/core.ts';
import * as inquiries from './schema/inquiries.ts';
import * as insights from './schema/insights.ts';
import * as media from './schema/media.ts';
import * as pages from './schema/pages.ts';
import * as posts from './schema/posts.ts';
import * as regions from './schema/regions.ts';
import * as seo from './schema/seo.ts';
import * as site from './schema/site.ts';

export * from './backup.ts';
export * from './migrate.ts';
export * from './queries.ts';
export * as schema from './schema/index.ts';
export {
  DELIVERY_SCOPES,
  MANAGEMENT_SCOPES,
  TOKEN_KINDS,
  type DeliveryScope,
  type ManagementScope,
  type TokenKind,
} from './schema/api.ts';
export {
  AI_PROVIDER_KINDS,
  AI_PURPOSES,
  AI_TRANSLATION_TYPES,
  type AiAltSuggestion,
  type AiCallStatus,
  type AiTranslationStatus,
  type AiTranslationType,
  type AiBriefGrounding,
  type AiBriefOrigin,
  type AiModel,
  type AiProviderKind,
  type AiProviderSource,
  type AiPurpose,
} from './schema/ai.ts';
export type { WebhookAttempt, WebhookDeliveryStatus } from './schema/api.ts';
export { SPEC_TYPES, type ItemDownload, type SpecType } from './schema/catalog.ts';
export type { DraftStatus, MailStatus, ScheduleStatus } from './schema/core.ts';
export {
  INQUIRY_DELIVERY_KINDS,
  INQUIRY_STATUSES,
  INQUIRY_WEBHOOK_TEMPLATES,
  ROUTING_CONDITIONS,
  type InquiryCatalogItem,
  type InquiryDeliveryKind,
  type InquiryWebhookTemplate,
  type InquiryEntity,
  type InquiryOffice,
  type InquiryStatus,
  type RoutingCondition,
  type TurnstileState,
} from './schema/inquiries.ts';
export type {
  StorageCheckAddress,
  StorageCheckEnd,
  StorageCheckPage,
  StorageCheckProblem,
  StorageCheckResult,
  StorageCheckSource,
  VerificationProblem,
  VerificationResult,
} from './schema/media.ts';
export type { ContentStatus, SeoFields, TextSource } from './schema/pages.ts';
export type { PostSource, RichTextJson } from './schema/posts.ts';
export { OFFICE_LINK_TYPES, type OfficeLinkType } from './schema/regions.ts';
export {
  CRAWLER_PURPOSES,
  CRAWLER_VERIFY_METHODS,
  REDIRECT_SOURCES,
  REDIRECT_STATUSES,
  type CrawlerPurpose,
  type CrawlerVerifyMethod,
  type RedirectSource,
  type RedirectStatus,
} from './schema/seo.ts';
export type { AddressLines, Localized } from './schema/site.ts';

export const fullSchema = {
  ...core,
  ...site,
  ...media,
  ...pages,
  ...posts,
  ...seo,
  ...api,
  ...regions,
  ...catalog,
  ...inquiries,
  ...insights,
  ...ai,
};
export type Database = NodePgDatabase<typeof fullSchema>;
/** A database or a transaction on it; functions that write take this so callers can group writes. */
export type Executor = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

export type Pool = pg.Pool;

export function createPool(connectionString: string, max = 10): Pool {
  return new pg.Pool({ connectionString, max });
}

export function createDatabase(pool: pg.Pool): Database {
  return drizzle({ client: pool, schema: fullSchema });
}

/** Returns true when the database answers a trivial query. */
export async function ping(pool: pg.Pool): Promise<boolean> {
  try {
    await pool.query('select 1');
    return true;
  } catch {
    return false;
  }
}
