'use strict'

const fs = require('node:fs/promises')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const { serial, chooseTrack } = require('./control')

const exts = /\.(m4a|mp3|flac|ogg|opus|wav|aac)$/i
const sort = new Intl.Collator('cs', { numeric: true, sensitivity: 'base' })

module.exports = { createMusic }

async function createMusic({
  audioDir,
  audioDevice,
  initialVolume,
  persistVolume,
}) {
  const lock = serial()

  let list = [],
    index = -1,
    volume = initialVolume,
    child,
    socketPath,
    tempDir

  let playingState = 'idle',
    problem = null,
    closed = false

  const status = () => ({
    mode: playingState,
    count: list.length,
    number: index >= 0 ? index + 1 : null,
    title: list[index]?.replace(exts, '') ?? null,
    volume,
    error: problem,
  })

  async function scan() {
    try {
      const entries = await fs.readdir(audioDir, { withFileTypes: true })
      const current = list[index]

      list = entries
        .filter(
          (item) =>
            item.isFile() && !item.name.startsWith('.') && exts.test(item.name),
        )
        .map((item) => item.name)
        .sort(sort.compare)
      index = list.indexOf(current)

      problem = list.length
        ? null
        : 'Ve složce hudby nejsou podporované zvukové soubory.'
    } catch {
      list = []
      index = -1
      problem = 'Složku s hudbou nelze otevřít.'
    }
  }

  async function stop() {
    const running = child
    child = undefined
    playingState = 'idle'

    if (
      running &&
      running.exitCode === null &&
      running.signalCode === null &&
      running.pid
    ) {
      let done

      const exited = new Promise((resolve) => {
        done = resolve
        running.once('close', done)
      })

      running.kill('SIGTERM')

      if (!(await Promise.race([exited.then(() => true), delay(700, false)]))) {
        running.kill('SIGKILL')

        if (!(await Promise.race([exited.then(() => true), delay(700, false)])))
          throw new Error('Starý přehrávač se nepodařilo zastavit.')
      }

      running.removeListener('close', done)
    }

    if (socketPath) await fs.rm(socketPath, { force: true })
  }

  async function launch(i, paused = false) {
    if (closed) throw new Error('Přehrávač se vypíná.')
    await stop()

    if (!list[i])
      throw new Error(problem ?? 'Ve složce hudby nejsou žádné skladby.')
    index = i
    problem = null
    tempDir ??= await fs.mkdtemp(path.join(os.tmpdir(), 'vanoce-'))
    socketPath = path.join(tempDir, 'mpv.sock')

    const args = [
      '--no-config',
      '--no-video',
      '--no-terminal',
      '--volume-max=100',
      '--gapless-audio=no',
      `--input-ipc-server=${socketPath}`,
      `--volume=${volume}`,
      `--pause=${paused ? 'yes' : 'no'}`,
    ]

    if (audioDevice) args.push(`--audio-device=${audioDevice}`)
    args.push('--', path.join(audioDir, list[index]))

    const proc = spawn('mpv', args, {
      stdio: 'ignore',
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !['SHELLY_PASSWORD', 'VANOCE_PASSWORD'].includes(key.toUpperCase()),
        ),
      ),
    })

    child = proc
    let spawnFailed = false

    proc.once('error', () => {
      spawnFailed = true
    })

    proc.once('close', (code) => {
      lock(async () => {
        if (child !== proc) return

        child = undefined
        playingState = 'idle'

        if (code === 0 && index + 1 < list.length) await launch(index + 1)
        else if (code !== 0)
          problem = spawnFailed
            ? 'Přehrávač mpv nelze spustit.'
            : 'mpv nemohl přehrát skladbu. Zkontrolujte zvukový výstup.'
      }).catch((error) => {
        problem = error.message
      })
    })

    for (let attempt = 0; attempt < 35; attempt++) {
      if (spawnFailed || proc.exitCode !== null || proc.signalCode !== null)
        break

      try {
        await ipc(socketPath, ['get_property', 'idle-active'])
        playingState = paused ? 'paused' : 'playing'
        return
      } catch {
        await delay(75)
      }
    }

    await stop()

    problem = spawnFailed
      ? 'Přehrávač mpv nelze spustit. Nainstalujte mpv na Pi.'
      : 'mpv se nepodařilo spustit. Zkontrolujte zvukový výstup.'
    throw new Error(problem)
  }

  async function action(command, value) {
    if (command === 'volume') {
      if (!Number.isInteger(value) || value < 0 || value > 100)
        throw new Error('Hlasitost musí být číslo od 0 do 100.')
      if (child) await ipc(socketPath, ['set_property', 'volume', value])
      await persistVolume(value)
      volume = value
      return status()
    }

    if (command === 'pause') {
      if (playingState === 'playing') {
        await ipc(socketPath, ['set_property', 'pause', true])
        playingState = 'paused'
      }

      return status()
    }

    if (command === 'play' && child) {
      if (playingState === 'paused') {
        await ipc(socketPath, ['set_property', 'pause', false])
        playingState = 'playing'
      }

      return status()
    }

    const wasPaused = playingState === 'paused'
    if (!child) await scan()
    if (!list.length) throw new Error(problem)

    if (command === 'play') await launch(Math.max(0, index))
    else if (command === 'first' && !child) index = 0
    else await launch(chooseTrack(command, index, list.length), wasPaused)
    return status()
  }

  // The IPC socket can answer before playback begins. For the timed sequence,
  // confirm that mpv's playback position actually advances before arming lights.
  async function startForSequence() {
    await action('play')
    const player = child
    const deadline = Date.now() + 3500
    let previous

    while (
      player &&
      player.exitCode === null &&
      player.signalCode === null &&
      Date.now() < deadline
    ) {
      const position = await ipc(socketPath, [
        'get_property',
        'time-pos',
      ]).catch(() => undefined)

      if (Number.isFinite(position)) {
        if (Number.isFinite(previous) && position > previous) return

        previous = position
      }

      await delay(60)
    }

    throw new Error('mpv nepotvrdil přehrávání.')
  }

  await scan()

  return {
    status,
    action: (command, value) => lock(() => action(command, value)),
    startForSequence: () => lock(startForSequence),
    close: () =>
      lock(async () => {
        closed = true
        await stop()
        if (tempDir) await fs.rm(tempDir, { recursive: true, force: true })
      }),
  }
}

function ipc(socketPath, command) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath)
    let buffer = ''

    function finish(error, value) {
      socket.destroy()

      if (error) reject(error)
      else resolve(value)
    }

    socket.setTimeout(550, () => finish(new Error('Přehrávač neodpovídá.')))
    socket.on('error', finish)
    socket.on('close', () => reject(new Error('Přehrávač ukončil spojení.')))
    socket.setEncoding('utf8')

    socket.on('connect', () =>
      socket.write(`${JSON.stringify({ command, request_id: 1 })}\n`),
    )

    socket.on('data', (chunk) => {
      buffer += chunk

      if (buffer.length > 32768)
        return finish(new Error('Neplatná odpověď přehrávače.'))
      let newline

      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let message

        try {
          message = JSON.parse(line)
        } catch {
          continue
        }

        if (message.request_id !== 1) continue

        return message.error === 'success'
          ? finish(null, message.data)
          : finish(new Error('Přehrávač příkaz nepřijal.'))
      }
    })
  })
}
