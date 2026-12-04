/** Recipient failures that justify stopping future sends, not just this message.
 * https://www.iana.org/assignments/smtp-enhanced-status-codes/
 */
export function isPermanentRecipientFailure(status: string): boolean {
  return ['5.1.1', '5.1.2', '5.1.3', '5.1.6', '5.1.10', '5.2.1'].includes(status);
}

export interface EmailRecipientFailure {
  recipient: string;
  status: string;
  diagnostic: string;
}

export function parseEmailRecipientFailure(input: unknown): EmailRecipientFailure | null {
  if (!input || typeof input !== 'object') return null;
  const { recipient, status, diagnostic } = input as Record<string, unknown>;
  if (typeof recipient !== 'string' || recipient.length > 320 ||
      !/^[^\s<>@]+@[^\s<>@]+$/.test(recipient) ||
      typeof status !== 'string' || !/^5\.\d{1,3}\.\d{1,3}$/.test(status) ||
      typeof diagnostic !== 'string' || diagnostic.length > 1000) return null;
  return { recipient: recipient.toLowerCase(), status,
    diagnostic: diagnostic.replace(/[\x00-\x1f\x7f]/g, ' ') };
}

const HOUR_MS = 60 * 60 * 1000;

/** Bounces that are not hard failures still stop future sends once they keep recurring.
 * Either rule suppresses: `spread.count` bounces whose first and last are at least
 * `spread.minSpanMs` apart, or more than `burst.maxCount` bounces within any `burst.windowMs`.
 * Only bounces within `lookbackMs` count; each delivery task counts once.
 */
export const REPEATED_BOUNCE_POLICY = {
  lookbackMs: 30 * 24 * HOUR_MS,
  spread: { count: 3, minSpanMs: 24 * HOUR_MS },
  burst: { maxCount: 10, windowMs: 24 * HOUR_MS }
} as const;

/** Failures caused by our own sender identity or message rather than the recipient
 * (bad sender address, oversized/malformed message, SPF/DKIM/DMARC/auth problems).
 * A broken sending setup must not permanently block every recipient.
 */
export function isSenderOrMessageFailure(status: string): boolean {
  const [, subject, detail] = status.split('.').map(Number);
  return subject === 6 ||
    (subject === 1 && (detail === 7 || detail === 8)) ||
    (subject === 3 && detail === 4) ||
    (subject === 7 && [7, 8, 9, 23, 24, 25, 26, 27].includes(detail));
}

export type RepeatedBounceRule = 'spread' | 'burst';

/** `bounceTimes` are the send times (ms) of distinct bounced deliveries to one recipient. */
export function repeatedBounceRule(bounceTimes: number[], now = Date.now()): RepeatedBounceRule | null {
  const { lookbackMs, spread, burst } = REPEATED_BOUNCE_POLICY;
  const times = bounceTimes.filter(time => time >= now - lookbackMs && time <= now).sort((a, b) => a - b);
  if (times.length >= spread.count && times[times.length - 1] - times[0] >= spread.minSpanMs) return 'spread';
  for (let start = 0, end = 0; end < times.length; end++) {
    while (times[end] - times[start] >= burst.windowMs) start++;
    if (end - start + 1 > burst.maxCount) return 'burst';
  }
  return null;
}
