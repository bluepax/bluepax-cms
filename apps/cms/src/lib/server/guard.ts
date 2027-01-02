// Permission checks for admin routes. UI and API refuse alike (chapter 28).
import { error, redirect } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { readZonedInput } from '#lib/time.ts';
import { can, permissionModule, type AuthUser } from './modules/users/auth.ts';

export function requireUser(locals: App.Locals): AuthUser {
  if (!locals.user) redirect(303, '/login');
  return locals.user;
}

export function requirePermission(locals: App.Locals, permission: string): AuthUser {
  const user = requireUser(locals);
  // A module that is switched off has no pages and no actions (chapter 4, "模块开关").
  if (user.inactiveModules?.has(permissionModule(permission))) error(404, m.error_not_found());
  if (!can(user, permission)) error(403, m.forbidden());
  return user;
}

/** Only same-site relative paths, so `next` cannot redirect elsewhere. */
export function safeNext(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) {
    return '/';
  }
  return value;
}

/** Form fields as trimmed strings. */
export function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * The time of a scheduled publication (docs/adr/0021): what the input said, on the clocks of the
 * zone the form was shown in. The form names the zone, so a zone that changed since, in another
 * tab or on the way, cannot move the time, and the instant the input was filled with, so a time
 * nobody changed stays that instant (docs/adr/0090). Null when it is no time.
 */
export function scheduledInstant(form: FormData): Date | null {
  return readZonedInput(
    field(form, 'scheduleAt'),
    field(form, 'scheduleZone'),
    field(form, 'scheduleShown'),
  );
}

/** Password fields are not trimmed. */
export function secretField(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === 'string' ? value : '';
}
