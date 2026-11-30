import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAndroidNotificationEvidence as build } from '../index.js';

const base = {
  packageName: 'com.paytm.business',
  deviceId: 'dev-1',
  title: '₹1.00 Received from Harsh Gupta',
  text: 'Received on 30 Nov 2026 10:07 PM',
  observedAt: 1796070000000
};

describe('buildAndroidNotificationEvidence', () => {
  test('joins title and text and derives a stable PTMB reference for Paytm for Business', () => {
    const a = build(base);
    assert.equal(a.rawText, '₹1.00 Received from Harsh Gupta\nReceived on 30 Nov 2026 10:07 PM');
    assert.match(a.syntheticReference, /^PTMB-[0-9A-F]{24}$/);
    assert.equal(build({ ...base, observedAt: base.observedAt + 600000 }).syntheticReference, a.syntheticReference, 'printed time wins over arrival time');
  });

  test('a different payment time or device gives a different reference', () => {
    const a = build(base).syntheticReference;
    assert.notEqual(build({ ...base, text: 'Received on 30 Nov 2026 10:26 PM' }).syntheticReference, a);
    assert.notEqual(build({ ...base, deviceId: 'dev-2' }).syntheticReference, a);
  });

  test('without a printed time the post time (to the minute) is used, and with none at all no reference is made', () => {
    const noTime = { ...base, text: 'Tap to view' };
    const a = build({ ...noTime, postTime: 1796070000000 }).syntheticReference;
    assert.ok(a);
    assert.equal(build({ ...noTime, postTime: 1796070000000 + 30000 }).syntheticReference, build({ ...noTime, postTime: 1796070000000 + 10000 }).syntheticReference);
    assert.notEqual(build({ ...noTime, postTime: 1796070000000 + 120000 }).syntheticReference, a);
    assert.equal(build({ ...noTime, observedAt: undefined }).syntheticReference, null);
  });

  test('only the exact Paytm for Business package gets a reference', () => {
    for (const packageName of ['net.one97.paytm', 'com.phonepe.app', 'com.paytm.business.fake', '', undefined]) {
      assert.equal(build({ ...base, packageName }).syntheticReference, null, String(packageName));
    }
  });

  test('requests, failures, refunds and notifications without an amount get no reference', () => {
    for (const title of ['₹1.00 requested from Harsh Gupta', '₹1.00 failed', '₹1.00 refund received', 'Received from Harsh Gupta', 'New offer for you']) {
      assert.equal(build({ ...base, title }).syntheticReference, null, title);
    }
  });
});
