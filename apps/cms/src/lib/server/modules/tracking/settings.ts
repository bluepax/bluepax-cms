// Settings of the tracking module (docs/spec/README.md chapter 8, "追踪"; docs/adr/0035): the
// GTM container ID, custom head and body code, the conversion event switches and the hosts for
// the frontend's Content-Security-Policy. They are the `tracking` section of the instance
// configuration, edited by admins only and sent with `GET /site` while the module is on. The
// CMS never outputs or runs any of it: the frontend does.
import type { ModuleId, ModuleRegistry } from '@bluepax/core';
import type { Database } from '@bluepax/db';
import { GTM_ORIGIN, repeatsContainer, type TrackingConfig } from '@bluepax/presets';
import { audit } from '../../audit.ts';
import { exportInstanceConfig, updateInstanceConfig } from '../../instance.ts';
import { emitSiteUpdated } from '../../webhooks/outbox.ts';
import type { Actor } from '../site/settings.ts';
import { configInputError } from '../site/values.ts';

/** The module's only permission: settings, so admins only (chapter 12). */
export const TRACKING_PERMISSION = 'tracking.manage';

export interface ConversionEventSwitch {
  key: string;
  /** Message key of the event's name in the admin. */
  label: string;
  module: ModuleId;
  enabled: boolean;
}

/** The conversion events of the active modules, each with its switch. */
export function conversionEventSwitches(
  tracking: Pick<TrackingConfig, 'disabledEvents'>,
  registry: ModuleRegistry,
  active: ReadonlySet<ModuleId>,
): ConversionEventSwitch[] {
  const disabled = new Set(tracking.disabledEvents);
  return registry
    .all()
    .filter((manifest) => active.has(manifest.id))
    .flatMap((manifest) =>
      (manifest.conversionEvents ?? []).map((event) => ({
        key: event.key,
        label: event.label,
        module: manifest.id,
        enabled: !disabled.has(event.key),
      })),
    );
}

export interface SiteTracking {
  gtmContainerId: string | null;
  headCode: string;
  bodyCode: string;
  events: string[];
  cspDomains: string[];
}

/**
 * What `GET /site` gives as `tracking`: the events that are on, and the allowed hosts with
 * GTM's own in front once a container ID is set.
 */
export function siteTracking(
  tracking: TrackingConfig,
  registry: ModuleRegistry,
  active: ReadonlySet<ModuleId>,
): SiteTracking {
  const domains = tracking.gtmContainerId
    ? [GTM_ORIGIN, ...tracking.cspDomains]
    : tracking.cspDomains;
  return {
    gtmContainerId: tracking.gtmContainerId || null,
    headCode: tracking.headCode,
    bodyCode: tracking.bodyCode,
    events: conversionEventSwitches(tracking, registry, active)
      .filter((event) => event.enabled)
      .map((event) => event.key),
    cspDomains: [...new Set(domains)],
  };
}

export async function readTracking(db: Database): Promise<TrackingConfig> {
  return (await exportInstanceConfig(db)).tracking;
}

export interface TrackingInput {
  gtmContainerId: string;
  headCode: string;
  bodyCode: string;
  /** Keys of the listed events that are ticked. */
  events: string[];
  /** One host per entry, as typed. */
  cspDomains: string[];
}

/** Custom code that names the container that is set: GTM would load twice. */
export type TrackingWarning = 'head_repeats_container' | 'body_repeats_container';

export function trackingWarnings(tracking: TrackingConfig): TrackingWarning[] {
  const warnings: TrackingWarning[] = [];
  if (repeatsContainer(tracking.headCode, tracking.gtmContainerId)) {
    warnings.push('head_repeats_container');
  }
  if (repeatsContainer(tracking.bodyCode, tracking.gtmContainerId)) {
    warnings.push('body_repeats_container');
  }
  return warnings;
}

/**
 * Saves the tracking settings. The events listed to the admin are those of the active modules:
 * the ones left unticked are switched off, and switches of events that are not listed now
 * (their module is off) stay as they were. Invalid input throws an InvalidInputError naming
 * the fields. Custom code that repeats the container ID is saved all the same and comes back
 * as a warning (chapter 8). A change is audited (field names only, never the code) and
 * announced as `site.updated`.
 */
export async function saveTracking(
  db: Database,
  registry: ModuleRegistry,
  active: ReadonlySet<ModuleId>,
  input: TrackingInput,
  actor: Actor,
): Promise<{ tracking: TrackingConfig; warnings: TrackingWarning[] }> {
  const listed = conversionEventSwitches({ disabledEvents: [] }, registry, active).map(
    (e) => e.key,
  );
  const ticked = new Set(input.events);
  return db.transaction(async (tx) => {
    let result: Awaited<ReturnType<typeof updateInstanceConfig>>;
    try {
      result = await updateInstanceConfig(tx, (config) => ({
        ...config,
        tracking: {
          gtmContainerId: input.gtmContainerId,
          headCode: input.headCode,
          bodyCode: input.bodyCode,
          disabledEvents: [
            ...config.tracking.disabledEvents.filter((key) => !listed.includes(key)),
            ...listed.filter((key) => !ticked.has(key)),
          ],
          cspDomains: input.cspDomains,
        },
      }));
    } catch (error) {
      configInputError(error, 'tracking');
    }
    const { before, after } = result;
    if (result.changed.includes('tracking')) {
      const fields = (Object.keys(after.tracking) as (keyof TrackingConfig)[]).filter(
        (key) => JSON.stringify(before.tracking[key]) !== JSON.stringify(after.tracking[key]),
      );
      await audit(tx, {
        action: 'tracking.update',
        actorId: actor.id,
        targetType: 'settings',
        targetId: 'tracking',
        details: {
          changed: fields,
          gtmContainerId: after.tracking.gtmContainerId,
          cspDomains: after.tracking.cspDomains,
          disabledEvents: after.tracking.disabledEvents,
        },
        ip: actor.ip,
      });
      await emitSiteUpdated(tx);
    }
    return { tracking: after.tracking, warnings: trackingWarnings(after.tracking) };
  });
}
