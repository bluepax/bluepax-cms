// Tells the outside about an inquiry (docs/spec/README.md chapter 11, "邮件"; docs/adr/0045, 0046),
// in the transaction that stores it or, for one the honeypot stopped, that first takes it out of
// the spam. Both ways come through here, once per inquiry and never for spam: whatever else is
// to hear of a new inquiry belongs in this function, as the pushes do (docs/adr/0048).
import type { Executor } from '@bluepax/db';
import { queueMail } from '../../mail/outbox.ts';
import type { RoutingResult } from './routing.ts';
import { queueInquiryWebhooks } from './webhooks/deliveries.ts';

/** `told`: an address that gets another mail about the inquiry at the same moment. */
export async function announceInquiry(
  tx: Executor,
  inquiryId: string,
  route: RoutingResult,
  told?: string,
): Promise<void> {
  for (const { to, locale } of route.recipients) {
    if (to.toLowerCase() === told?.toLowerCase()) continue;
    await queueMail(tx, { kind: 'inquiry_received', to, locale, params: { inquiryId } });
  }
  // Every enabled address gets every inquiry, whatever the rule (docs/adr/0048).
  await queueInquiryWebhooks(tx, inquiryId);
}
