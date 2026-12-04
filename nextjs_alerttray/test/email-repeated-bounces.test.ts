import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { repeatedBounceRule, isSenderOrMessageFailure } from '../lib/delivery/email-failure-policy';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

test('repeated bounce thresholds', async t => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const ago = (...offsets: number[]) => offsets.map(offset => now - offset);

  await t.test('three bounces spread over at least a day stop sending', () => {
    assert.equal(repeatedBounceRule(ago(2 * DAY, DAY, 0), now), 'spread');
    assert.equal(repeatedBounceRule(ago(DAY + HOUR, 2 * HOUR, HOUR), now), 'spread');
    assert.equal(repeatedBounceRule(ago(20 * DAY, 10 * DAY, 0), now), 'spread');
  });

  await t.test('fewer than three, or three within one day, do not', () => {
    assert.equal(repeatedBounceRule([], now), null);
    assert.equal(repeatedBounceRule(ago(5 * DAY, 0), now), null);
    assert.equal(repeatedBounceRule(ago(DAY - 1, HOUR, 0), now), null);
  });

  await t.test('more than ten within any 24 hours stop sending', () => {
    const tenInADay = Array.from({ length: 10 }, (_, i) => now - i * HOUR);
    assert.equal(repeatedBounceRule(tenInADay, now), null);
    assert.equal(repeatedBounceRule([...tenInADay, now - 10 * HOUR], now), 'burst');
    // Eleven in a rolling 24h window that straddles midnight.
    const straddling = Array.from({ length: 11 }, (_, i) => Date.parse('2026-12-03T18:00:00Z') + i * HOUR);
    assert.equal(repeatedBounceRule(straddling, now), 'burst');
  });

  await t.test('bounces older than 30 days are forgotten', () => {
    assert.equal(repeatedBounceRule(ago(40 * DAY, 35 * DAY, 0), now), null);
    assert.equal(repeatedBounceRule(ago(40 * DAY, 29 * DAY, 0), now), null, 'only two within the lookback');
  });

  await t.test('failures caused by our own sender or message never count', () => {
    for (const status of ['5.7.26', '5.7.23', '5.7.25', '5.1.7', '5.1.8', '5.3.4', '5.6.0']) {
      assert.equal(isSenderOrMessageFailure(status), true, status);
    }
    for (const status of ['5.2.2', '5.7.1', '5.4.1', '5.0.0', '5.1.1', '5.2.1']) {
      assert.equal(isSenderOrMessageFailure(status), false, status);
    }
  });
});

