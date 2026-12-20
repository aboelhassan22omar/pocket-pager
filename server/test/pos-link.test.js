import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { hashPin } from '../src/auth.js';
import { orderTypeHandled, orderTypeOf, ownerPrinterFields, printerConfig } from '../src/printer.js';
import { client, startServer } from './helpers.js';

const SUPER_PASSWORD = 'super-secret-pass';
const hash = () => Math.random().toString(16).slice(2).padEnd(64, '0').slice(0, 64);

describe('the order type on a receipt', () => {
  test('read from its words, Arabic or English; delivery wins over «سفري»', () => {
    assert.equal(orderTypeOf('رقم الفاتورة 27  صالة  ترابيزة 4'), 'dine_in');
    assert.equal(orderTypeOf('Order No: 12  DINE IN  Table 3'), 'dine_in');
    assert.equal(orderTypeOf('فاتورة 9  تيك اواي'), 'takeaway');
    assert.equal(orderTypeOf('Order 5 TAKE AWAY'), 'takeaway');
    assert.equal(orderTypeOf('فاتورة 40 دليفري سفري  العنوان: شارع 9'), 'delivery');
    assert.equal(orderTypeOf('Invoice 41 Delivery'), 'delivery');
    assert.equal(orderTypeOf('Order No: 27 Total 55.00'), null);
  });

  test('no type word counts as takeaway; the chosen types decide', () => {
    assert.ok(orderTypeHandled(null, { types: ['takeaway'] }));
    assert.ok(!orderTypeHandled(null, { types: ['dine_in'] }));
    assert.ok(orderTypeHandled('delivery', {}), 'every type when none were chosen');
    assert.ok(!orderTypeHandled('delivery', { types: ['dine_in', 'takeaway'] }));
  });

  test('settings saved before the switches keep the QR on', () => {
    assert.deepEqual(printerConfig({ print_agent: '{"pattern":null}' }).qr, true);
    assert.equal(printerConfig({ print_agent: '{"qr":false,"numbers":false}' }), null, 'both off: does nothing');
    const stored = ownerPrinterFields({ numbers: true, qr: false, types: ['takeaway', 'nope'] }, '{"pattern":"No (\\\\d+)"}');
    assert.deepEqual(JSON.parse(stored), { pattern: 'No (\\d+)', qr: false, numbers: true, types: ['takeaway'] });
    assert.throws(() => ownerPrinterFields({ qr: true, types: [] }, null), /نوع طلب واحد/);
  });
});

