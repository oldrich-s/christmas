'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  clock,
  daily,
  parseStart,
  dueStatus,
  createSchedule,
  chooseTrack,
} = require('../lib/control')
const { createEve } = require('../server')
const { createRpc } = require('../lib/shelly')

const day = (h, m = 0, d = 14) => +new Date(2026, 11, d, h, m)

test('one-time starts are accepted on an ordinary day and Christmas Eve, for later today only', () => {
  assert.equal(clock(day(12)).isEve, false)

  for (const invalid of [0, -1, 1.5, 1440, '15', '15:30', undefined]) {
    assert.throws(() => parseStart(invalid, day(12)), /odklad/)
  }

  assert.equal(parseStart(null, day(12)), null)
  assert.equal(parseStart(210, day(12, 0, 24)).at, day(15, 30, 24))
  const entry = parseStart(210, day(12))
  assert.equal(entry.at, day(15, 30))
  assert.equal(dueStatus(entry, day(15)), null)
  assert.equal(dueStatus(entry, day(15, 30)), 'run')
  assert.equal(dueStatus(entry, day(15, 32)), 'missed')
  const lastMinute = parseStart(1, day(23, 58) + 50_000)
  assert.equal(lastMinute.at, day(23, 59) + 50_000)
  assert.throws(() => parseStart(2, day(23, 58) + 50_000), /ještě dnes/)
  assert.equal(dueStatus(lastMinute, day(0, 0, 15)), 'missed')
})

test('a full relative minute starts at save, survives live clock steps, and is stored as an absolute deadline', async () => {
  const savedAt = day(12, 32) + 50_000

  let wall = savedAt,
    elapsed = 100,
    starts = 0
  const store = stateStore({ start: null })

  const trigger = {
    music: () => {
      starts++
    },
    lights: () => {},
  }

  const eve = createEve(
    store,
    trigger,
    () => wall,
    async () => {},
    () => elapsed,
  )

  await eve.set(1)
  assert.equal(store.current().start.at, day(12, 33) + 50_000)
  assert.equal(eve.remainingMs(), 60_000)
  wall += 5 * 60_000
  elapsed += 10_000
  await eve.tick()
  assert.equal(eve.remainingMs(), 50_000)
  assert.equal(starts, 0)
  wall = savedAt - 120_000
  elapsed += 49_999
  await eve.tick()
  assert.equal(starts, 0)
  elapsed++
  await eve.tick()
  assert.equal(starts, 1)

  wall = savedAt
  await eve.set(17)

  const restarted = createEve(
    store,
    trigger,
    () => wall,
    async () => {},
  )

  wall += 16 * 60_000
  assert.equal(restarted.remainingMs(), 60_000)
  await restarted.tick()
  assert.equal(starts, 1)
  wall += 60_000
  await restarted.tick()
  assert.equal(starts, 2)
})

test('confirmed music comes first, then a 2000 ms wait, then lights; the sequence runs once', async () => {
  const calls = []
  let now = day(15)
  let confirmPlayback, finishDelay, notifyMusic, notifyDelay

  const musicStarted = new Promise((resolve) => {
    notifyMusic = resolve
  })

  const delayStarted = new Promise((resolve) => {
    notifyDelay = resolve
  })

  const store = stateStore({ start: null })

  const trigger = {
    music: () =>
      new Promise((resolve) => {
        calls.push('music')
        confirmPlayback = resolve
        notifyMusic()
      }),
    lights: async () => {
      calls.push('lights')
    },
  }

  const wait = (ms) =>
    new Promise((resolve) => {
      calls.push(ms)
      finishDelay = resolve
      notifyDelay()
    })

  const eve = createEve(
    store,
    trigger,
    () => now,
    wait,
    () => now,
  )

  await eve.set(30)
  await eve.tick()
  assert.deepEqual(calls, [])
  now = day(15, 30)
  const ticks = Promise.all([eve.tick(), eve.tick()])
  await musicStarted
  assert.deepEqual(calls, ['music'])
  confirmPlayback()
  await delayStarted
  assert.deepEqual(calls, ['music', 2000])
  finishDelay()
  await ticks
  assert.equal(store.current().start.status, 'done')
  await createEve(store, trigger, () => now, wait).tick()
  assert.deepEqual(calls, ['music', 2000, 'lights'])
})

test('cancelled, legacy, interrupted and failed music starts do not turn on the lights', async () => {
  const calls = []
  let now = day(15)

  const store = stateStore({
    eve: { music: parseStart(1, now) },
    schedules: { device: { morningOn: 1 } },
    volume: 64,
  })

  const trigger = {
    music: async () => {
      calls.push('music')
      throw new Error('audio')
    },
    lights: async () => {
      calls.push('lights')
    },
  }

  const wait = async () => {
    calls.push('wait')
  }

  const eve = createEve(
    store,
    trigger,
    () => now,
    wait,
    () => now,
  )

  await eve.set(1)
  await eve.set(null)
  now = day(15, 1)
  await eve.tick()
  assert.deepEqual(calls, [])
  await eve.set(1)
  now = day(15, 2)
  await eve.tick()
  assert.deepEqual(calls, ['music'])
  assert.equal(store.current().start.status, 'failed')
  assert.match(store.current().start.error, /audio/)
  store.change({ start: { ...store.current().start, status: 'lighting' } })
  await createEve(store, trigger, () => now, wait).tick()
  assert.equal(store.current().start.status, 'failed')
  assert.deepEqual(calls, ['music'])
  assert.deepEqual(store.current().schedules, { device: { morningOn: 1 } })
  assert.equal(store.current().volume, 64)
})

