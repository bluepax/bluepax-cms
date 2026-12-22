import { SlidingWindowLimiter } from '../../security/rate-limit.ts';

/** Login attempts per client IP: 20 per 10 minutes (chapter 25, "限速"). */
export const loginLimiter = new SlidingWindowLimiter(20, 10 * 60 * 1000);

/** Setup wizard submissions per client IP, so the install token cannot be guessed. */
export const setupLimiter = new SlidingWindowLimiter(10, 10 * 60 * 1000);

/** Requests for a password reset link per client IP: 10 per 10 minutes (chapter 25). */
export const resetLimiter = new SlidingWindowLimiter(10, 10 * 60 * 1000);

/** Test mails per admin: the button sends one at once each time (docs/adr/0043). */
export const testMailLimiter = new SlidingWindowLimiter(10, 10 * 60 * 1000);
