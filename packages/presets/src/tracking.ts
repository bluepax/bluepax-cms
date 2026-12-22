// The `tracking` section of the instance configuration (docs/spec/README.md chapter 3, "运营";
// chapter 13, "追踪"; docs/adr/0035): what the frontend needs to output tracking code. The CMS
// only stores and hands it out with `GET /site`; the admin never loads any of it.
import { z } from 'zod';

/** Custom head and body code: 20 KB each (UTF-8). */
export const TRACKING_CODE_MAX_BYTES = 20 * 1024;
/** Hosts the frontend's Content-Security-Policy lets tracking code reach. */
export const TRACKING_CSP_DOMAINS_MAX = 50;
/** Where a GTM container loads from; allowed without being listed once a container ID is set. */
export const GTM_ORIGIN = 'https://www.googletagmanager.com';

const GTM_CONTAINER_ID = /^GTM-[A-Z0-9]{4,12}$/;
const EVENT_KEY = /^[a-z][a-z0-9_]*$/;
const HOST_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const HTTPS = 'https://';

/** `GTM-` and 4 to 12 capital letters or digits; lowercase input is raised. Null if it is not one. */
export function gtmContainerId(value: string): string | null {
  const id = value.trim().toUpperCase();
  return GTM_CONTAINER_ID.test(id) ? id : null;
}

/**
 * One allowed host as a CSP source: `https://host`, with `*.` for every subdomain and a port if
 * given. Only https hosts: no bare `*`, no other scheme, no path, no CSP keyword, no IP
 * address. Null for anything else.
 */
export function cspDomain(value: string): string | null {
  let rest = value.trim().toLowerCase();
  if (rest.startsWith(HTTPS)) rest = rest.slice(HTTPS.length);
  if (rest.length === 0 || rest.length > 260) return null;
  let port = '';
  const colon = rest.lastIndexOf(':');
  if (colon !== -1) {
    port = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return null;
  }
  const wildcard = rest.startsWith('*.');
  const host = wildcard ? rest.slice(2) : rest;
  if (host.length > 253) return null;
  const labels = host.split('.');
  if (labels.length < 2 || !labels.every((label) => HOST_LABEL.test(label))) return null;
  // A numeric last label would be an IP address.
  if (!/[a-z]/.test(labels.at(-1) ?? '')) return null;
  return `${HTTPS}${wildcard ? '*.' : ''}${host}${port ? `:${port}` : ''}`;
}

/** Why a piece of custom code cannot be stored, or null. It is never sanitised or rewritten. */
export function trackingCodeIssue(code: string): 'too_long' | 'control_characters' | null {
  if (new TextEncoder().encode(code).length > TRACKING_CODE_MAX_BYTES) return 'too_long';
  for (let i = 0; i < code.length; i++) {
    const c = code.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) {
      return 'control_characters';
    }
  }
  return null;
}

/** Whether custom code names the container that is already set, so GTM would load twice. */
export function repeatsContainer(code: string, containerId: string): boolean {
  return containerId !== '' && code.toUpperCase().includes(containerId);
}

const code = z
  .string()
  .transform((value) => (value.trim() === '' ? '' : value))
  .superRefine((value, ctx) => {
    const issue = trackingCodeIssue(value);
    if (issue === 'too_long') {
      ctx.addIssue({ code: 'custom', message: 'must be at most 20 KB' });
    } else if (issue) {
      ctx.addIssue({ code: 'custom', message: 'must not contain control characters' });
    }
  })
  .default('');

export const trackingConfigSchema = z
  .strictObject({
    /** Empty: no container. */
    gtmContainerId: z
      .string()
      .transform((value, ctx) => {
        if (value.trim() === '') return '';
        const id = gtmContainerId(value);
        if (id === null) {
          ctx.addIssue({ code: 'custom', message: 'must look like GTM-XXXXXXX' });
          return z.NEVER;
        }
        return id;
      })
      .default(''),
    /** Output as it is before `</head>`. */
    headCode: code,
    /** Output as it is right after `<body>`. */
    bodyCode: code,
    /**
     * Conversion events switched off. The events come from the manifests of the active modules
     * and are on unless listed here, so a module that arrives later starts with its events on;
     * keys of modules that are off stay listed.
     */
    disabledEvents: z
      .array(z.string().regex(EVENT_KEY, 'must be an event key such as im_click'))
      .max(200)
      .default([])
      .transform((keys) => [...new Set(keys)].sort()),
    /** Hosts for the frontend's Content-Security-Policy, as `https://host` sources. */
    cspDomains: z
      .array(
        z.string().transform((value, ctx) => {
          const source = cspDomain(value);
          if (source === null) {
            ctx.addIssue({
              code: 'custom',
              message: 'must be an https host such as www.example.com or *.example.com',
            });
            return z.NEVER;
          }
          return source;
        }),
      )
      .default([])
      .transform((sources) => [...new Set(sources)])
      .refine((sources) => sources.length <= TRACKING_CSP_DOMAINS_MAX, 'at most 50 hosts'),
  })
  .prefault({});

export type TrackingConfig = z.output<typeof trackingConfigSchema>;
