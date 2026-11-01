import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrateCore, migrate } from '../../src/db.js';
import { matchRule, extractAmount, extractCadence, extractRenewalDate, extractPlan } from '../../src/skills/subscriptions/rules.js';
import define from '../../src/skills/subscriptions/index.js';

test('merchant rules and extractors', () => {
  assert.equal(matchRule({ sender_email: 'no_reply@email.apple.com', subject: 'Your receipt from Apple.' }).rule.merchant, 'apple');
  assert.equal(matchRule({ sender_email: 'no_reply@email.apple.com', subject: 'Your Subscription is Expiring' }).rule.kind, 'expiring');
  assert.equal(matchRule({ sender_email: 'microsoft-noreply@microsoft.com', subject: 'Action required: Pay your past due invoice to avoid online service interruption' }).rule.kind, 'past_due');
  assert.equal(matchRule({ sender_email: 'no-reply-2U@mail.anthropic.com', subject: 'Your subscription access has been paused' }).rule.kind, 'past_due');
  assert.equal(matchRule({ sender_email: 'message-service@sender.zohobooks.com', subject: 'New auto-generated invoice' }).excluded, true);
  assert.equal(matchRule({ sender_email: 'friend@example.com', subject: 'receipt' }), null);
  assert.deepEqual(extractAmount('iCloud+ with 50 GB of storage (Monthly) Renews 1 February 2025 US$10.00 Billing'), { amount: 10, currency: 'USD', provenance: 'EXTRACTED' });
  assert.deepEqual(extractAmount('Invoice IN-00000001: $0.00 due January 1, 2025'), { amount: 0, currency: 'USD', provenance: 'EXTRACTED' });
  assert.equal(extractAmount('Subtotal $5.00 Tax $0.50 Total $5.50').amount, 5.5);
  assert.equal(extractAmount('Paid ZMW 1,000.00 for Claude Pro Max').amount, 1000);
  assert.equal(extractCadence('Annual Plan (Mac + iOS) (1 year) US$20.00/year'), 'annual');
  assert.equal(extractCadence('iCloud+ with 50 GB (Monthly)'), 'monthly');
  assert.equal(extractRenewalDate('Renews 1 February 2025 US$10.00'), '2025-02-01');
  assert.equal(extractRenewalDate('renews on Feb 1, 2025'), '2025-02-01');
  assert.equal(extractPlan('Tax Invoice ... iCloud+ with 50 GB of storage (Monthly) Renews'), 'iCloud+ with 50 GB of storage (Monthly)');
  assert.equal(extractPlan('Item(s) Premium Duo Date January 2, 2025'), 'Premium Duo');
});

test('ledger: ingest fixtures → merchants, totals, renewals, flags', async () => {
  const db = new DatabaseSync(':memory:'); migrateCore(db);
  const kvStore = new Map();
  const ctx = { db, composio: { execute: async () => { throw new Error('offline'); } }, log: { info() {}, warn() {}, error() {}, debug() {} }, kv: { get: (ns, k, f) => kvStore.get(`${ns}:${k}`) ?? f, set: (ns, k, v) => kvStore.set(`${ns}:${k}`, v) } };
  const skill = define(ctx); migrate(db, skill.id, skill.migrations);
  // pre-seed FX so parse is offline-deterministic
  db.prepare("INSERT INTO subs_fx(code, rate_to_zmw, fetched_at, source) VALUES ('USD', 25, datetime('now'), 'test')").run();
  const fx = [
    { id: 'a1', sender_email: 'no_reply@email.apple.com', subject: 'Your receipt from Apple.', snippet: 'iCloud+ with 50 GB (Monthly) Renews 1 October 2026 US$10.00', ts: '2026-09-01T09:00:00Z' },
    { id: 'a2', sender_email: 'no_reply@email.apple.com', subject: 'Your receipt from Apple.', snippet: 'iCloud+ with 50 GB of storage (Monthly) Renews 1 November 2026 US$10.00', ts: '2026-10-01T09:00:00Z' },
    { id: 's1', sender_email: 'no-reply@spotify.com', subject: 'Your order confirmation for Premium Duo', snippet: 'Item(s) Premium Duo Date October 2, 2026 Total $5.00', ts: '2026-10-02T09:00:00Z' },
    { id: 'm1', sender_email: 'microsoft-noreply@microsoft.com', subject: 'Action required: Pay your past due invoice to avoid online service interruption', snippet: 'You have a past due balance.', ts: '2026-10-03T09:00:00Z' },
    { id: 'c1', sender_email: 'noreply@notify.cloudflare.com', subject: 'Your invoice is available', snippet: 'Invoice IN-00000001: $0.00 due October 20, 2026', ts: '2026-10-20T09:00:00Z' },
    { id: 'z1', sender_email: 'message-service@sender.zohobooks.com', subject: 'New auto-generated invoice for the recurring profile', snippet: 'INV-000000 Employer Ltd', ts: '2026-09-28T09:00:00Z' },
  ];
  const parsed = await skill._internal.ingest(fx);
  assert.equal(parsed, 5); // zoho excluded
  const ms = skill._internal.merchants();
  const apple = ms.find((m) => m.merchant === 'apple');
  assert.equal(apple.last_amount, 10); assert.equal(apple.cadence, 'monthly'); assert.equal(apple.cadence_provenance, 'EXTRACTED');
  assert.equal(apple.next_renewal, '2026-11-01'); assert.equal(apple.next_renewal_provenance, 'EXTRACTED');
  assert.equal(apple.monthly_zmw, Math.round(10 * 25));
  const ms365 = ms.find((m) => m.merchant === 'microsoft');
  assert.equal(ms365.status, 'past_due'); assert.ok(ms365.flags.includes('past due notice'));
  const t = skill._internal.totals();
  assert.equal(t.monthly_zmw, Math.round(10 * 25) + Math.round(5 * 25) + 0);
  const r = await skill.handle('past_due', {});
  assert.match(r.speak, /Microsoft 365 is past due/);
  const tot = await skill.handle('monthly_total', {});
  assert.match(tot.speak, /kwacha a month across/);
  const b = await skill.brief({ kind: 'morning' });
  assert.match(b.speak, /past due or paused/);
});
