// Every module registers its manifest here; the rest of the app only reads the registry.
import { ModuleRegistry } from '@bluepax/core';
import { aiModule } from './modules/ai/manifest.ts';
import { apiModule } from './modules/api/manifest.ts';
import { catalogModule } from './modules/catalog/manifest.ts';
import { inquiriesModule } from './modules/inquiries/manifest.ts';
import { insightsModule } from './modules/insights/manifest.ts';
import { mediaModule } from './modules/media/manifest.ts';
import { pagesModule } from './modules/pages/manifest.ts';
import { postsModule } from './modules/posts/manifest.ts';
import { regionsModule } from './modules/regions/manifest.ts';
import { seoModule } from './modules/seo/manifest.ts';
import { siteModule } from './modules/site/manifest.ts';
import { trackingModule } from './modules/tracking/manifest.ts';
import { usersModule } from './modules/users/manifest.ts';

export const registry = new ModuleRegistry()
  .register(mediaModule)
  .register(pagesModule)
  .register(postsModule)
  .register(catalogModule)
  .register(inquiriesModule)
  // Before the settings in the admin menu.
  .register(seoModule)
  .register(insightsModule)
  .register(aiModule)
  .register(regionsModule)
  .register(trackingModule)
  .register(siteModule)
  // After settings in the admin menu.
  .register(apiModule)
  .register(usersModule);

/** Migration sets in dependency order: `core` first, then the modules that own tables. */
export function migrationSetNames(): string[] {
  return registry.order().flatMap((m) => (m.migrations ? [m.migrations] : []));
}
