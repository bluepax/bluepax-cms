// See https://svelte.dev/docs/kit/types#app.d.ts
import type { Site } from '@bluepax/cms-client';

interface DocumentLanguage {
  lang: string;
  dir: 'ltr' | 'rtl';
}

declare global {
  namespace App {
    interface Error {
      message: string;
      /** e.g. `preview_expired`, so the error page can explain it in the visitor's language. */
      code?: string;
    }
    interface Locals {
      /**
       * Language and direction written into app.html by hooks.server.ts: the content's (set by
       * a page load, e.g. a preview) wins over the layout's guess from the first path segment.
       * Layout and page loads run in parallel, so they write separate fields.
       */
      layoutLanguage?: DocumentLanguage;
      contentLanguage?: DocumentLanguage;
      /** Seconds for `Retry-After` when the CMS is unavailable (503). */
      retryAfter?: number;
      /** Origins the media URLs start with (CMS and R2), for the Content-Security-Policy. */
      mediaOrigins?: string[];
      /** `tracking` of the site as the layout loaded it; null while the module is off. */
      tracking?: Site['tracking'];
      /** The attribution cookie was set: the response is for this visitor only. */
      visitNoted?: boolean;
      /** The answer is a 301 from the CMS's redirect table, to be reported as a hit. */
      redirectHit?: boolean;
    }
    interface PageData {
      site?: Site;
      /** Address per published language of the content shown; null when there is none. */
      alternates?: Record<string, string> | null;
    }
    // interface PageState {}
    // interface Platform {}
  }
}

export {};