describe('the POS link, from the owner to the receipt', () => {
  let server;
  let su;
  let owner;
  let bar;

  before(async () => {
    server = await startServer({ SUPER_PASSWORD_HASH: await hashPin(SUPER_PASSWORD) });
    su = client(server.url);
    await su.post('/api/super/login', { password: SUPER_PASSWORD });
    await su.post('/api/super/brands', { id: 'lnk', name: 'Link' });
    await su.post('/api/super/brands/lnk/branches', { id: 'lnk-a', name: 'Link', pin: '1234', qrMode: 'static' });
    await su.post('/api/super/brands/lnk/owners', { username: 'lnk.owner', password: 'lnk-owner-pass' });
    owner = client(server.url);
    await owner.post('/api/brand/login', { username: 'lnk.owner', password: 'lnk-owner-pass' });
    bar = client(server.url);
    await bar.post('/api/bar/login', { shopId: 'lnk-a', pin: '1234' });
  });
  after(() => server?.stop());

  const settings = (printAgent) => owner.post('/api/brand/lnk/branches/lnk-a/settings', { printAgent });
  const setupUrl = async () => (await bar.get('/api/bar/lnk-a/printer-setup')).data.url;
  const job = async (text) => {
    const url = new URL(await setupUrl());
    const [, , , branch, token] = url.pathname.split('/');
    return client(server.url).post(`/api/pos/${branch}/${token}/printer/job`, { text, hash: hash(), size: text.length });
  };
  const state = async () => (await bar.get('/api/bar/lnk-a/state')).data;

  test('off: the cashier app has nothing to set up', async () => {
    assert.equal(await setupUrl(), null);
    assert.equal((await state()).shop.printAgent, false);
  });

  test('the owner switches «رقم الفاتورة» on for takeaway: the app gets a quiet installer', async () => {
    assert.equal((await settings({ numbers: true, qr: false, types: [] })).status, 400, 'at least one type');
    assert.equal((await settings({ numbers: true, qr: false, types: ['takeaway'] })).status, 200);
    assert.equal((await state()).shop.printAgent, true);
    const url = await setupUrl();
    assert.match(url, /\/api\/pos\/lnk-a\/[A-Za-z0-9_-]+\/printer\.ps1\?quiet=1$/);
    const script = await (await fetch(url)).text();
    assert.match(script, /\$Quiet = '1' -eq '1'/);
    assert.doesNotMatch(script, /__QUIET__/);
    const view = (await owner.get('/api/brand/lnk/overview')).data.branches.find((b) => b.id === 'lnk-a').printAgent;
    assert.deepEqual({ qr: view.qr, numbers: view.numbers, types: view.types }, { qr: false, numbers: true, types: ['takeaway'] });
  });

  test('a takeaway receipt: its number waits for the customer\'s scan; nothing is added to the paper', async () => {
    const res = await job('كافيه  رقم الفاتورة : 27  تيك اواي  الإجمالي 55');
    assert.equal(res.status, 200);
    assert.equal(res.data.append, null);
    assert.equal(res.data.reason, 'number');
    assert.equal(res.data.result, 'waiting');
    assert.equal((await state()).counter.waiting, 1);
  });

  test('a dine-in receipt, left out by the owner, prints as it came', async () => {
    const res = await job('رقم الفاتورة : 28  صالة  ترابيزة 2');
    assert.equal(res.data.reason, 'type');
    assert.equal((await state()).counter.waiting, 1);
  });

  test('the QR switch takes over from the numbers and adds a QR to the receipt', async () => {
    assert.equal((await settings({ qr: true, numbers: false, types: ['takeaway', 'dine_in'] })).status, 200);
    const res = await job('رقم الفاتورة : 29  صالة');
    assert.ok(res.data.append, 'a QR to print');
    assert.equal(res.data.number, '29');
    const s = await state();
    assert.ok(!s.orders.some((o) => o.number === 29), 'nobody scanned it: not on the cashier screen');
    assert.equal(s.today?.orders ?? 0, 0, 'nor in today\'s orders and late');
  });

  test('the receipt\'s QR scanned: the order shows; a receipt voided before any scan never does', async () => {
    const k = new URL((await state()).qr.staticUrl).searchParams.get('k');
    const scan = async (ticket) => {
      const r = await fetch(`${server.url}/r/lnk-a/${k}/${ticket}`, { redirect: 'manual' });
      const to = new URL(r.headers.get('location'), server.url);
      return client(server.url).post('/api/b/lnk-a/claim', { k, receipt: to.searchParams.get('r') });
    };
    const mine = await scan('29');
    assert.equal(mine.status, 200);
    assert.equal(mine.data.number, 29);
    assert.ok((await state()).orders.some((o) => o.number === 29));

    await job('رقم الفاتورة : 30  صالة');
    await job('*** VOID ***  رقم الفاتورة : 30');
    const late = await scan('30');
    assert.equal(late.status, 410, 'a voided receipt makes no order');
    assert.match(late.data.error, /اتلغت/);
    assert.ok(!late.data.wait, 'the page does not keep waiting for it');
    assert.ok(!(await state()).orders.some((o) => o.number === 30));
  });

  test('«رقم الفاتورة» with «كود مختلف لكل طلب» on: still no order before the scan', async () => {
    await owner.post('/api/brand/lnk/branches/lnk-a/settings', { orderQr: true, printAgent: { numbers: true, qr: false } });
    const res = await job('رقم الفاتورة : 31  تيك اواي');
    assert.equal(res.data.result, 'waiting');
    assert.ok(!(await state()).orders.some((o) => o.number === 31));
    await owner.post('/api/brand/lnk/branches/lnk-a/settings', { orderQr: false, printAgent: { qr: true, numbers: false } });
  });

  test('the super saving the reading pattern keeps the owner\'s switches', async () => {
    assert.equal((await su.post('/api/super/branches/lnk-a/printer', { enabled: true, pattern: String.raw`Bon\s+(\d+)` })).status, 200);
    const view = (await owner.get('/api/brand/lnk/overview')).data.branches.find((b) => b.id === 'lnk-a').printAgent;
    assert.deepEqual({ qr: view.qr, types: view.types }, { qr: true, types: ['takeaway', 'dine_in'] });
  });
});
