import { error } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import type { PageServerLoad } from './$types';

// An admin address that matches no other route: a 404 inside the admin shell. Anonymous
// visitors never get here, the guard in hooks.server.ts sends them to the login page first, so
// they cannot tell existing admin addresses from others.
export const load: PageServerLoad = () => error(404, m.error_not_found());
