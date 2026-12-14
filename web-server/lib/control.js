'use strict'

const outputId = 0

const daily = [
  { key: 'morningOn', timespec: '0 0 6 * * *', on: true },
  { key: 'morningOff', timespec: '0 0 8 * * *', on: false },
  { key: 'eveningOn', timespec: '0 30 15 * * *', on: true },
  { key: 'eveningOff', timespec: '0 0 22 * * *', on: false },
]

const pad = (n) => String(n).padStart(2, '0')

const jobSpec = (def, enable) => ({
  enable,
  timespec: def.timespec,
  calls: [{ method: 'Switch.Set', params: { id: outputId, on: def.on } }],
})

module.exports = {
  outputId,
  daily,
  clock,
  parseStart,
  dueStatus,
  serial,
  sameJob,
  createSchedule,
  chooseTrack,
}

function createSchedule(rpc, savedIds, persistIds) {
  const lock = serial()

  async function read() {
    const info = await rpc('Shelly.GetDeviceInfo')

    if (typeof info?.id !== 'string' || !info.id)
      throw new Error('Shelly nevrátil identifikátor zařízení.')
    const list = await rpc('Schedule.List')

    if (!Array.isArray(list?.jobs))
      throw new Error('Shelly nevrátil seznam časových plánů.')
    const ids = { ...savedIds(info.id) }

    const entries = daily.map((def) => ({
      def,
      job: list.jobs.find(
        (job) => job.id === ids[def.key] && sameJob(job, def),
      ),
    }))

    return { device: info.id, jobs: list.jobs, entries, ids }
  }

  function summary({ entries, jobs }) {
    const owned = entries.filter((entry) => entry.job)
    const active = owned.filter((entry) => entry.job.enable === true).length

    return {
      active,
      total: owned.length,
      state: active === 4 ? 'on' : owned.length ? 'partial' : 'off',
      other: jobs.filter(
        (job) => !owned.some((entry) => entry.job.id === job.id),
      ).length,
    }
  }

  async function update(enable) {
    const snap = await read()
    const missing = snap.entries.filter((entry) => !entry.job).length

    if (enable && missing && snap.jobs.length + missing > 20) {
      throw new Error(
        'V zásuvce není místo pro všechny čtyři časy. Jiné plány nebyly změněny.',
      )
    }

    for (const { def, job } of snap.entries) {
      if (enable) {
        let id = job?.id

        if (!job) {
          // A failed write must not leave behind an active, untracked job.
          ;({ id } = await rpc('Schedule.Create', jobSpec(def, false)))

          if (!Number.isInteger(id))
            throw new Error('Shelly nepotvrdil číslo nového plánu.')
          const next = { ...snap.ids, [def.key]: id }

          try {
            await persistIds(snap.device, next)
          } catch (error) {
            try {
              await rpc('Schedule.Delete', { id })
            } catch {
              /* Job remains disabled. */
            }

            throw error
          }

          snap.ids = next
        }

        if (job?.enable !== true)
          await rpc('Schedule.Update', { id, enable: true })
      } else {
        if (job) await rpc('Schedule.Delete', { id: job.id })

        if (Object.hasOwn(snap.ids, def.key)) {
          delete snap.ids[def.key]
          await persistIds(snap.device, snap.ids)
        }
      }
    }

    const state = summary(await read())

    if (state.state !== (enable ? 'on' : 'off'))
      throw new Error('Shelly nepotvrdil kompletní změnu plánu.')
    return state
  }

  return {
    status: () => lock(async () => summary(await read())),
    set: (enable) => lock(() => update(enable)),
  }
}

function sameJob(job, def) {
  if (!job || !sameCron(job.timespec, def.timespec) || job.calls?.length !== 1)
    return false

  const call = job.calls[0]
  const params = call?.params

  return (
    call?.method === 'Switch.Set' &&
    params?.id === outputId &&
    params.on === def.on &&
    Object.keys(params).length === 2
  )
}

function chooseTrack(action, current, length) {
  if (length < 1) throw new Error('Složka hudby je prázdná.')
  if (action === 'first') return 0
  if (current < 0) return action === 'previous' ? length - 1 : 0
  return (current + (action === 'previous' ? -1 : 1) + length) % length
}

function clock(at) {
  const d = new Date(at)
  const isEve = d.getMonth() === 11 && d.getDate() === 24
  const thisEve = new Date(d.getFullYear(), 11, 24)

  const nextEve =
    d >= new Date(d.getFullYear(), 11, 25)
      ? new Date(d.getFullYear() + 1, 11, 24)
      : thisEve

  return {
    isEve,
    nextEve: +nextEve,
    timezone: new Intl.DateTimeFormat().resolvedOptions().timeZone,
    localTime: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  }
}

function dueStatus(entry, now) {
  if (!entry || entry.status !== 'pending' || entry.at > now) return null

  const start = new Date(entry.at),
    today = new Date(now)

  const sameDay =
    start.getFullYear() === today.getFullYear() &&
    start.getMonth() === today.getMonth() &&
    start.getDate() === today.getDate()
  return sameDay && now - entry.at <= 60_000 ? 'run' : 'missed'
}

function parseStart(value, now) {
  if (value === null) return null

  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error('Zadejte čas ve formátu HH:MM.')
  }

  const [h, m] = value.split(':').map(Number)
  const at = new Date(now)
  at.setHours(h, m, 0, 0)

  if (at.getHours() !== h || at.getMinutes() !== m)
    throw new Error('Tento čas dnes podle hodin Pi neexistuje.')
  if (+at <= now) throw new Error('Vyberte dnešní čas, který ještě nenastal.')
  return { at: +at, time: value, status: 'pending' }
}

function sameCron(value, expected) {
  const fields = String(value).trim().split(/\s+/)
  if (fields.length === 5) fields.unshift('0')
  if (fields.length === 7 && fields[6] === '*') fields.pop()
  return fields.join(' ') === expected
}

function serial() {
  let tail = Promise.resolve()

  return (fn) => {
    const run = tail.then(fn)
    tail = run.catch(() => {})
    return run
  }
}
