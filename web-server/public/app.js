'use strict';

const el = id => document.getElementById(id);
const many = selector => [...document.querySelectorAll(selector)];
const targets = ['lights', 'music'];
const lightButtons = many('[data-light]');
const musicButtons = [el('play-pause'), ...many('[data-music]')];
const dailyEnable = el('daily-enable'), dailyDisable = el('daily-disable');
const volume = el('volume');
let local, device, dirty = false, sliding = false, connected = false, running = false, reading = false;
let serverBase = 0, uiBase = 0, revision = 0;

function message(id, text = '', error = false) {
  const node = el(id);
  if (node.textContent !== text) node.textContent = text;
  node.dataset.error = error;
}

function badge(id, text, on = false, error = false) {
  message(id, text, error);
  el(id).dataset.on = on;
}

async function request(url, data) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 24000);
  try {
    const options = { cache: 'no-store', signal: controller.signal };
    if (data) Object.assign(options, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const res = await fetch(url, options);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || 'Příkaz nebyl potvrzen.');
    return body;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Server neodpovídá včas. Ověřte stav před opakováním.');
    if (error instanceof TypeError) throw new Error('Spojení s Raspberry Pi není dostupné.');
    throw error;
  } finally { clearTimeout(timer); }
}

function remaining(at) {
  const secs = Math.max(0, Math.ceil((at - serverBase - (performance.now() - uiBase)) / 1000));
  const hours = Math.floor(secs / 3600);
  const min = Math.floor(secs / 60) % 60;
  const sec = String(secs % 60).padStart(2, '0');
  return `${hours ? `${hours} h ` : ''}${min} min ${sec} s`;
}

function counters() {
  if (!local) return;
  for (const key of targets) {
    const item = local.eve[key];
    const labels = { starting: 'Spouštím…', done: 'Spuštěno', missed: 'Čas zmeškán', failed: item?.error || 'Start selhal' };
    const text = !item ? 'Bez plánu' : item.status === 'pending' ? `Za ${remaining(item.at)}` : labels[item.status];
    message(`${key}-eve`, text, ['missed', 'failed'].includes(item?.status));
  }
  if (!local.clock.isEve) {
    const days = Math.max(1, Math.ceil((local.clock.nextEve - local.now) / 86400000));
    message('eve-note', `Do Štědrého dne: ${days} dní. Časy lze nastavit 24. prosince.`);
  } else message('eve-note', `Čas na Pi: ${local.clock.localTime} (${local.clock.timezone}). Prázdné pole = bez automatického startu.`);
}

function render() {
  badge('connection', connected ? 'Pi online' : local ? 'Bez spojení' : 'Připojuji…', connected, !connected && !!local);
  const disabled = !connected || running;
  el('eve-fields').disabled = disabled || !local?.clock.isEve;
  el('clear-eve').disabled = !targets.some(key => local?.eve[key]?.status === 'pending');
  if (local) {
    if (!dirty) for (const key of targets) {
      const input = el(`${key}-time`);
      const item = local.eve[key];
      if (document.activeElement !== input) input.value = item?.status === 'pending' ? item.time : '';
    }
    const music = local.music;
    const isPlaying = music.mode === 'playing';
    badge('music-state', isPlaying ? 'Hraje' : music.mode === 'paused' ? 'Pozastaveno' : 'Zastaveno', isPlaying);
    el('play-pause').textContent = isPlaying ? 'Pozastavit' : 'Přehrát';
    el('track').textContent = music.error || (music.title ? `${music.number}/${music.count} · ${music.title}` : `${music.count} skladeb připraveno`);
    if (!sliding) { volume.value = music.volume; el('volume-value').textContent = `${music.volume} %`; }
    for (const button of musicButtons) button.disabled = disabled;
    volume.disabled = disabled;
  }
  const lights = device?.lights;
  badge('light-state', typeof lights?.on === 'boolean' ? lights.on ? 'Svítí' : 'Zhasnuto' : lights ? 'Nedostupné' : 'Zjišťuji stav…', lights?.on === true, !!lights?.error);
  for (const button of lightButtons) button.disabled = disabled || !lights || !!lights.error;
  const schedule = device?.schedule;
  const labels = { on: 'Aktivní', off: 'Neaktivní', partial: `Neúplný (${schedule?.active}/4)` };
  badge('daily-state', schedule?.error ? 'Nedostupný' : labels[schedule?.state] || 'Zjišťuji stav…', schedule?.state === 'on', !!schedule?.error);
  dailyEnable.textContent = schedule?.state === 'partial' ? 'Doplnit denní plán' : 'Zapnout denní plán';
  dailyEnable.disabled = disabled || !schedule?.state || schedule.state === 'on';
  dailyDisable.disabled = disabled || !schedule?.total;
  el('other-schedules').hidden = !(schedule?.other > 0);
  if (schedule?.other > 0) el('other-schedules').textContent = `Jiné plány v zásuvce (${schedule.other}) zůstávají beze změny.`;
  counters();
}

