'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const { execFile } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { createRpc } = require('./lib/shelly')
const { createMusic } = require('./lib/music')

const {
  outputId,
  clock,
  parseStart,
  dueStatus,
  serial,
  createSchedule,
} = require('./lib/control')

const shellyUrl = 'http://shellyplugsg3-5432045d0374.local'

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
}

if (require.main === module) {
  main()
    .then(({ server, stop }) => {
      console.log(`Vánoce listening on port ${server.address().port}`)

      for (const signal of ['SIGINT', 'SIGTERM'])
        process.once(signal, () => {
          stop().catch((error) => {
            console.error(error.message)
            process.exitCode = 1
          })
        })
    })
    .catch((error) => {
      console.error(error.message)
      process.exitCode = 1
    })
}

module.exports = { main, createEve }

async function main(config = runtimeOptions()) {
  let poweroffRequested = false
  let poweroffInFlight

  const published = Object.fromEntries(
    Object.entries(assets).map(([url, [name, type]]) => [
      url,
      { type, body: fs.readFileSync(path.join(__dirname, 'public', name)) },
    ]),
  )

  const store = setupStore(config.stateDir)
  const rpc = createRpc(shellyUrl)
  const lightsLock = serial()

  const setLights = (on) =>
    lightsLock(async () => {
      await rpc('Switch.Set', { id: outputId, on })
      const result = await rpc('Switch.GetStatus', { id: outputId })

      if (result?.output !== on)
        throw new Error('Shelly nepotvrdil požadovaný stav světel.')
    })

  const schedule = createSchedule(
    rpc,
    (id) =>
      Object.hasOwn(store.current().schedules, id)
        ? store.current().schedules[id]
        : {},
    (id, values) =>
      store.change({
        schedules: { ...store.current().schedules, [id]: { ...values } },
      }),
  )

  const music = await createMusic({
    ...config,
    initialVolume: store.current().volume,
    persistVolume: (volume) => store.change({ volume }),
  })

  const shutdown = new AbortController()

  const eve = createEve(
    store,
    {
      lights: () => setLights(true),
      music: () => music.startForSequence(),
    },
    Date.now,
    (ms) => delay(ms, undefined, { signal: shutdown.signal }),
  )

  function snapshot() {
    const now = Date.now()
    const entry = store.current().start

    const timerState =
      entry?.status === 'pending'
        ? { ...entry, remainingMs: eve.remainingMs(now) }
        : entry && now - entry.at < 36 * 3600_000
          ? entry
          : null
    return { now, clock: clock(now), eve: timerState, music: music.status() }
  }

  async function readDevice() {
    let lights

    try {
      const state = await rpc('Switch.GetStatus', { id: outputId })

      if (typeof state?.output !== 'boolean')
        throw new Error('Shelly nevrátil stav světel.')
      lights = { on: state.output }
    } catch (error) {
      return {
        lights: { error: error.message },
        schedule: { error: error.message },
      }
    }

    try {
      return { lights, schedule: await schedule.status() }
    } catch (error) {
      return { lights, schedule: { error: error.message } }
    }
  }

  let reading

  function device() {
    reading ??= readDevice().finally(() => {
      reading = undefined
    })

    return reading
  }

  const server = http.createServer(
    { requestTimeout: 12_000, headersTimeout: 10_000 },
    async (req, res) => {
      headers(res)

      try {
        if (!hostAllowed(req.headers.host))
          throw httpError('Nepovolený název serveru.', 403)
        const url = req.url

        if (req.method === 'GET' && Object.hasOwn(published, url)) {
          const { body, type } = published[url]
          res.writeHead(200, { 'Content-Type': type })
          return res.end(body)
        }

        if (req.method === 'GET' && url === '/api/status')
          return respond(res, 200, snapshot())

        if (req.method === 'GET' && url === '/api/device')
          return respond(res, 200, await device())

        if (
          req.method !== 'POST' ||
          ![
            '/api/eve',
            '/api/lights',
            '/api/music',
            '/api/schedule',
            '/api/shutdown',
          ].includes(url)
        ) {
          return respond(res, 404, { error: 'Nenalezeno.' })
        }

        if (
          !mutationIsLocal(req) ||
          (url === '/api/shutdown' && !req.headers.origin)
        )
          throw httpError('Požadavek není ze stejné stránky.', 403)
        const input = await readBody(req)

        if (url === '/api/shutdown') {
          if (input.confirm !== true || Object.keys(input).length !== 1)
            throw httpError('Vypnutí je nutné potvrdit.', 400)

          if (!poweroffRequested) {
            poweroffInFlight ??= requestPoweroff()
              .then(() => {
                poweroffRequested = true
              })
              .catch((error) => {
                console.error('Pi poweroff:', error.message)

                if (error.killed)
                  throw httpError(
                    'Pi nepotvrdilo výsledek vypnutí. Ověřte jeho stav před odpojením.',
                    504,
                  )

                throw httpError(
                  'Vypnutí bylo odmítnuto. Zkontrolujte oprávnění služby.',
                  503,
                )
              })
              .finally(() => {
                poweroffInFlight = undefined
              })

            await poweroffInFlight
          }

          return respond(res, 202, { accepted: true })
        }

        if (poweroffRequested || poweroffInFlight)
          throw httpError('Raspberry Pi se vypíná.', 503)

        if (url === '/api/lights') {
          if (typeof input.on !== 'boolean')
            throw httpError('Neplatný stav světel.', 400)
          await setLights(input.on)
          return respond(res, 200, { on: input.on })
        }

        if (url === '/api/schedule') {
          if (typeof input.enable !== 'boolean')
            throw httpError('Neplatný stav plánu.', 400)
          return respond(res, 200, await schedule.set(input.enable))
        }

        if (url === '/api/music') {
          if (
            !['play', 'pause', 'next', 'previous', 'first', 'volume'].includes(
              input.command,
            )
          ) {
            throw httpError('Neplatný příkaz přehrávače.', 400)
          }

          return respond(
            res,
            200,
            await music.action(input.command, input.value),
          )
        }

        await eve.set(input.delayMinutes)
        return respond(res, 200, snapshot())
      } catch (error) {
        if (!res.destroyed)
          respond(res, error.status ?? 422, {
            error: error.code
              ? 'Operaci se nepodařilo dokončit na Pi.'
              : error.message,
          })

        if (error.code) console.error(error.code, error.message)
      }
    },
  )

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, config.bind, resolve)
  })

  let ticking = false

  const tick = () => {
    if (ticking || poweroffRequested || poweroffInFlight) return

    ticking = true

    eve
      .tick()
      .catch((error) => console.error('Christmas Eve timer:', error.message))
      .finally(() => {
        ticking = false
      })
  }

  const interval = setInterval(tick, 500)
  tick()

  return {
    server,
    stop: async () => {
      clearInterval(interval)
      shutdown.abort()
      await music.close()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function readBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''))
    throw httpError('Vyžadováno JSON.', 415)

  if (Number(req.headers['content-length']) > 2048)
    throw httpError('Příliš dlouhý požadavek.', 413)
  let size = 0
  const chunks = []

  for await (const chunk of req) {
    size += chunk.length
    if (size > 2048) throw httpError('Příliš dlouhý požadavek.', 413)
    chunks.push(chunk)
  }

  try {
    const decoded = JSON.parse(Buffer.concat(chunks))

    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded))
      throw new Error()
    return decoded
  } catch {
    throw httpError('Neplatný požadavek.', 400)
  }
}

