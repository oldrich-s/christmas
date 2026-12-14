'use strict'

const el = (id) => document.getElementById(id)
const many = (selector) => [...document.querySelectorAll(selector)]
const hoursInput = el('delay-hours')
const minutesInput = el('delay-minutes')

const localStartFormat = new Intl.DateTimeFormat('cs-CZ', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

const lightButtons = many('[data-light]')
const musicButtons = [el('play-pause'), ...many('[data-music]')]

const dailyEnable = el('daily-enable'),
  dailyDisable = el('daily-disable')
const volume = el('volume')
const shutdownButton = el('shutdown-pi')
let powerState = 'ready'
shutdownButton.addEventListener('click', () => void shutDownPi())

let local,
  device,
  dirty = false,
  sliding = false,
  connected = false,
  running = false,
  reading = false

let uiBase = 0,
  revision = 0

el('eve-form').addEventListener('input', () => {
  dirty = true
})

el('eve-form').addEventListener('submit', (event) => {
  event.preventDefault()

  const hours = Number(hoursInput.value),
    minutes = Number(minutesInput.value)

  if (
    !Number.isInteger(hours) ||
    hours < 0 ||
    hours > 23 ||
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > 59 ||
    hours + minutes === 0
  )
    return message(
      'eve-feedback',
      'Zadejte alespoň jednu minutu (minuty 0–59).',
      true,
    )

  void saveEve(hours * 60 + minutes)
})

el('clear-eve').addEventListener('click', () => void saveEve(null))

for (const button of many('[data-minutes]'))
  button.addEventListener('click', () => {
    fillDelay(Number(button.dataset.minutes))
    dirty = true
    message('eve-feedback', 'Odklad je vyplněný. Odpočet začne až po uložení.')
  })

for (const button of lightButtons)
  button.addEventListener(
    'click',
    () =>
      void action(
        'lights',
        async () => {
          device.lights = await request('/api/lights', {
            on: button.dataset.light === 'on',
          })
        },
        true,
      ),
  )

el('play-pause').addEventListener(
  'click',
  () => void musicAction(local.music.mode === 'playing' ? 'pause' : 'play'),
)

for (const button of many('[data-music]'))
  button.addEventListener('click', () => void musicAction(button.dataset.music))

volume.addEventListener('input', () => {
  sliding = true
  el('volume-value').textContent = `${volume.value} %`
})

volume.addEventListener('change', async () => {
  await musicAction('volume', Number(volume.value))
  sliding = false
  render()
})

for (const [button, enable] of [
  [dailyEnable, true],
  [dailyDisable, false],
])
  button.addEventListener('click', () => {
    void action(
      'daily',
      async () => {
        device.schedule = await request('/api/schedule', { enable })
      },
      true,
    )
  })

for (const type of ['visibilitychange', 'pageshow', 'online'])
  window.addEventListener(type, () => {
    void poll()
    void pollDevice()
  })

setInterval(counters, 1000)
setInterval(poll, 2500)
setInterval(pollDevice, 9000)
void poll()
void pollDevice()

function musicAction(command, value) {
  return action('music', async () => {
    local.music = await request('/api/music', { command, value })
    sliding = false
  })
}

function saveEve(delayMinutes) {
  return action('eve', async () => {
    cacheLocal(await request('/api/eve', { delayMinutes }))
    dirty = false

    fillDelay(
      local.eve?.status === 'pending' ? local.eve.delayMinutes : undefined,
    )
  })
}

async function shutDownPi() {
  if (running || !connected || powerState !== 'ready') return

  if (
    !window.confirm(
      'Vypnout Raspberry Pi? Hudba se zastaví, ale světla a plán v zásuvce Shelly se nezmění.',
    )
  )
    return

  powerState = 'sending'
  revision++

  message(
    'shutdown-feedback',
    'Odesílám požadavek. Zatím neodpojujte napájení.',
  )

  render()

  try {
    const reply = await request('/api/shutdown', { confirm: true })
    if (reply.accepted !== true) throw new Error('Shutdown not acknowledged')
    powerState = 'accepted'

    message(
      'shutdown-feedback',
      'Požadavek přijat. Počkejte, až Pi dokončí vypnutí (obvykle do 30 sekund). Samotný výpadek stránky nestačí.',
    )
  } catch (error) {
    if (error.httpStatus && error.httpStatus !== 504) {
      powerState = 'ready'
      message('shutdown-feedback', error.message, true)
    } else {
      powerState = 'unknown'

      message(
        'shutdown-feedback',
        'Vypnutí se nepodařilo potvrdit. Ověřte stav Pi před odpojením napájení.',
        true,
      )
    }
  } finally {
    render()
    if (powerState === 'ready') void poll()
  }
}

async function action(section, operation, refreshDevice = false) {
  if (running || !connected || powerState !== 'ready') return

  running = true
  revision++
  message(`${section}-feedback`, 'Posílám příkaz…')
  render()

  try {
    await operation()
    message(`${section}-feedback`, 'Hotovo.')
  } catch (error) {
    message(`${section}-feedback`, error.message, true)
  } finally {
    running = false
    render()
    void poll()
    if (refreshDevice) void pollDevice()
  }
}

async function poll() {
  if (running || powerState === 'sending' || powerState === 'accepted') return

  const version = revision

  try {
    const status = await request('/api/status')
    if (version !== revision) return

    cacheLocal(status)
    connected = true
  } catch {
    if (version !== revision) return

    connected = false
    badge('connection', 'Bez spojení', false, true)
  }

  render()
}

async function pollDevice() {
  if (running || reading || powerState !== 'ready') return

  reading = true
  const version = revision

  try {
    const result = await request('/api/device')
    if (version === revision) cacheDevice(result)
  } catch {
    /* Connection status is checked separately. */
  } finally {
    reading = false
    render()
  }
}

function render() {
  if (powerState === 'accepted') badge('connection', 'Pi se vypíná')
  else
    badge(
      'connection',
      connected ? 'Pi online' : local ? 'Bez spojení' : 'Připojuji…',
      connected,
      !connected && !!local,
    )

  const disabled = !connected || running || powerState !== 'ready'
  shutdownButton.disabled = disabled
  const inSequence = ['starting', 'lighting'].includes(local?.eve?.status)
  el('eve-fields').disabled = disabled || !local || inSequence
  el('clear-eve').disabled = local?.eve?.status !== 'pending'

  if (local) {
    if (
      !dirty &&
      document.activeElement !== hoursInput &&
      document.activeElement !== minutesInput
    ) {
      fillDelay(
        local.eve?.status === 'pending' ? local.eve.delayMinutes : undefined,
      )
    }

    const music = local.music
    const isPlaying = music.mode === 'playing'

    badge(
      'music-state',
      isPlaying
        ? 'Hraje'
        : music.mode === 'paused'
          ? 'Pozastaveno'
          : 'Zastaveno',
      isPlaying,
    )

    el('play-pause').textContent = isPlaying ? 'Pozastavit' : 'Přehrát'

    el('track').textContent =
      music.error ||
      (music.title
        ? `${music.number}/${music.count} · ${music.title}`
        : `${music.count} skladeb připraveno`)

    if (!sliding) {
      volume.value = music.volume
      el('volume-value').textContent = `${music.volume} %`
    }

    for (const button of musicButtons) button.disabled = disabled
    volume.disabled = disabled
  }

  const lights = device?.lights

  badge(
    'light-state',
    typeof lights?.on === 'boolean'
      ? lights.on
        ? 'Svítí'
        : 'Zhasnuto'
      : lights
        ? 'Nedostupné'
        : 'Zjišťuji stav…',
    lights?.on === true,
    !!lights?.error,
  )

  for (const button of lightButtons)
    button.disabled = disabled || !lights || !!lights.error
  const schedule = device?.schedule

  const labels = {
    on: 'Aktivní',
    off: 'Neaktivní',
    partial: `Neúplný (${schedule?.active}/4)`,
  }

  badge(
    'daily-state',
    schedule?.error
      ? 'Nedostupný'
      : labels[schedule?.state] || 'Zjišťuji stav…',
    schedule?.state === 'on',
    !!schedule?.error,
  )

  dailyEnable.textContent =
    schedule?.state === 'partial' ? 'Doplnit denní plán' : 'Zapnout denní plán'
  dailyEnable.disabled = disabled || !schedule?.state || schedule.state === 'on'
  dailyDisable.disabled = disabled || !schedule?.total
  el('other-schedules').hidden = !(schedule?.other > 0)

  if (schedule?.other > 0)
    el('other-schedules').textContent =
      `Jiné plány v zásuvce (${schedule.other}) zůstávají beze změny.`
  counters()
}

function badge(id, text, on = false, error = false) {
  message(id, text, error)
  el(id).dataset.on = on
}

function cacheDevice(data) {
  device = data

  for (const [key, id] of [
    ['lights', 'lights-feedback'],
    ['schedule', 'daily-feedback'],
  ]) {
    if (data[key].error) message(id, data[key].error, true)
    else if (el(id).dataset.wasOffline === 'true') message(id)
    el(id).dataset.wasOffline = !!data[key].error
  }
}

function cacheLocal(data) {
  local = data
  uiBase = performance.now()
}

function counters() {
  if (!local) return

  const item = local.eve

  const labels = {
    starting: 'Spouštím hudbu…',
    lighting: 'Hudba hraje, rozsvěcím…',
    done: 'Hudba a světla spuštěny',
    missed: 'Čas zmeškán',
    failed: item?.error || 'Start selhal',
  }

  const text = !item
    ? 'Bez plánu'
    : item.status === 'pending'
      ? `Za ${remaining(item.remainingMs ?? Math.max(0, item.at - local.now))}`
      : labels[item.status]
  message('start-countdown', text, ['missed', 'failed'].includes(item?.status))

  const estimate =
    item?.status === 'pending'
      ? local.now + (item.remainingMs ?? Math.max(0, item.at - local.now))
      : NaN
  el('start-estimate').hidden = !Number.isFinite(estimate)

  if (Number.isFinite(estimate))
    message(
      'start-estimate',
      `Přibližný start: ${localStartFormat.format(estimate)}`,
    )

  const days = Math.max(
    1,
    Math.ceil((local.clock.nextEve - local.now) / 86400000),
  )

  message(
    'eve-date',
    local.clock.isEve ? '24. PROSINCE' : `DO ŠTĚDRÉHO DNE: ${days} dní`,
  )

  message(
    'eve-note',
    'Odpočet běží od uložení. Nejdřív hudba, o 2 sekundy později světla.',
  )
}

function fillDelay(totalMinutes) {
  hoursInput.value =
    totalMinutes == null ? '' : String(Math.floor(totalMinutes / 60))
  minutesInput.value = totalMinutes == null ? '' : String(totalMinutes % 60)
}

function message(id, text = '', error = false) {
  const node = el(id)
  if (node.textContent !== text) node.textContent = text
  node.dataset.error = error
}

function remaining(ms) {
  const secs = Math.max(
    0,
    Math.ceil((ms - (performance.now() - uiBase)) / 1000),
  )

  const hours = Math.floor(secs / 3600)
  const min = Math.floor(secs / 60) % 60
  const sec = String(secs % 60).padStart(2, '0')
  return `${hours ? `${hours} h ` : ''}${min} min ${sec} s`
}

async function request(url, data) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 24000)

  try {
    const options = { cache: 'no-store', signal: controller.signal }

    if (data)
      Object.assign(options, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      })

    if (url === '/api/shutdown')
      Object.assign(options, {
        mode: 'same-origin',
        redirect: 'error',
        referrerPolicy: 'same-origin',
      })

    const res = await fetch(url, options)
    const body = await res.json()

    if (!res.ok)
      throw Object.assign(new Error(body.error || 'Příkaz nebyl potvrzen.'), {
        httpStatus: res.status,
      })

    return body
  } catch (error) {
    if (error.name === 'AbortError')
      throw new Error('Server neodpovídá včas. Ověřte stav před opakováním.')

    if (error instanceof TypeError)
      throw new Error('Spojení s Raspberry Pi není dostupné.')
    throw error
  } finally {
    clearTimeout(timer)
  }
}