test('daily jobs run at the requested times; reinstallation is idempotent and removal is scoped', async () => {
  const { service, jobs, rpc, definitions } = plug()

  assert.deepEqual(
    daily.map((d) => [d.timespec, d.on]),
    [
      ['0 0 6 * * *', true],
      ['0 0 8 * * *', false],
      ['0 30 15 * * *', true],
      ['0 0 22 * * *', false],
    ],
  )

  const other = await rpc('Schedule.Create', {
    enable: true,
    timespec: '0 0 21 * * *',
    calls: [{ method: 'Switch.Set', params: { id: 0, on: true } }],
  })

  assert.equal((await service.status()).state, 'off')
  await Promise.all([service.set(true), service.set(true)])
  assert.equal(jobs().length, 5)

  assert.deepEqual(await service.status(), {
    state: 'on',
    total: 4,
    active: 4,
    other: 1,
  })

  // The same numeric ID no longer identifies our job if somebody edited its action.
  definitions.get(2).calls[0].params.on = false
  await service.set(false)

  assert.deepEqual(
    jobs().map((j) => j.id),
    [other.id, 2],
  )

  assert.equal((await service.status()).state, 'off')
})

test('a different Shelly does not inherit schedule ownership', async () => {
  const { service, jobs, switchDevice } = plug()
  await service.set(true)
  switchDevice()
  await service.set(false)
  assert.equal(jobs().length, 4)
})

test('untracked jobs remain disabled when writing ownership fails', async () => {
  const { rpc, jobs } = plug()

  const service = createSchedule(
    rpc,
    () => ({}),
    () => {
      throw new Error('disk')
    },
  )

  await assert.rejects(service.set(true), /disk/)
  assert.equal(jobs().filter((job) => job.enable).length, 0)
})

test('track navigation handles start, wrap and empty folders', () => {
  assert.equal(chooseTrack('previous', 0, 13), 12)
  assert.equal(chooseTrack('next', 12, 13), 0)
  assert.equal(chooseTrack('first', 5, 13), 0)
  assert.throws(() => chooseTrack('first', -1, 0), /prázdná/)
})

test('Shelly POST uses SHA-256 HTTP Digest and increases the nonce counter', async () => {
  const headers = []

  const rpc = createRpc(
    'http://127.0.0.1',
    'fixture-only',
    async (url, options) => {
      assert.equal(url.pathname, '/rpc')
      assert.equal(options.method, 'POST')
      const { method, id } = JSON.parse(options.body)
      assert.equal(method, 'Switch.GetStatus')
      headers.push(options.headers.Authorization)

      if (!options.headers.Authorization)
        return new Response(null, {
          status: 401,
          headers: {
            'WWW-Authenticate':
              'Digest qop="auth", realm="fixture", nonce="fixture", algorithm=SHA-256',
          },
        })

      return Response.json({ id, result: { output: true } })
    },
  )

  assert.equal((await rpc('Switch.GetStatus')).output, true)
  assert.equal((await rpc('Switch.GetStatus')).output, true)
  assert.equal(headers[0], undefined)

  assert.match(
    headers[1],
    /uri="\/rpc".*algorithm=SHA-256.*nc=00000001.*response="[0-9a-f]{64}"/,
  )

  assert.match(headers[2], /nc=00000002/)
})

function plug() {
  const definitions = new Map()

  let ids = {},
    id = 0,
    device = 'shelly-xyz'

  const jobs = () =>
    [...definitions.values()].map((value) => structuredClone(value))

  const rpc = async (method, params) => {
    if (method === 'Shelly.GetDeviceInfo') return { id: device }
    if (method === 'Schedule.List') return { jobs: jobs() }

    if (method === 'Schedule.Create') {
      definitions.set(++id, { ...structuredClone(params), id })
      return { id }
    }

    if (method === 'Schedule.Update') {
      definitions.get(params.id).enable = params.enable
      return {}
    }

    if (method === 'Schedule.Delete') {
      definitions.delete(params.id)
      return {}
    }

    throw new Error(`Unexpected call ${method}`)
  }

  return {
    rpc,
    jobs,
    definitions,
    switchDevice: () => {
      device = 'shelly-new'
    },
    service: createSchedule(
      rpc,
      (deviceId) => ids[deviceId],
      (deviceId, values) => {
        ids[deviceId] = { ...values }
      },
    ),
  }
}

function stateStore(initial) {
  let state = initial

  return {
    current: () => state,
    change: (patch) => {
      state = { ...state, ...patch }
    },
  }
}