function setupStore(folder) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const file = path.join(folder, 'state.json')

  let state = jsonFile(file, {
    start: null,
    schedules: {},
    volume: 45,
  })

  if (
    !state?.schedules ||
    !Number.isInteger(state.volume) ||
    state.volume < 0 ||
    state.volume > 100
  ) {
    throw new Error('Neplatný soubor data/state.json.')
  }

  return {
    current: () => state,
    change(patch) {
      const next = { ...state, ...patch }

      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`, {
        mode: 0o600,
      })

      fs.renameSync(`${file}.tmp`, file)
      state = next
    },
  }
}

function createEve(
  store,
  trigger,
  now = Date.now,
  wait = delay,
  elapsed = () => performance.now(),
) {
  const lock = serial()
  let active

  // While the process runs, wall clock steps must not shorten or extend a saved delay.
  // After a restart the persisted absolute deadline is the reference, as before.
  const timeFor = (start, wall) =>
    active && active.entry === start
      ? start.at + (elapsed() - active.deadline)
      : wall
  const entry = store.current().start

  if (entry?.status === 'starting' || entry?.status === 'lighting') {
    store.change({
      start: {
        ...entry,
        status: 'failed',
        error: 'Start nebyl dokončen před vypnutím Pi.',
      },
    })
  }

  const tick = () =>
    lock(async () => {
      const start = store.current().start
      const decision = dueStatus(start, timeFor(start, now()))
      if (!decision) return

      if (decision === 'missed') {
        store.change({ start: { ...start, status: 'missed' } })
        return
      }

      // Persist that the sequence was claimed before any hardware action; never replay on reboot.
      store.change({ start: { ...start, status: 'starting' } })
      let failure = 'Hudba se nespustila. Povel k rozsvícení nebyl odeslán.'

      try {
        await trigger.music()
        // Start the wait immediately after confirmation, not after writing the status to disk.
        const waiting = wait(2000)
        failure = 'Hudba se spustila, ale rozsvícení nebylo potvrzeno.'

        await Promise.all([
          waiting,
          Promise.resolve().then(() => {
            store.change({ start: { ...start, status: 'lighting' } })
          }),
        ])

        await trigger.lights()
      } catch (error) {
        store.change({
          start: {
            ...start,
            status: 'failed',
            error: `${failure} ${error.message}`,
          },
        })

        return
      }

      store.change({ start: { ...start, status: 'done' } })
    })

  return {
    tick,
    remainingMs: (wall = now()) => {
      const start = store.current().start

      return start?.status === 'pending'
        ? Math.max(0, start.at - timeFor(start, wall))
        : 0
    },
    set: (minutes) =>
      lock(() => {
        const savedAt = now()
        const savedElapsed = elapsed()
        const parsed = parseStart(minutes, savedAt)

        if (parsed !== null || store.current().start?.status === 'pending') {
          store.change({ start: parsed })

          active = parsed
            ? { entry: parsed, deadline: savedElapsed + (parsed.at - savedAt) }
            : undefined
        }
      }),
  }
}

function headers(res) {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')

  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  )
}

function hostAllowed(host) {
  if (typeof host !== 'string' || !/^[a-z0-9.-]+(?::\d+)?$/i.test(host))
    return false

  const name = host.toLowerCase().split(':')[0].replace(/\.$/, '')
  const device = os.hostname().toLowerCase()

  const localAddresses = Object.values(os.networkInterfaces())
    .flat()
    .filter((a) => a?.family === 'IPv4')
    .map((a) => a.address)

  return [
    device,
    `${device.split('.')[0]}.local`,
    'localhost',
    '127.0.0.1',
    ...localAddresses,
  ].includes(name)
}

function httpError(message, status) {
  return Object.assign(new Error(message), { status })
}

function jsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return fallback

    throw error
  }
}

function mutationIsLocal(req) {
  const site = req.headers['sec-fetch-site']
  if (site && !['same-origin', 'none'].includes(site)) return false

  // Direct HTTP and a same-host TLS terminator both work; proxy request headers are not trusted.
  const origin = req.headers.origin

  return (
    !origin ||
    origin === `http://${req.headers.host}` ||
    origin === `https://${req.headers.host}`
  )
}

function requestPoweroff() {
  // logind authorizes the caller via polkit; the service itself never elevates.
  const args = [
    '--system',
    '--allow-interactive-authorization=no',
    'call',
    'org.freedesktop.login1',
    '/org/freedesktop/login1',
    'org.freedesktop.login1.Manager',
    'PowerOff',
    'b',
    'false',
  ]

  return new Promise((resolve, reject) => {
    execFile('/usr/bin/busctl', args, { timeout: 5000 }, (error) =>
      error ? reject(error) : resolve(),
    )
  })
}

function respond(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function runtimeOptions() {
  const port = Number(process.env.PORT ?? 80)

  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Neplatný port.')

  return {
    port,
    bind: process.env.HOST ?? '0.0.0.0',
    audioDevice: process.env.AUDIO_DEVICE,
    audioDir: process.env.AUDIO_DIR
      ? path.resolve(process.env.AUDIO_DIR)
      : path.resolve(__dirname, '..', 'hudba'),
    stateDir: path.resolve(
      process.env.VANOCE_STATE_DIR ?? path.join(__dirname, 'data'),
    ),
  }
}
