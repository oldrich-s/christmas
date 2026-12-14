'use strict'

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const http = require('node:http')
const { createRpc } = require('./lib/shelly')
const { createMusic } = require('./lib/music')

const {
  outputId,
  targets,
  clock,
  parseStarts,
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

  const eve = createEve(store, {
    lights: () => setLights(true),
    music: () => music.action('play'),
  })

  function snapshot() {
    const now = Date.now()

    const starts = Object.fromEntries(
      targets.map((key) => {
        const entry = store.current().eve[key]
        return [key, entry && now - entry.at < 36 * 3600_000 ? entry : null]
      }),
    )

    return { now, clock: clock(now), eve: starts, music: music.status() }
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
          !['/api/eve', '/api/lights', '/api/music', '/api/schedule'].includes(
            url,
          )
        ) {
          return respond(res, 404, { error: 'Nenalezeno.' })
        }

        if (!mutationIsLocal(req))
          throw httpError('Požadavek není ze stejné stránky.', 403)
        const input = await readBody(req)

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

        await eve.set(input)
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
    if (ticking) return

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
    eve: { lights: null, music: null },
    schedules: {},
    volume: 45,
  })

  if (
    !state?.eve ||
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

function createEve(store, trigger, now = Date.now) {
  const lock = serial()

  const tick = () =>
    lock(async () => {
      const at = now()
      const due = []
      const eve = { ...store.current().eve }

      for (const key of targets) {
        const entry = eve[key]
        const decision = dueStatus(entry, at)
        if (decision === 'missed') eve[key] = { ...entry, status: 'missed' }

        if (decision === 'run') {
          eve[key] = { ...entry, status: 'starting' }
          due.push(key)
        }
      }

      if (!targets.some((key) => eve[key] !== store.current().eve[key])) return

      store.change({ eve })

      // Record the start before dispatch; do not replay a potentially completed action after a crash.
      await Promise.all(
        due.map(async (key) => {
          let result

          try {
            await trigger[key]()
            result = { status: 'done' }
          } catch (error) {
            result = { status: 'failed', error: error.message }
          }

          const current = store.current().eve

          store.change({
            eve: { ...current, [key]: { ...current[key], ...result } },
          })
        }),
      )
    })

  const setup = { ...store.current().eve }

  for (const key of targets) {
    if (setup[key]?.status === 'starting')
      setup[key] = {
        ...setup[key],
        status: 'failed',
        error: 'Start nebyl potvrzen před vypnutím Pi.',
      }
  }

  if (targets.some((key) => setup[key] !== store.current().eve[key]))
    store.change({ eve: setup })

  return {
    tick,
    set: (values) =>
      lock(() => {
        const parsed = parseStarts(values, now())
        // Preserve completed history when saving or clearing pending starts.
        const current = store.current().eve

        for (const key of targets) {
          if (parsed[key] === null && current[key]?.status !== 'pending')
            parsed[key] = current[key] ?? null
        }

        store.change({ eve: parsed })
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
