import type { LayoutServerLoad } from './$types';

// Whether someone is logged in, for the error page outside the admin shell (+error.svelte).
export const load: LayoutServerLoad = ({ locals }) => ({ signedIn: locals.user !== null });
