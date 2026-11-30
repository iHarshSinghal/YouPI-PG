import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  AttributionEngine,
  BankEmailParser,
  PaymentVerificationPipeline,
  extractPaytmOrderReference,
  isPaytmEmailSender
} from '../index.js';
import {
  Database,
  runMigrations,
  PaymentSessionRepository,
  ObservationRepository,
  SupportTicketRepository,
  AuditLogRepository,
  CustomerRepository,
  ReceivingAccountRepository,
  MerchantRepository
} from '@youpi/db';

// Real "Paytm for Business" payment email (identifiers of the payer redacted).
const SUBJECT = 'Rs. 1.00 paid at Nov 30, 2026, 10:07 PM';
const BODY = 'Payment Received ₹ 1 Rupee One only It will settle to your bank by 7 am tomorrow. '
  + 'Visit b.paytm.me for details. Transaction Count #4 From BHIM UPI 9588XX@ybl '
  + 'In Account of HARSH GUPTA Nov 30, 2026, 10:07 PM Order ID: T2611302207427993015728';

describe('Paytm for Business email: Order ID as payment reference', () => {
  test('isPaytmEmailSender accepts Paytm domains and rejects look-alikes', () => {
    assert.equal(isPaytmEmailSender('no-reply@paytm.com'), true);
    assert.equal(isPaytmEmailSender('Paytm <no-reply@alerts.paytmbank.com>'), true);
    assert.equal(isPaytmEmailSender('no-reply@paytm.com.attacker.test'), false);
    assert.equal(isPaytmEmailSender('no-reply@notpaytm.com'), false);
    assert.equal(isPaytmEmailSender('alerts@retail.bank.in'), false);
    assert.equal(isPaytmEmailSender(''), false);
  });

  test('extractPaytmOrderReference only trusts Paytm senders', () => {
    assert.equal(extractPaytmOrderReference(BODY, 'no-reply@paytm.com'), 'T2611302207427993015728');
    assert.equal(extractPaytmOrderReference(BODY, 'alerts@retail.bank.in'), undefined);
    assert.equal(extractPaytmOrderReference(BODY, 'x@paytm.com.attacker.test'), undefined);
    assert.equal(extractPaytmOrderReference('Order ID: SHORT', 'no-reply@paytm.com'), undefined);
  });

  test('extractPaytmOrderReference tolerates HTML remnants and &nbsp; around the label', () => {
    const html = '<td>Order&nbsp;ID:&nbsp;T2611302207427993015728</td>';
    assert.equal(extractPaytmOrderReference(html, 'no-reply@paytm.com'), 'T2611302207427993015728');
    assert.equal(extractPaytmOrderReference('Order <b>ID</b> : T2611302207427993015728', 'no-reply@paytm.com'), 'T2611302207427993015728');
  });

  test('extractPaytmOrderReference requires a digit and stays fast on hostile input', () => {
    assert.equal(extractPaytmOrderReference('Order ID: Informational', 'no-reply@paytm.com'), undefined);
    const started = Date.now();
    extractPaytmOrderReference('<'.repeat(200_000), 'no-reply@paytm.com');
    assert.ok(Date.now() - started < 1000);
  });

  test('BankEmailParser takes the Order ID as reference for the real Paytm email', () => {
    const parsed = BankEmailParser.parse({ from: 'no-reply@paytm.com', subject: SUBJECT, body: BODY });
    assert.ok(parsed);
    assert.equal(parsed.amountPaise, 100n);
    assert.equal(parsed.bankReferenceNumber, 'T2611302207427993015728');
  });

  test('BankEmailParser does not invent a reference from a non-Paytm sender', () => {
    const parsed = BankEmailParser.parse({ from: 'alerts@retail.bank.in', subject: SUBJECT, body: BODY });
    assert.ok(parsed);
    assert.equal(parsed.bankReferenceNumber, undefined);
  });

  describe('verification pipeline', () => {
    let db, sessionRepo, pipeline, merchant, account;

    beforeEach(() => {
      db = new Database({ inMemory: true });
      runMigrations(db);
      sessionRepo = new PaymentSessionRepository(db);
      const obsRepo = new ObservationRepository(db);
      const ticketRepo = new SupportTicketRepository(db);
      const auditRepo = new AuditLogRepository(db);
      const customerRepo = new CustomerRepository(db);
      const accountRepo = new ReceivingAccountRepository(db);
      const merchantRepo = new MerchantRepository(db);
      const eventEmitter = { emit() {} };
      merchant = merchantRepo.create({
        businessName: 'Paytm Test', slug: 'paytm-test', contactEmail: 'a@b.co', contactPhone: '9876543210',
        webhookUrl: 'http://localhost:1/x', webhookSecret: 'paytm_test_secret_123456'
      });
      account = accountRepo.create({ merchantId: merchant.id, upiId: 'shop@paytm', payeeName: 'Shop', isActive: true });
      const attributionEngine = new AttributionEngine({ sessionRepo, obsRepo, ticketRepo, auditRepo, gracePeriodMs: 0, eventEmitter });
      pipeline = new PaymentVerificationPipeline({
        db, sessionRepo, obsRepo, customerRepo, auditRepo, attributionEngine, eventEmitter, server: null
      });
    });

    afterEach(() => db.close());

    function activeSession(orderId) {
      const s = sessionRepo.create({ merchantId: merchant.id, receivingAccountId: account.id, orderId, amountPaise: 100n });
      sessionRepo.acquireSlotAtomic(s.id, account.id, 300000);
      return s;
    }

    test('verifies the real Paytm email from no-reply@paytm.com', () => {
      activeSession('ORD-PAYTM-1');
      const result = pipeline.process({
        source: 'GMAIL', rawText: `${SUBJECT}\n${BODY}`, sender: 'no-reply@paytm.com', receivingAccountId: account.id
      });
      assert.equal(result.status, 'VERIFIED');
    });

    test('still rejects the same text from a non-Paytm sender (no reference)', () => {
      activeSession('ORD-PAYTM-2');
      const result = pipeline.process({
        source: 'GMAIL', rawText: `${SUBJECT}\n${BODY}`, sender: 'alerts@retail.bank.in', receivingAccountId: account.id
      });
      assert.notEqual(result.status, 'VERIFIED');
      assert.equal(result.failingCondition, 'MISSING_12_DIGIT_REFERENCE');
    });

    test('SMS-channel text is never accepted on an Order ID alone', () => {
      activeSession('ORD-PAYTM-3');
      const result = pipeline.process({
        source: 'SMS', rawText: `${SUBJECT}\n${BODY}`, sender: 'no-reply@paytm.com', receivingAccountId: account.id
      });
      assert.notEqual(result.status, 'VERIFIED');
    });
  });
});
