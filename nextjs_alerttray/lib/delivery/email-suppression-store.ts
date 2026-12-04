import type Database from 'better-sqlite3';
import {
  isPermanentRecipientFailure, isSenderOrMessageFailure, repeatedBounceRule, REPEATED_BOUNCE_POLICY,
  type EmailRecipientFailure
} from './email-failure-policy';

export interface ApplyFailureOptions {
  now?: number;
  /** False when replaying history into an existing block list: hard failures recorded
   * before were already blocked, and an operator may have removed some since. */
  suppressPermanent?: boolean;
}

/** Applies one recipient failure inside the caller's transaction. Shared with the
 * system-database migration, so this module must not import the connection module. */
export function applyEmailRecipientFailure(
  db: Database.Database, failure: EmailRecipientFailure, taskId: string, sentAt: string,
  { now = Date.now(), suppressPermanent = true }: ApplyFailureOptions = {}
): void {
  const recipient = failure.recipient.trim().toLowerCase();
  if (isSenderOrMessageFailure(failure.status)) return;
  db.prepare(`
    INSERT OR IGNORE INTO email_bounce_history (recipient, task_id, status, diagnostic, sent_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(recipient, taskId, failure.status, failure.diagnostic, sentAt);
  const suppress = (reason: string, diagnostic: string) => db.prepare(`
    INSERT OR IGNORE INTO email_suppressions (recipient, status, diagnostic, source_task_id, created_at, reason)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(recipient, failure.status, diagnostic, taskId, new Date(now).toISOString(), reason);

  if (isPermanentRecipientFailure(failure.status)) {
    if (suppressPermanent) suppress('permanent_failure', failure.diagnostic);
    return;
  }
  const since = new Date(now - REPEATED_BOUNCE_POLICY.lookbackMs).toISOString();
  const times = (db.prepare(`
    SELECT sent_at FROM email_bounce_history WHERE recipient = ? AND sent_at >= ?
  `).all(recipient, since) as { sent_at: string }[]).map(row => Date.parse(row.sent_at));
  const rule = repeatedBounceRule(times, now);
  if (rule) {
    suppress(rule === 'spread' ? 'repeated_bounces' : 'bounce_burst',
      `${times.length} bounces in ${REPEATED_BOUNCE_POLICY.lookbackMs / 86_400_000} days; last: ${failure.diagnostic}`.slice(0, 1000));
  }
}
