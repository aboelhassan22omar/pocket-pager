import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { hashPin } from '../src/auth.js';
import { ownerNeeds, ownerNeedsHtml, LATE_NEEDS_AT } from '../public/js/dashboard.js';
import { client, startServer } from './helpers.js';

const SUPER_PASSWORD = 'super-secret-pass';

// The cashier screen's «النهارده»: today's orders, the middle prep time, late ones.
describe('cashier «النهارده»', () => {
  let server;
  let bar;
  let k;

  before(async () => {
    server = await startServer({ SUPER_PASSWORD_HASH: await hashPin(SUPER_PASSWORD) });
    const su = client(server.url);
    await su.post('/api/super/login', { password: SUPER_PASSWORD });
    await su.post('/api/super/brands', { id: 'day', name: 'Day' });
    await su.post('/api/super/brands/day/branches', { id: 'day-a', name: 'Day', pin: '1234', qrMode: 'static' });
    bar = client(server.url);
    await bar.post('/api/bar/login', { shopId: 'day-a', pin: '1234' });
    k = new URL((await bar.get('/api/bar/day-a/state')).data.qr.staticUrl).searchParams.get('k');
  });
  after(() => server?.stop());

  test('nothing yet: zero orders and no prep time', async () => {
    assert.deepEqual((await bar.get('/api/bar/day-a/state')).data.today, { orders: 0, late: 0, prepMinutes: null });
  });

  test('orders count at once; prep time once one is ready', async () => {
    const a = (await client(server.url).post('/api/b/day-a/claim', { k })).data;
    await client(server.url).post('/api/b/day-a/claim', { k });
    let today = (await bar.get('/api/bar/day-a/state')).data.today;
    assert.equal(today.orders, 2);
    assert.equal(today.prepMinutes, null);
    await bar.post(`/api/bar/day-a/orders/${a.id}/advance`);
    today = (await bar.get('/api/bar/day-a/state')).data.today;
    assert.equal(today.prepMinutes, 1, 'under a minute shows as 1');
    assert.equal(today.late, 0);
  });
});

// The owner's «محتاج منك»: built from what the dashboard already gets for each branch.
describe('owner «محتاج منك»', () => {
  const branch = (over = {}) => ({
    id: 'b1', name: 'المعادي', plan: { status: 'active', until: null, daysLeft: null }, lastPayment: null,
    urls: { bar: 'https://x/bar/b1' }, lateToday: 0, ordersToday: 0, lowRatings7d: [], paused: false, ...over,
  });

  test('all fine: nothing, and no card', () => {
    assert.deepEqual(ownerNeeds([branch()]), []);
    assert.equal(ownerNeedsHtml([branch()]), '');
  });

  test('cashier closed at a busy hour: urgent, with a link to the cashier screen', () => {
    const [it] = ownerNeeds([branch({ screenAlert: { closedMinutes: 25 } })]);
    assert.equal(it.tone, 'alert');
    assert.match(it.text, /25 دقيقة/);
    assert.equal(it.href, 'https://x/bar/b1');
  });

  test('urgent lines come first, whatever the branch order', () => {
    const items = ownerNeeds([
      branch({ id: 'b1', lowRatings7d: [{ rating: 1, comment: 'بارد' }] }),
      branch({ id: 'b2', name: 'الزمالك', screenAlert: { closedMinutes: 30 } }),
    ]);
    assert.equal(items[0].branch, 'الزمالك');
    assert.match(items[1].text, /«بارد»/);
  });

  test('late orders: only from a few in a day', () => {
    assert.equal(ownerNeeds([branch({ lateToday: LATE_NEEDS_AT - 1, ordersToday: 9 })]).length, 0);
    assert.match(ownerNeeds([branch({ lateToday: LATE_NEEDS_AT, ordersToday: 9 })])[0].text, /اتأخرت النهارده من 9/);
  });

  test('a paused branch points to its features; a stopped one is not called paused', () => {
    assert.equal(ownerNeeds([branch({ paused: true })])[0].act, 'features');
    assert.equal(ownerNeeds([branch({ paused: true, plan: { status: 'suspended', reason: 'manual', until: null } })], { renewals: false }).length, 0);
  });

  test('renewal soon is listed only when Aurexis renews', () => {
    const b = branch({ plan: { status: 'past_due', until: Date.now() + 86_400_000, daysLeft: 1 } });
    assert.equal(ownerNeeds([b])[0].tone, 'alert');
    assert.equal(ownerNeeds([b], { renewals: false }).length, 0);
  });

  test('branch names only with more than one branch; text is escaped', () => {
    const one = ownerNeedsHtml([branch({ lowRatings7d: [{ rating: 1, comment: '<b>x</b>' }] })]);
    assert.doesNotMatch(one, /<strong>المعادي/);
    assert.doesNotMatch(one, /<b>x<\/b>/);
    const two = ownerNeedsHtml([branch({ screenAlert: { closedMinutes: 20 } }), branch({ id: 'b2', name: 'الزمالك' })]);
    assert.match(two, /<strong>المعادي:<\/strong>/);
  });
});

// Light mode: no live blur and nothing that animates forever, where drawing it costs too much.
describe('light mode', async () => {
  const { wantsLite } = await import('../public/js/util.js');
  const doc = (cookie = '') => ({ cookie });
  const nav = (over = {}) => ({ userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32', maxTouchPoints: 0, hardwareConcurrency: 8, deviceMemory: 8, ...over });

  test('on in the cashier apps, whatever the PC', () => assert.equal(wantsLite(doc('sp_app=x'), nav()), true));
  test('on for a weak PC in a browser', () => {
    assert.equal(wantsLite(doc(), nav({ hardwareConcurrency: 4 })), true);
    assert.equal(wantsLite(doc(), nav({ deviceMemory: 2 })), true);
  });
  test('off for a strong PC in a browser', () => assert.equal(wantsLite(doc(), nav()), false));
  test('never on an iPhone or iPad, even if Safari reports few cores', () => {
    assert.equal(wantsLite(doc(), nav({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', hardwareConcurrency: 2 })), false);
    assert.equal(wantsLite(doc(), nav({ platform: 'MacIntel', maxTouchPoints: 5, hardwareConcurrency: 4 })), false);
  });
});
