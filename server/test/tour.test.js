import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { hashPin } from '../src/auth.js';
import { client, startServer } from './helpers.js';

const SUPER_PASSWORD = 'super-secret-pass';

describe('the first-run tour: «شغّل الشرح تاني» from the super admin', () => {
  let server;
  let su;
  let owner;
  let bar;

  before(async () => {
    server = await startServer({ SUPER_PASSWORD_HASH: await hashPin(SUPER_PASSWORD) });
    su = client(server.url);
    await su.post('/api/super/login', { password: SUPER_PASSWORD });
    await su.post('/api/super/brands', { id: 'tour', name: 'Tour' });
    for (const id of ['tour-a', 'tour-b']) await su.post('/api/super/brands/tour/branches', { id, name: id, pin: '1234', qrMode: 'static' });
    await su.post('/api/super/brands/tour/owners', { username: 'tour.owner', password: 'tour-owner-pass' });
    owner = client(server.url);
    await owner.post('/api/brand/login', { username: 'tour.owner', password: 'tour-owner-pass' });
    bar = client(server.url);
    await bar.post('/api/bar/login', { shopId: 'tour-a', pin: '1234' });
  });
  after(() => server?.stop());

  const revs = async () => (await owner.get('/api/brand/tour/overview')).data.branches.map((b) => [b.id, b.tourRev]);

  test('a new branch\'s screens show the tour once (rev 0)', async () => {
    assert.equal((await bar.get('/api/bar/tour-a/state')).data.shop.tourRev, 0);
    assert.deepEqual(await revs(), [['tour-a', 0], ['tour-b', 0]]);
  });

  test('the super raises one branch\'s rev; its cashier and its owner see it, the other branch doesn\'t', async () => {
    const res = await su.post('/api/super/branches/tour-a/tour', {});
    assert.deepEqual(res.data, { ok: true, tourRev: 1 });
    await su.post('/api/super/branches/tour-a/tour', {});
    assert.equal((await bar.get('/api/bar/tour-a/state')).data.shop.tourRev, 2);
    assert.deepEqual(await revs(), [['tour-a', 2], ['tour-b', 0]]);
    const audit = (await su.get('/api/super/audit')).data.entries.map((e) => e.action);
    assert.ok(audit.includes('branch.tour'));
  });

  test('only the super can ask, and only for a device of that brand that is online', async () => {
    assert.equal((await owner.post('/api/super/branches/tour-a/tour', {})).status, 401);
    assert.equal((await bar.post('/api/super/branches/tour-a/tour', {})).status, 401);
    assert.equal((await su.post('/api/super/branches/nope/tour', {})).status, 404);
    assert.equal((await su.post('/api/super/brands/tour/devices/nope/tour', {})).status, 404);
  });
});