test('repeated bounces suppress the recipient for every user and worker', async t => {
  const previous = { ...process.env };
  const directory = await mkdtemp(path.join(os.tmpdir(), 'alerttray-repeated-'));
  process.env.DATABASE_PATH = directory;
  process.env.BACKGROUND_PROCESSOR_API_KEY = 'repeated-test-key';
  t.after(async () => { process.env = previous; await rm(directory, { recursive: true, force: true }); });
  const { CommandBus } = await import('../lib/cqrs/command-bus');
  const { QueryBus } = await import('../lib/cqrs/query-bus');
  const { ProjectionEngine } = await import('../lib/cqrs/projection-engine');
  const { getSystemDatabase } = await import('../lib/infrastructure/database/connection');
  const { hasSuppressedEmail, recordEmailRecipientFailure } = await import('../lib/delivery/email-suppressions');
  const { recordEmailBounce } = await import('../lib/delivery/email-bounces');
  const commands = new CommandBus();
  const queries = new QueryBus();
  const projection = new ProjectionEngine();
  const project = async () => { await projection.start(); projection.stop(); };
  t.after(() => projection.stop());
  const userId = randomUUID();

  const sendAndBounce = async (recipient: string, status = '5.2.2') => {
    const notificationId = randomUUID();
    await commands.dispatch({ userId, aggregateId: notificationId, type: 'PushNotification', payload: {
      purposeId: 'test', title: 'Alert', message: 'Test', severity: 'low', deliveries: [{ channel: 'email', recipient }]
    } });
    await project();
    const [task] = await queries.getDeliveryTasksForNotification(notificationId);
    const originalMessageId = `<${randomUUID()}@example.com>`;
    await commands.dispatch({ userId, aggregateId: task.id, type: 'CompleteDeliveryTask', payload: {
      taskId: task.id, notificationId, channel: 'email', providerMessageId: originalMessageId
    } });
    await project();
    const report = { originalMessageId, recipient, status, diagnostic: `smtp; 552 ${status} mailbox full` };
    assert.equal(await recordEmailBounce(report), true);
    return { task, report };
  };
  const history = (recipient: string) => {
    const db = getSystemDatabase();
    try { return db.prepare('SELECT * FROM email_bounce_history WHERE recipient = ?').all(recipient) as { task_id: string; sent_at: string }[]; }
    finally { db.close(); }
  };
  const suppression = (recipient: string) => {
    const db = getSystemDatabase();
    try { return db.prepare('SELECT * FROM email_suppressions WHERE recipient = ?').get(recipient) as { reason: string; diagnostic: string } | undefined; }
    finally { db.close(); }
  };
  const fail = (recipient: string, sentAt: Date, status = '5.2.2') =>
    recordEmailRecipientFailure({ recipient, status, diagnostic: `550 ${status}` }, randomUUID(), sentAt);

  await t.test('matched bounces are recorded once per delivery, at the send time', async () => {
    const recipient = `${randomUUID()}@example.com`;
    const { task, report } = await sendAndBounce(recipient);
    await recordEmailBounce(report);
    const rows = history(recipient);
    assert.equal(rows.length, 1, 'a repeated notice for the same message counts once');
    const sent = (await queries.getDeliveryTaskById(task.id))!.completedAt!;
    assert.equal(rows[0].sent_at, sent.toISOString());
    assert.equal(hasSuppressedEmail([recipient]), false);
  });

  await t.test('three soft bounces over a couple of days stop sending', async () => {
    const recipient = `${randomUUID()}@example.com`;
    fail(recipient, new Date(Date.now() - 2 * DAY));
    fail(recipient, new Date(Date.now() - DAY));
    assert.equal(hasSuppressedEmail([recipient]), false);
    await sendAndBounce(recipient);
    assert.equal(hasSuppressedEmail([recipient.toUpperCase()]), true);
    assert.equal(suppression(recipient)?.reason, 'repeated_bounces');
    assert.match(suppression(recipient)!.diagnostic, /^3 bounces in 30 days; last: smtp; 552 5\.2\.2/);
  });

  await t.test('three on the same day do not, but more than ten in a day do', async () => {
    const recipient = `${randomUUID()}@example.com`;
    for (let i = 0; i < 10; i++) fail(recipient, new Date(Date.now() - i * HOUR));
    assert.equal(hasSuppressedEmail([recipient]), false);
    fail(recipient, new Date(Date.now() - 10 * HOUR));
    assert.equal(hasSuppressedEmail([recipient]), true);
    assert.equal(suppression(recipient)?.reason, 'bounce_burst');
  });

  await t.test('a backlog of old notices read together is judged by send time', async () => {
    const recipient = `${randomUUID()}@example.com`;
    for (let i = 0; i < 12; i++) fail(recipient, new Date(Date.now() - (40 + i) * DAY));
    assert.equal(hasSuppressedEmail([recipient]), false);
  });

  await t.test('sender, authentication and content failures never count', async () => {
    const recipient = `${randomUUID()}@example.com`;
    for (let i = 0; i < 12; i++) fail(recipient, new Date(Date.now() - i * 4 * HOUR), '5.7.26');
    assert.equal(hasSuppressedEmail([recipient]), false);
    assert.equal(history(recipient).length, 0);
  });

  await t.test('migration rebuilds bounce history and blocks from past events', async () => {
    const recipient = `${randomUUID()}@example.com`;
    for (let i = 0; i < 11; i++) await sendAndBounce(recipient);
    const removed = `${randomUUID()}@example.com`;
    const { task } = await sendAndBounce(removed, '5.1.1');
    const db = getSystemDatabase();
    db.exec(`DELETE FROM email_suppressions WHERE recipient = '${removed}'; DROP TABLE email_bounce_history;`);
    db.exec(`DELETE FROM email_suppressions WHERE recipient = '${recipient}'`);
    db.close();
    assert.equal(hasSuppressedEmail([recipient]), true, 'eleven bounces in a day, rebuilt from events');
    assert.equal(history(recipient).length, 11);
    assert.equal(history(removed)[0]?.task_id, task.id);
    assert.equal(hasSuppressedEmail([removed]), false, 'a hard block an operator removed is not re-added');
  });
});
