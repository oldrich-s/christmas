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

const launchTimeoutMs = 3500
const confirmationTimeoutMs = 3500
const retryDelayMs = 1000
const diagnosticLimit = 2048

module.exports = { createMusic }

async function createMusic({
  audioDir,
  audioDevice,
  initialVolume,
  persistVolume,
}) {
  const lock = serial()
  const diagnostics = new WeakMap()
  const retiring = new WeakSet()

  function logFailure(stage, reason, player) {
    const details = diagnostics.get(player)

    const describe = (text) =>
      String(text ?? '')
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .trim()

    console.warn(
      `[mpv] ${stage}: ${describe(reason)}; exit=${player?.exitCode ?? '-'}; signal=${player?.signalCode ?? '-'}; output=${describe(details?.tail) || '(none)'}`,
    )
  }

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
    playingState = 'idle'
    if (running) retiring.add(running)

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

      try {
        if (
          !(await Promise.race([exited.then(() => true), delay(700, false)]))
        ) {
          running.kill('SIGKILL')

          if (
            !(await Promise.race([exited.then(() => true), delay(700, false)]))
          ) {
            logFailure(
              'cleanup',
              'mpv did not exit after SIGTERM and SIGKILL',
              running,
            )

            throw new Error('Starý přehrávač se nepodařilo zastavit.')
          }
        }
      } finally {
        running.removeListener('close', done)
      }
    }

    child = undefined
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
      '--no-input-terminal',
      '--msg-level=all=warn',
      '--volume-max=100',
      '--gapless-audio=no',
      `--input-ipc-server=${socketPath}`,
      `--volume=${volume}`,
      `--pause=${paused ? 'yes' : 'no'}`,
    ]

    if (audioDevice) args.push(`--audio-device=${audioDevice}`)
    args.push('--', path.join(audioDir, list[index]))

    const proc = spawn('mpv', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !['SHELLY_PASSWORD', 'VANOCE_PASSWORD'].includes(key.toUpperCase()),
        ),
      ),
    })

    child = proc
    let spawnError
    const details = { tail: '' }
    diagnostics.set(proc, details)

    for (const stream of [proc.stdout, proc.stderr]) {
      stream.setEncoding('utf8')

      stream.on('data', (text) => {
        details.tail = (details.tail + text).slice(-diagnosticLimit)
      })
    }

    proc.once('error', (error) => {
      spawnError = error
    })

    proc.once('close', (code) => {
      lock(async () => {
        if (child !== proc || retiring.has(proc)) return

        child = undefined
        playingState = 'idle'

        if (code === 0 && index + 1 < list.length) await launch(index + 1)
        else if (code !== 0) {
          logFailure(
            'player exit',
            spawnError?.message ?? 'mpv exited after socket startup',
            proc,
          )

          problem = spawnError
            ? 'Přehrávač mpv nelze spustit.'
            : 'mpv nemohl přehrát skladbu. Zkontrolujte zvukový výstup.'
        }
      }).catch((error) => {
        problem = error.message
      })
    })

    const deadline = performance.now() + launchTimeoutMs
    let ipcError

    while (
      !closed &&
      !spawnError &&
      proc.exitCode === null &&
      proc.signalCode === null &&
      performance.now() < deadline
    ) {
      try {
        await ipc(socketPath, ['get_property', 'idle-active'])
        playingState = paused ? 'paused' : 'playing'
        return
      } catch (error) {
        ipcError = error
        await delay(75)
      }
    }

    const exited = proc.exitCode !== null || proc.signalCode !== null

    logFailure(
      spawnError ? 'spawn' : exited ? 'early exit' : 'IPC startup',
      spawnError?.message ??
        (exited
          ? 'mpv exited before IPC was ready'
          : closed
            ? 'service stopping'
            : `readiness deadline; last IPC error: ${ipcError?.message ?? '-'}`),
      proc,
    )

    await stop()

    problem =
      spawnError?.code === 'ENOENT'
        ? 'Přehrávač mpv nelze spustit. Nainstalujte mpv na Pi.'
        : 'mpv se nepodařilo spustit. Zkontrolujte zvukový výstup.'
    throw new Error(problem)
  }

  async function action(command, value) {
    if (closed) throw new Error('Přehrávač se vypíná.')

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
        try {
          await ipc(socketPath, ['set_property', 'pause', false])
        } catch (error) {
          logFailure('resume', error.message, child)
          throw error
        }

        playingState = 'playing'
      }

      return status()
    }

    const wasPaused = playingState === 'paused'
    if (!child) await scan()

    if (!list.length) {
      if (command === 'play') logFailure('playlist', problem)
      throw new Error(problem)
    }

    if (command === 'play') await launch(Math.max(0, index))
    else if (command === 'first' && !child) index = 0
    else await launch(chooseTrack(command, index, list.length), wasPaused)
    return status()
  }

  // The IPC socket can answer before playback begins. For the timed sequence,
  // confirm that mpv's playback position actually advances before arming lights.
  async function playAndConfirm() {
    await action('play')
    const player = child
    const deadline = performance.now() + confirmationTimeoutMs
    let previous
    let ipcError

    while (
      player &&
      player.exitCode === null &&
      player.signalCode === null &&
      !closed &&
      performance.now() < deadline
    ) {
      const position = await ipc(socketPath, [
        'get_property',
        'time-pos',
      ]).catch((error) => {
        ipcError = error
        return undefined
      })

      if (Number.isFinite(position)) {
        if (Number.isFinite(previous) && position > previous) return

        previous = position
      }

      await delay(60)
    }

    const reason = closed
      ? 'service stopping'
      : player?.exitCode != null || player?.signalCode != null
        ? 'mpv exited before playback was confirmed'
        : `no advancing playback position; last IPC error: ${ipcError?.message ?? '-'}`
    logFailure('playback confirmation', reason, player)
    throw new Error('mpv nepotvrdil přehrávání.')
  }

  async function startForSequence() {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await playAndConfirm()
        if (attempt === 2) console.info('[mpv] scheduled play: retry succeeded')
        return
      } catch (error) {
        console.warn(
          `[mpv] scheduled play: attempt ${attempt}/2 failed: ${error.message}`,
        )

        try {
          await stop()
        } catch (cleanupError) {
          console.warn(
            `[mpv] scheduled play: aborted; cleanup failed: ${cleanupError.message}`,
          )

          problem = cleanupError.message
          throw cleanupError
        }

        if (closed || attempt === 2) {
          problem = error.message
          throw error
        }

        console.info(`[mpv] scheduled play: retrying in ${retryDelayMs} ms`)
        await delay(retryDelayMs)
      }
    }
  }

  await scan()

  return {
    status,
    action: (command, value) => lock(() => action(command, value)),
    startForSequence: () => lock(startForSequence),
    close: () => {
      closed = true

      return lock(async () => {
        await stop()
        if (tempDir) await fs.rm(tempDir, { recursive: true, force: true })
      })
    },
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
