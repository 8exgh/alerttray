import { getSystemDatabase } from '@/lib/infrastructure/database/connection';
import type { EmailRecipientFailure } from './email-failure-policy';
import { applyEmailRecipientFailure } from './email-suppression-store';

/**
 * Records a recipient failure (bounce or SMTP RCPT TO rejection) and, when the
 * policy says so, blocks the address globally: across users and workers, no expiry.
 * `sentAt` is when the failed message was sent; repeated-bounce windows use it so a
 * batch of old notices arriving together does not look like a burst.
 */
export function recordEmailRecipientFailure(failure: EmailRecipientFailure, taskId: string, sentAt: Date = new Date()): void {
  const db = getSystemDatabase();
  try {
    db.transaction(() => applyEmailRecipientFailure(db, failure, taskId, sentAt.toISOString()))();
  } finally { db.close(); }
}

export function hasSuppressedEmail(recipients: string[]): boolean {
  const db = getSystemDatabase();
  try {
    const lookup = db.prepare('SELECT 1 FROM email_suppressions WHERE recipient = ?');
    return recipients.some(recipient => !!lookup.get(recipient.trim().toLowerCase()));
  } finally { db.close(); }
}
