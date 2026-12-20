import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { hashPin } from '../src/auth.js';
import { distanceKm, parsePoint, TRIP_MINUTES, tripMinutes } from '../src/trip.js';
import { client, startServer } from './helpers.js';

const SUPER_PASSWORD = 'super-secret-pass';
const ZAMALEK = { lat: 30.0609, lng: 31.2192 };
const MOHANDESSIN = { lat: 30.0507, lng: 31.2003 };

describe('the delivery map\'s way and time', () => {
  test('distance and expected minutes from Zamalek to Mohandessin', () => {
    const km = distanceKm(ZAMALEK, MOHANDESSIN);
    assert.ok(km > 2 && km < 2.4, `${km} km`);
    assert.equal(tripMinutes(ZAMALEK, MOHANDESSIN), 13);
    assert.equal(tripMinutes(ZAMALEK, ZAMALEK), TRIP_MINUTES.min, 'next door still takes a few minutes');
    assert.equal(tripMinutes(ZAMALEK, { lat: 31.2, lng: 29.9 }), TRIP_MINUTES.max, 'capped');
  });

  test('a point must be a real place', () => {
    assert.deepEqual(parsePoint({ lat: '30.06091234', lng: 31.2192 }), { lat: 30.060912, lng: 31.2192 });
    for (const bad of [{}, { lat: 91, lng: 0 }, { lat: 30, lng: 'x' }, { lat: 0, lng: 0 }]) assert.throws(() => parsePoint(bad), /المكان/);
  });
});

describe('the delivery map, from the owner to the customer', () => {
  let server;
  let owner;
  let bar;

  before(async () => {
    server = await startServer({ SUPER_PASSWORD_HASH: await hashPin(SUPER_PASSWORD) });
    const su = client(server.url);
    await su.post('/api/super/login', { password: SUPER_PASSWORD });
    await su.post('/api/super/brands', { id: 'map', name: 'Map' });
    await su.post('/api/super/brands/map/branches', { id: 'map-a', name: 'Map', pin: '1234', qrMode: 'static' });
    await su.post('/api/super/brands/map/owners', { username: 'map.owner', password: 'map-owner-pass' });
    owner = client(server.url);
    await owner.post('/api/brand/login', { username: 'map.owner', password: 'map-owner-pass' });
    await owner.post('/api/brand/map/branches/map-a/settings', { delivery: true });
    await owner.post('/api/brand/map/branches/map-a/drivers', { name: 'أحمد', phone: '01012345678' });
    bar = client(server.url);
    await bar.post('/api/bar/login', { shopId: 'map-a', pin: '1234' });
  });
  after(() => server?.stop());

  const branch = async () => (await owner.get('/api/brand/map/overview')).data.branches.find((b) => b.id === 'map-a');
  const newDelivery = async () => (await bar.post('/api/bar/map-a/orders', { type: 'delivery', phone: '01012345678' })).data;
  const customer = (id) => client(server.url).get(`/api/b/map-a/orders/${id}`);
  const setDoor = (id, body) => client(server.url).post(`/api/b/map-a/orders/${id}/location`, body);

  test('the owner puts the branch on the map once; a wrong point is refused', async () => {
    assert.equal((await branch()).location, null);
    assert.equal((await owner.post('/api/brand/map/branches/map-a/settings', { location: { lat: 'x' } })).status, 400);
    assert.equal((await owner.post('/api/brand/map/branches/map-a/settings', { location: ZAMALEK })).status, 200);
    assert.deepEqual((await branch()).location, ZAMALEK);
  });

  test('the customer puts their door on the map; the way and time show; the cashier gets a maps link', async () => {
    const o = await newDelivery();
    let trip = (await customer(o.id)).data.trip;
    assert.deepEqual(trip, { from: ZAMALEK, to: null, leftAt: null, minutes: null, canSet: true });

    const saved = await setDoor(o.id, MOHANDESSIN);
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.data.trip.to, MOHANDESSIN);
    assert.equal(saved.data.trip.minutes, 13);
    const tile = (await bar.get('/api/bar/map-a/state')).data.orders.find((x) => x.id === o.id);
    assert.equal(tile.mapUrl, 'https://www.google.com/maps/search/?api=1&query=30.0507,31.2003');

    assert.equal((await setDoor(o.id, { lat: 31.2, lng: 29.9 })).status, 400, 'Alexandria is not next to a Cairo branch');

    const driver = (await bar.get('/api/bar/map-a/state')).data.drivers[0];
    await bar.post(`/api/bar/map-a/orders/${o.id}/dispatch`, { driverId: driver.id });
    trip = (await customer(o.id)).data.trip;
    assert.ok(trip.leftAt > 0, 'the driver left: the map moves from now');
    assert.equal(trip.canSet, true, 'on its way the door can still be set (a customer who never saved it)');
    const moved = await setDoor(o.id, { lat: 30.052, lng: 31.201 });
    assert.equal(moved.status, 200);
    assert.deepEqual(moved.data.trip.to, { lat: 30.052, lng: 31.201 });
    assert.equal((await bar.get('/api/bar/map-a/state')).data.orders.find((x) => x.id === o.id).mapUrl,
      'https://www.google.com/maps/search/?api=1&query=30.052,31.201', 'the cashier\'s link follows');

    await bar.post(`/api/bar/map-a/orders/${o.id}/status`, { status: 'picked' });
    const closed = (await customer(o.id)).data.trip;
    assert.equal(closed.to, null, 'the door is forgotten when the order closes');
    assert.equal(closed.canSet, false);
    assert.equal((await setDoor(o.id, ZAMALEK)).status, 409, 'closed: no more door');
  });

  test('the browser may ask for the customer\'s location (our pages only); camera and microphone stay off', async () => {
    const res = await fetch(`${server.url}/s/map-a`);
    assert.equal(res.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=(self)');
  });

  test('a pickup order has no map, and its door can\'t be set', async () => {
    await owner.post('/api/brand/map/branches/map-a/settings', { orderQr: true });
    const o = (await bar.post('/api/bar/map-a/orders', {})).data;
    assert.equal((await customer(o.id)).data.trip, null);
    assert.equal((await setDoor(o.id, MOHANDESSIN)).status, 409);
  });
});