function cacheLocal(data) {
  local = data;
  serverBase = data.now;
  uiBase = performance.now();
}

function cacheDevice(data) {
  device = data;
  for (const [key, id] of [['lights', 'lights-feedback'], ['schedule', 'daily-feedback']]) {
    if (data[key].error) message(id, data[key].error, true);
    else if (el(id).dataset.wasOffline === 'true') message(id);
    el(id).dataset.wasOffline = !!data[key].error;
  }
}

async function poll() {
  if (running) return;
  const version = revision;
  try {
    const status = await request('/api/status');
    if (version !== revision) return;
    cacheLocal(status);
    connected = true;
  } catch {
    if (version !== revision) return;
    connected = false;
    badge('connection', 'Bez spojení', false, true);
  }
  render();
}

async function pollDevice() {
  if (running || reading) return;
  reading = true;
  const version = revision;
  try {
    const result = await request('/api/device');
    if (version === revision) cacheDevice(result);
  } catch { /* Connection status is checked separately. */ }
  finally { reading = false; render(); }
}

async function action(section, operation, refreshDevice = false) {
  if (running || !connected) return;
  running = true; revision++;
  message(`${section}-feedback`, 'Posílám příkaz…');
  render();
  try {
    await operation();
    message(`${section}-feedback`, 'Hotovo.');
  } catch (error) { message(`${section}-feedback`, error.message, true); }
  finally {
    running = false;
    render();
    void poll();
    if (refreshDevice) void pollDevice();
  }
}

el('eve-form').addEventListener('input', () => { dirty = true; });
function saveEve(values) {
  return action('eve', async () => {
    cacheLocal(await request('/api/eve', values));
    dirty = false;
  });
}
el('eve-form').addEventListener('submit', event => {
  event.preventDefault();
  void saveEve(Object.fromEntries(targets.map(key => [key, el(`${key}-time`).value || null])));
});
el('clear-eve').addEventListener('click', () => void saveEve({ lights: null, music: null }));
for (const button of many('[data-minutes]')) button.addEventListener('click', () => {
  const [h, m] = local.clock.localTime.split(':').map(Number);
  const minute = h * 60 + m + Number(button.dataset.minutes);
  if (minute >= 1440) return message('eve-feedback', 'Rychlý čas by byl až po půlnoci.', true);
  const text = [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
  for (const key of targets) el(`${key}-time`).value = text;
  dirty = true;
  message('eve-feedback', 'Oba časy jsou vyplněné. Potvrďte tlačítkem Uložit časy.');
});
for (const button of lightButtons) button.addEventListener('click', () => void action('lights', async () => {
  device.lights = await request('/api/lights', { on: button.dataset.light === 'on' });
}, true));
function musicAction(command, value) {
  return action('music', async () => { local.music = await request('/api/music', { command, value }); sliding = false; });
}
el('play-pause').addEventListener('click', () => void musicAction(local.music.mode === 'playing' ? 'pause' : 'play'));
for (const button of many('[data-music]')) button.addEventListener('click', () => void musicAction(button.dataset.music));
volume.addEventListener('input', () => { sliding = true; el('volume-value').textContent = `${volume.value} %`; });
volume.addEventListener('change', async () => { await musicAction('volume', Number(volume.value)); sliding = false; render(); });
for (const [button, enable] of [[dailyEnable, true], [dailyDisable, false]]) button.addEventListener('click', () => {
  void action('daily', async () => { device.schedule = await request('/api/schedule', { enable }); }, true);
});
for (const type of ['visibilitychange', 'pageshow', 'online']) window.addEventListener(type, () => { void poll(); void pollDevice(); });
setInterval(counters, 1000);
setInterval(poll, 2500);
setInterval(pollDevice, 9000);
void poll();
void pollDevice();
