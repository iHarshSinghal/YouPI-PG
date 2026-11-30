import '../../../../scripts/test-support.js';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Database } from '@youpi/db';
import { startServer as startPaymentApi } from '../index.js';
import { PaymentStatus, generateHmac } from '@youpi/common';
import { authHeadersFor } from '../../../../scripts/test-support.js';

const MERCHANT_ID = '00000000-0000-0000-0000-000000000001';
const ACCOUNT_ID = '00000000-0000-0000-0000-000000000002';
const DEVICE_ID = 'android-paytm-business-device';
const SIGNING_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('Android observer: Paytm for Business notifications (no UTR)', () => {
  let api;
  let db;
  let baseUrl;

  before(async () => {
    process.env.NODE_ENV = 'test';
    db = new Database({ inMemory: true });
    api = await startPaymentApi(6293, db);
    baseUrl = `http://localhost:${api.port}`;
    db.execute(`
      INSERT OR REPLACE INTO android_devices (id, merchant_id, device_name, device_model, signing_key_hash, is_active, last_heartbeat_at, created_at)
      VALUES (?, ?, 'Test Device', 'Test Model', ?, 1, datetime('now'), datetime('now'))
    `, [DEVICE_ID, MERCHANT_ID, SIGNING_KEY]);
  });

  after(async () => {
    await api.close();
    db.close();
  });

  function request(path, body) {
    return new Promise((resolve, reject) => {
      const bodyStr = JSON.stringify(body);
      const timestamp = Date.now().toString();
      const signature = generateHmac(`${bodyStr}:${timestamp}`, SIGNING_KEY);
      const req = http.request(new URL(path, baseUrl), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeadersFor(path), 'X-Timestamp': timestamp, 'X-Signature': signature }
      }, res => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          let parsed;
          try { parsed = JSON.parse(data); } catch { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      req.write(bodyStr);
      req.end();
    });
  }

  function notification(overrides = {}) {
    return {
      deviceId: DEVICE_ID,
      amountPaise: 100,
      amount: 1,
      observedAt: Date.now(),
      rawNotification: {
        title: '₹1.00 Received from Harsh Gupta',
        text: 'Received on 30 Nov 2026 10:07 PM',
        package: 'com.paytm.business',
        postTime: Date.now(),
        ...(overrides.rawNotification || {})
      },
      ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'rawNotification'))
    };
  }

  function activeSession(orderId, amountPaise = 100n) {
    const ctx = api.app.context;
    db.execute("UPDATE payment_sessions SET status = 'EXPIRED' WHERE status IN ('ACTIVE', 'PROCESSING', 'QUEUED')");
    db.execute('UPDATE payment_receiving_accounts SET is_slot_busy = 0, current_active_session_id = NULL');
    const session = ctx.sessionRepo.create({ merchantId: MERCHANT_ID, receivingAccountId: ACCOUNT_ID, orderId, amountPaise });
    ctx.queueEngine.enqueueOrActivate(session.id, ACCOUNT_ID);
    ctx.timingEngine.handlePaymentDone(session.id);
    return session;
  }

  test('a Paytm for Business "Received" notification with no UTR verifies an active session', async () => {
    const session = activeSession('PTMB-ORDER-1');
    const res = await request('/api/v1/pollers/android/events', notification());
    assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
    assert.equal(res.body.accepted, true);
    const updated = api.app.context.sessionRepo.findById(session.id);
    assert.equal(updated.status, PaymentStatus.OBSERVED_SUCCESS);
    const row = db.queryOne("SELECT bank_reference_number AS ref, source FROM payment_observations ORDER BY created_at DESC LIMIT 1");
    assert.match(row.ref, /^PTMB-[0-9A-F]{24}$/);
  });

  test('the same notification re-posted cannot verify a second session', async () => {
    activeSession('PTMB-ORDER-2');
    const first = await request('/api/v1/pollers/android/events', notification({ rawNotification: { text: 'Received on 30 Nov 2026 10:26 PM' } }));
    assert.equal(first.status, 200);

    const second = activeSession('PTMB-ORDER-3');
    const again = await request('/api/v1/pollers/android/events', notification({ rawNotification: { text: 'Received on 30 Nov 2026 10:26 PM' } }));
    assert.equal(again.body.accepted === true && again.body.attribution?.attributed === true, false, 'a duplicate must not attribute');
    const untouched = api.app.context.sessionRepo.findById(second.id);
    assert.notEqual(untouched.status, PaymentStatus.OBSERVED_SUCCESS);
    assert.notEqual(untouched.status, PaymentStatus.SUCCESS);
  });

  test('a second real payment (different time) verifies its own session', async () => {
    activeSession('PTMB-ORDER-4');
    const first = await request('/api/v1/pollers/android/events', notification({ rawNotification: { text: 'Received on 30 Nov 2026 10:34 PM' } }));
    assert.equal(first.status, 200);
    const second = activeSession('PTMB-ORDER-5');
    const next = await request('/api/v1/pollers/android/events', notification({ rawNotification: { text: 'Received on 30 Nov 2026 10:44 PM' } }));
    assert.equal(next.status, 200, JSON.stringify(next.body).slice(0, 300));
    assert.equal(api.app.context.sessionRepo.findById(second.id).status, PaymentStatus.OBSERVED_SUCCESS);
  });

  test('other apps still need a real bank reference', async () => {
    const session = activeSession('PTMB-ORDER-6');
    const res = await request('/api/v1/pollers/android/events', notification({ rawNotification: { package: 'net.one97.paytm', title: 'Paytm', text: 'Rs 1.00 received from Harsh Gupta on 30 Nov 2026 11:00 PM' } }));
    assert.equal(res.status, 400);
    assert.equal(res.body.reason, 'MISSING_12_DIGIT_REFERENCE');
    assert.notEqual(api.app.context.sessionRepo.findById(session.id).status, PaymentStatus.OBSERVED_SUCCESS);
  });

  test('a money request or failure from Paytm for Business is never a credit', async () => {
    const session = activeSession('PTMB-ORDER-7');
    for (const title of ['₹1.00 requested from Harsh Gupta', '₹1.00 payment failed from Harsh Gupta', '₹1.00 refund received from Shop']) {
      const res = await request('/api/v1/pollers/android/events', notification({ rawNotification: { title, text: 'Received on 30 Nov 2026 11:05 PM' } }));
      assert.notEqual(res.status, 200, `must not accept: ${title}`);
    }
    assert.notEqual(api.app.context.sessionRepo.findById(session.id).status, PaymentStatus.OBSERVED_SUCCESS);
  });

  test('an untrusted package is still refused outright', async () => {
    const res = await request('/api/v1/pollers/android/events', notification({ rawNotification: { package: 'com.paytm.business.fake' } }));
    assert.equal(res.status, 400);
    assert.match(res.body.error, /Untrusted Android notification package/);
  });
});
