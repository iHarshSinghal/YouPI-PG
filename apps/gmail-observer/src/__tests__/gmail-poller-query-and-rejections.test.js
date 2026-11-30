import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GmailPoller } from '../gmail-poller.js';
import { htmlToText } from '../parser.js';

function makePoller() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'youpi-poller-'));
  const poller = new GmailPoller({
    receivingAccountId: 'synthetic-account',
    storagePath: path.join(dir, 'ids.json'),
    maxPagesPerCycle: 2
  });
  poller.getAccessToken = async () => 'synthetic-token';
  return poller;
}

function gmailResponse({ listIds, messages }) {
  const seen = { list: [], gets: [] };
  const fetchImpl = async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/messages')) {
      seen.list.push(url.searchParams.get('q'));
      return Response.json({ messages: listIds.map(id => ({ id })) });
    }
    const id = url.pathname.split('/').pop();
    seen.gets.push(id);
    const m = messages[id];
    return Response.json({
      internalDate: String(Date.now()),
      payload: {
        mimeType: m.mimeType || 'text/plain',
        headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }],
        body: { data: Buffer.from(m.body).toString('base64url') }
      }
    });
  };
  return { seen, fetchImpl };
}

test('the Gmail search includes the Paytm sender domains and every trusted bank domain', async () => {
  const poller = makePoller();
  const { seen, fetchImpl } = gmailResponse({ listIds: [], messages: {} });
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await poller.pollCycle();
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(seen.list.length, 1);
  const q = seen.list[0];
  for (const domain of ['paytm.com', 'paytmbank.com', 'hdfcbank.net', 'bank.in']) {
    assert.ok(q.includes(domain), `query must include ${domain}: ${q}`);
  }
});

test('a Paytm payment email is fetched and submitted with its Paytm sender', async () => {
  const poller = makePoller();
  const submitted = [];
  poller.observerClient.submitObservation = async (data) => {
    submitted.push({ sender: data.sender, text: data.rawText, ref: data.bankReferenceNumber });
    return { accepted: true };
  };
  const { fetchImpl } = gmailResponse({
    listIds: ['paytm-1'],
    messages: {
      'paytm-1': {
        from: 'Paytm <no-reply@paytm.com>',
        subject: 'Rs. 1.00 paid at Nov 30, 2026, 10:07 PM',
        body: 'Payment Received Rs 1.00 From BHIM UPI 9588XX@ybl Order ID: T2611302207427993015728'
      }
    }
  });
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await poller.pollCycle();
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(submitted.length, 1);
  assert.match(submitted[0].sender, /no-reply@paytm\.com/);
  assert.ok(submitted[0].text.includes('T2611302207427993015728'));
});

test('a rejected marketing email is downloaded once, not on every cycle', async () => {
  const poller = makePoller();
  poller.observerClient.submitObservation = async () => { throw new Error('must not be submitted'); };
  const { seen, fetchImpl } = gmailResponse({
    listIds: ['promo-1'],
    messages: {
      'promo-1': { from: 'Offers <offers@sbicard.com>', subject: 'Pre-approved offer', body: 'Update: alert, a new offer received' }
    }
  });
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await poller.pollCycle();
    await poller.pollCycle();
    await poller.pollCycle();
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(seen.gets, ['promo-1'], 'the message body is fetched exactly once');
  assert.equal(poller.rejectedMessageIds.has('promo-1'), true);
});

test('a trusted but non-credit email is also remembered as rejected', async () => {
  const poller = makePoller();
  poller.observerClient.submitObservation = async () => { throw new Error('must not be submitted'); };
  const { seen, fetchImpl } = gmailResponse({
    listIds: ['stmt-1'],
    messages: { 'stmt-1': { from: 'alerts@hdfcbank.net', subject: 'Your statement is ready', body: 'Please log in to view it.' } }
  });
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await poller.pollCycle();
    await poller.pollCycle();
  } finally {
    globalThis.fetch = original;
  }
  assert.deepEqual(seen.gets, ['stmt-1']);
});

test('htmlToText removes style/script/comment blocks and decodes entities', () => {
  const text = htmlToText('<html><style>td{color:red}</style><!-- note --><td>Order&nbsp;ID:&nbsp;T2611302207427993015728</td><script>var a=1</script>Rs&nbsp;1 &amp; &#8377;1 &#x20B9;2</html>');
  assert.equal(text, 'Order ID: T2611302207427993015728 Rs 1 & ₹1 ₹2');
});

test('htmlToText stays fast on hostile input', () => {
  for (const hostile of ['<'.repeat(200_000), '<a '.repeat(100_000), '<style '.repeat(60_000) + 'x', '&'.repeat(200_000)]) {
    const started = Date.now();
    htmlToText(hostile);
    assert.ok(Date.now() - started < 1000, 'conversion must stay linear');
  }
});

test('an HTML-only Paytm email with &nbsp; separators is submitted with a readable Order ID', async () => {
  const poller = makePoller();
  const submitted = [];
  poller.observerClient.submitObservation = async (data) => {
    submitted.push(data.rawText);
    return { accepted: true };
  };
  const html = '<html><style>td{color:red}</style><body><img alt="PaytmKaro" title="#PaytmKaro" width="120"> '
    + 'Payment Received &#8377; 1 Rupee One only <td>Order&nbsp;ID:&nbsp;T2611302207427993015728</td></body></html>';
  const { fetchImpl } = gmailResponse({
    listIds: ['paytm-html-1'],
    messages: { 'paytm-html-1': { mimeType: 'text/html', from: 'Paytm <no-reply@paytm.com>', subject: 'Rs. 1.00 paid at Nov 30, 2026, 10:07 PM', body: html } }
  });
  const original = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  try {
    await poller.pollCycle();
  } finally {
    globalThis.fetch = original;
  }
  assert.equal(submitted.length, 1);
  assert.ok(submitted[0].includes('Order ID: T2611302207427993015728'), submitted[0]);
  assert.ok(!submitted[0].includes('&nbsp;') && !submitted[0].includes('<style'));
});
