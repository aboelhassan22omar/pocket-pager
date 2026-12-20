import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { hashPin } from '../src/auth.js';
import { client, startServer } from './helpers.js';

const SUPER_PASSWORD = 'super-secret-pass';

describe('/super: a client from the name alone, and delete for good', () => {
  let server;
  let su;
  before(async () => {
    server = await startServer({ SUPER_PASSWORD_HASH: await hashPin(SUPER_PASSWORD) });
    su = client(server.url);
    await su.post('/api/super/login', { password: SUPER_PASSWORD });
  });
  after(() => server?.stop());

  const make = (brandName, phone, extra = {}) => su.post('/api/super/clients', {
    brandName, branchName: 'المعادي', ownerName: 'سامي', phone, ...extra,
  });

  test('no link name typed: it is made from the brand name, and a taken one gets a number', async () => {
    const a = await make('كافيه زد', '01055550001');
    assert.equal(a.status, 201, JSON.stringify(a.data));
    assert.equal(a.data.brandId, 'cafe-zd');
    assert.equal(a.data.branchId, 'cafe-zd');
    const b = await make('كافيه زد', '01055550002');
    assert.equal(b.status, 201, JSON.stringify(b.data));
    assert.equal(b.data.brandId, 'cafe-zd-2');
    const c = await make('!!!', '01055550003');
    assert.equal(c.status, 201, JSON.stringify(c.data));
    assert.match(c.data.brandId, /^brand-[a-z0-9]+$/);
  });

  test('a brand is deleted for good only from the trash, with its id typed, and its files go', async () => {
    const res = await make('مطعم الحذف', '01055550010', { brandId: 'gone-cafe', branchSlug: 'maadi' });
    assert.equal(res.status, 201, JSON.stringify(res.data));
    const dir = path.join(server.dataDir, 'tenants', 'gone-cafe', 'gone-cafe-maadi');
    assert.ok(fs.existsSync(dir), 'the branch has its own files');

    assert.equal((await su.post('/api/super/brands/gone-cafe/purge', { confirm: 'gone-cafe' })).status, 409, 'not in the trash yet');
    assert.equal((await su.post('/api/super/brands/gone-cafe/trash')).status, 200);
    assert.equal((await su.post('/api/super/brands/gone-cafe/purge', { confirm: 'nope' })).status, 400);
    const purge = await su.post('/api/super/brands/gone-cafe/purge', { confirm: 'gone-cafe' });
    assert.equal(purge.status, 200, JSON.stringify(purge.data));

    assert.ok(!fs.existsSync(dir), 'the branch files are gone');
    const ov = (await su.get('/api/super/overview')).data;
    assert.ok(!ov.brands.some((b) => b.id === 'gone-cafe'));
    assert.equal((await client(server.url).post('/api/login', { login: '01055550010', password: res.data.password })).status, 401);
    assert.equal((await client(server.url).get('/api/b/gone-cafe-maadi')).status, 404);
    // The same link name is free again.
    assert.equal((await make('مطعم الحذف', '01055550011', { brandId: 'gone-cafe' })).status, 201);
  });

  test('one branch is deleted for good; the brand and its other branch stay', async () => {
    const res = await make('مطعم الفرعين', '01055550020', { brandId: 'two-cafe', branchSlug: 'maadi' });
    assert.equal(res.status, 201);
    assert.equal((await su.post('/api/super/brands/two-cafe/branches', { id: 'two-cafe-zamalek', name: 'الزمالك', pin: '482613' })).status, 201);
    assert.equal((await su.post('/api/super/branches/two-cafe-zamalek/purge', { confirm: 'two-cafe-zamalek' })).status, 409);
    assert.equal((await su.post('/api/super/branches/two-cafe-zamalek/trash')).status, 200);
    assert.equal((await su.post('/api/super/branches/two-cafe-zamalek/purge', { confirm: 'two-cafe-zamalek' })).status, 200);
    const brand = (await su.get('/api/super/overview')).data.brands.find((b) => b.id === 'two-cafe');
    assert.deepEqual(brand.branches.map((b) => b.id), ['two-cafe-maadi']);
  });
});
