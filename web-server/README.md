# Vánoce on Raspberry Pi

A Czech-language dashboard for an iPhone on the same trusted Wi-Fi as the Pi and Shelly. The phone is a remote control; music comes out of the Pi. The app uses local Shelly RPC (Gen2/Gen3 family) on switch output `0`, not Matter or cloud control.

## Deploy on the Pi

1. Back up the existing Pi `server.js` before replacing it. Copy this project into `/home/vanoce/vanoce/web-server`, keeping the `lib/`, `public/` and `test/` directories intact. Copy the existing `hudba` directory separately so the tracks are directly inside `/home/vanoce/hudba`.
2. In SSH, check `node --version` (18 or later, preferably a currently supported LTS), `timedatectl` (correct local timezone and synchronized time), and `command -v mpv`. Install `mpv` with `sudo apt install mpv` if missing. Verify playback under the same user and audio environment as the boot service.
3. In `/home/vanoce/vanoce/web-server`, configure the Pi:

   ```sh
   umask 077
   test -e config.json || cp config.example.json config.json
   chmod 600 config.json
   nano config.json
   npm install
   npm test
   ```

   Set `shellyUrl` to the plug's current LAN URL, e.g. `http://192.168.1.42`. Confirm the address in the router or the plug's own web interface; use a DHCP reservation if possible. If the plug requires authentication, set its **Shelly** password in `shellyPassword`, not the SSH password. Keep `config.json` private; it is not served by the app. `SHELLY_URL`, `SHELLY_PASSWORD`, `AUDIO_DIR`, `AUDIO_DEVICE` and `PORT` can override the file when set in the service environment.

4. Check that the existing boot service starts this `server.js` and runs as a user that can read the tracks and config, write `data/`, and use the speaker. Keep the existing service/port arrangement: set `port` to the actual Node listening port if it is not 80 (for example if a reverse proxy handles port 80). Do not start a second instance over the running service. Restart the existing service and visit `http://vanoce.local/` on Wi-Fi (include `:port` if using a non-default direct port). If `.local` does not resolve on the iPhone, use the Pi's current LAN IP. Only add trusted local DNS aliases to `allowedHosts` if needed. The dashboard trusts the LAN; do not port-forward or expose it publicly.

## Audio and schedules

1. Try **Přehrát**. If you get no sound, connect or pair the speaker in the OS first. Run `mpv --audio-device=help` in the Pi audio environment to see available values. Leave `audioDevice` empty for the OS default, or set it to the exact listed device ID. With Bluetooth or a desktop-session sound server, a system service running at boot may not have a usable speaker session even if playback works in an interactive login. Verify after a reboot before relying on it.
2. Try **Rozsvítit** and **Zhasnout**. A green **Svítí** badge confirms the plug reports its relay on, not that a bulb is drawing power.
3. On Dec 24, set either or both times and choose **Uložit časy**. Times use the Pi clock. Closing the phone browser does not stop the countdown. A start missed by more than one minute is shown as missed rather than starting unexpectedly later. After a failed start, use manual control or choose a new future time.
4. **Zapnout denní plán** installs four jobs on the plug, which must have its own correct timezone and time synchronization. **Odebrat plán** removes this app's jobs only. Neither button immediately changes the relay. Other Shelly jobs may still affect the lights. If a Shelly update stops partway through, read the status and retry or remove the app's jobs. Preserve `data/state.json` across updates: it tracks schedule ownership, timer state and volume. If it is lost, remove orphaned jobs in the plug UI after checking their times. Do not run another copy of this dashboard against the same plug with a different state directory.

## Verification

`npm test` exercises the time rules, the Shelly schedule workflow with in-memory jobs, the Digest request flow with fake responses and track-selection logic. It does not switch your real lights or start a speaker. Use the dashboard to verify actual relay switching, schedule creation and removal, audio and restart behavior on the Pi. For an end-to-end timer check, on December 24 set the two starts a minute apart and close the browser.
