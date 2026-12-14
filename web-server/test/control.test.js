'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { clock, daily, parseStarts, dueStatus, createSchedule, chooseTrack } = require('../lib/control');
const { createEve } = require('../server');
const { createRpc } = require('../lib/shelly');

const eveTime = (h, m = 0) => +new Date(2026, 11, 24, h, m);

test('Christmas Eve times are independent, future-only and local', () => {
  assert.equal(clock(eveTime(12)).isEve, true);
  assert.throws(() => parseStarts({ lights: null, music: null }, +new Date(2026, 11, 23)), /24/);
  assert.throws(() => parseStarts({ lights: '12:00', music: '18:00' }, eveTime(12)), /ještě nenastal/);
  assert.throws(() => parseStarts({ lights: '25:00', music: null }, eveTime(12)), /HH:MM/);
  const { lights, music } = parseStarts({ lights: '15:30', music: '16:00' }, eveTime(12));
  assert.equal(lights.at, eveTime(15, 30));
  assert.equal(music.at, eveTime(16));
  assert.equal(dueStatus(lights, eveTime(15)), null);
  assert.equal(dueStatus(lights, eveTime(15, 30)), 'run');
  assert.equal(dueStatus(lights, eveTime(15, 32)), 'missed');
  assert.equal(dueStatus({ at: eveTime(23, 59) + 59000, status: 'pending' }, +new Date(2026, 11, 25)), 'missed');
  assert.equal(parseStarts({ lights: null, music: '16:00' }, eveTime(12)).lights, null);
});

test('Eve can fire both independently, without replay after service restart', async () => {
  let calls = [], now = eveTime(12), state = { eve: { lights: null, music: null } };
  const store = { current: () => state, change: patch => { state = { ...state, ...patch }; } };
  const trigger = { lights: async () => { calls.push('lights'); }, music: async () => { calls.push('music'); throw new Error('audio'); } };
  const eve = createEve(store, trigger, () => now);
  await eve.set({ lights: '15:30', music: '15:30' });
  await eve.tick();
  assert.deepEqual(calls, []);
  now = eveTime(15, 30);
  await Promise.all([eve.tick(), eve.tick()]);
  assert.deepEqual(calls, ['lights', 'music']);
  assert.equal(state.eve.lights.status, 'done');
  assert.equal(state.eve.music.status, 'failed');
  const restarted = createEve(store, trigger, () => now);
  await restarted.tick();
  assert.equal(calls.length, 2);
});

function plug() {
  const definitions = new Map();
  let ids = {}, id = 0, device = 'shelly-xyz';
  const jobs = () => [...definitions.values()].map(value => structuredClone(value));
  const rpc = async (method, params) => {
    if (method === 'Shelly.GetDeviceInfo') return { id: device };
    if (method === 'Schedule.List') return { jobs: jobs() };
    if (method === 'Schedule.Create') {
      definitions.set(++id, { ...structuredClone(params), id });
      return { id };
    }
    if (method === 'Schedule.Update') { definitions.get(params.id).enable = params.enable; return {}; }
    if (method === 'Schedule.Delete') { definitions.delete(params.id); return {}; }
    throw new Error(`Unexpected call ${method}`);
  };
  return { rpc, jobs, definitions, switchDevice: () => { device = 'shelly-new'; },
    service: createSchedule(rpc, deviceId => ids[deviceId], (deviceId, values) => { ids[deviceId] = { ...values }; }) };
}

test('daily jobs run at the requested times; reinstallation is idempotent and removal is scoped', async () => {
  const { service, jobs, rpc, definitions } = plug();
  assert.deepEqual(daily.map(d => [d.timespec, d.on]), [
    ['0 0 6 * * *', true], ['0 0 8 * * *', false], ['0 30 15 * * *', true], ['0 0 22 * * *', false],
  ]);
  const other = await rpc('Schedule.Create', { enable: true, timespec: '0 0 21 * * *', calls: [{ method: 'Switch.Set', params: { id: 0, on: true } }] });
  assert.equal((await service.status()).state, 'off');
  await Promise.all([service.set(true), service.set(true)]);
  assert.equal(jobs().length, 5);
  assert.deepEqual((await service.status()), { state: 'on', total: 4, active: 4, other: 1 });
  // The same numeric ID no longer identifies our job if somebody edited its action.
  definitions.get(2).calls[0].params.on = false;
  await service.set(false);
  assert.deepEqual(jobs().map(j => j.id), [other.id, 2]);
  assert.equal((await service.status()).state, 'off');
});

test('a different Shelly does not inherit schedule ownership', async () => {
  const { service, jobs, switchDevice } = plug();
  await service.set(true);
  switchDevice();
  await service.set(false);
  assert.equal(jobs().length, 4);
});

test('untracked jobs remain disabled when writing ownership fails', async () => {
  const { rpc, jobs } = plug();
  const service = createSchedule(rpc, () => ({}), () => { throw new Error('disk'); });
  await assert.rejects(service.set(true), /disk/);
  assert.equal(jobs().filter(job => job.enable).length, 0);
});

test('track navigation handles start, wrap and empty folders', () => {
  assert.equal(chooseTrack('previous', 0, 13), 12);
  assert.equal(chooseTrack('next', 12, 13), 0);
  assert.equal(chooseTrack('first', 5, 13), 0);
  assert.throws(() => chooseTrack('first', -1, 0), /prázdná/);
});

test('Shelly POST uses SHA-256 HTTP Digest and increases the nonce counter', async () => {
  const headers = [];
  const rpc = createRpc('http://127.0.0.1', 'fixture-only', async (url, options) => {
    assert.equal(url.pathname, '/rpc');
    assert.equal(options.method, 'POST');
    const { method, id } = JSON.parse(options.body);
    assert.equal(method, 'Switch.GetStatus');
    headers.push(options.headers.Authorization);
    if (!options.headers.Authorization) return new Response(null, { status: 401, headers: {
      'WWW-Authenticate': 'Digest qop="auth", realm="fixture", nonce="fixture", algorithm=SHA-256',
    } });
    return Response.json({ id, result: { output: true } });
  });
  assert.equal((await rpc('Switch.GetStatus')).output, true);
  assert.equal((await rpc('Switch.GetStatus')).output, true);
  assert.equal(headers[0], undefined);
  assert.match(headers[1], /uri="\/rpc".*algorithm=SHA-256.*nc=00000001.*response="[0-9a-f]{64}"/);
  assert.match(headers[2], /nc=00000002/);
});
