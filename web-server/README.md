# Vánoce on Raspberry Pi

A Czech-language dashboard for an iPhone on the same trusted Wi-Fi as the Pi and Shelly. The phone is a remote control; music comes out of the Pi. The app uses local Shelly RPC (Gen2/Gen3 family) on switch output `0`, not Matter or cloud control.

## Deploy on the Pi

1. Back up the existing Pi `server.js` before replacing it. Copy this project into `/home/vanoce/vanoce/web-server`, keeping the `lib/`, `public/` and `test/` directories intact. Keep the tracks directly in `/home/vanoce/vanoce/hudba`, next to `web-server`. The app finds `hudba` relative to `server.js`, regardless of the service's working directory. No music path setting is needed for this layout.
2. In SSH, check `node --version` (18 or later, preferably a currently supported LTS), `timedatectl` (correct local timezone and synchronized time), and `command -v mpv`. Install `mpv` with `sudo apt install mpv` if missing. Verify playback under the same user and audio environment as the boot service.
3. In `/home/vanoce/vanoce/web-server`, run `npm install` and `npm test`. The app uses `http://shellyplugsg3-5432045d0374.local` without authentication; no config file is needed. If the app reports the plug is unreachable, check that the Pi itself can resolve and reach it with `curl -fsS --max-time 5 http://shellyplugsg3-5432045d0374.local/rpc/Shelly.GetDeviceInfo`.

4. Check that the existing boot service starts this `server.js` and runs as a user that can read the tracks, write `data/`, and use the speaker. Keep the existing service/port arrangement: set `PORT` in the service environment if Node listens on a port other than 80 (for example if a reverse proxy handles port 80). Do not start a second instance over the running service. Restart the existing service and visit `http://vanoce.local/` on Wi-Fi (include `:port` if using a non-default direct port). If `.local` does not resolve on the iPhone, use the Pi's current LAN IP. The dashboard trusts the LAN; do not port-forward or expose it publicly.

## Audio and schedules

1. Try **Přehrát**. If you get no sound, connect or pair the speaker in the OS first. Run `mpv --audio-device=help` in the Pi audio environment to see available values. The app uses the OS default unless `AUDIO_DEVICE` in the service environment names a device from the list. With Bluetooth or a desktop-session sound server, a system service running at boot may not have a usable speaker session even if playback works in an interactive login. Verify after a reboot before relying on it.
2. Try **Rozsvítit** and **Zhasnout**. A green **Svítí** badge confirms the plug reports its relay on, not that a bulb is drawing power.
3. On any day, enter a delay in hours and minutes or pick a preset, then choose **Uložit odklad**. The full delay starts when the Pi accepts the save. The Pi uses its own clock and requires that the delay end on its current local date. It runs the countdown even with the browser closed. The estimated start displayed in the dashboard uses the phone's time zone and is for reference only. Music starts first; once `mpv` reports playback, the Pi waits two seconds before commanding the lights on. If startup fails, the Pi stops the failed player, waits one second and retries once. If neither attempt confirms playback, no lights-on command is sent. A start missed by more than one minute or not started before midnight is shown as missed. After a failure, use manual control or choose a new time. If upgrading from the old two-time countdown, set a new time; the old independent starts are not reused.
4. **Zapnout denní plán** installs four jobs on the plug, which must have its own correct timezone and time synchronization. **Odebrat plán** removes this app's jobs only. Neither button immediately changes the relay. Other Shelly jobs may still affect the lights. If a Shelly update stops partway through, read the status and retry or remove the app's jobs. Preserve `data/state.json` across updates: it tracks schedule ownership, timer state and volume. If it is lost, remove orphaned jobs in the plug UI after checking their times. Do not run another copy of this dashboard against the same plug with a different state directory.

## Shut down before unplugging

1. Tap **Vypnout Raspberry Pi** at the bottom of the dashboard and confirm. This stops the Pi, not the Shelly; use **Zhasnout** separately if wanted.
2. Wait for the Pi to finish shutting down before disconnecting power. Allow at least 30 seconds under normal conditions and check the Pi itself if in doubt; the web page going offline is not proof. For the first test, keep the Pi visible and learn its model-specific shutdown LED behavior. Reconnect power to start it again.

### One-time service permission

The button calls systemd-logind over the system D-Bus without elevating the web service. Keep `NoNewPrivileges=yes`, keep the service running as `vanoce`, and use the dashboard only on your trusted LAN. No sudoers rule is needed.

On the Pi, make sure `polkitd` is installed (`sudo apt install polkitd` if missing). Install ufs[[/mounts/local/c/Users/osv/Documents/private/christmas/web-server/49-vanoce-poweroff.rules|the polkit rule]] from the project directory and restart the updated app:

```sh
cd /home/vanoce/vanoce/web-server
sudo install -o root -g root -m 0644 49-vanoce-poweroff.rules /etc/polkit-1/rules.d/49-vanoce-poweroff.rules
sudo systemctl restart vanoce.service
```

This allows the `vanoce` account to request power-off even with another session logged in. It does not grant reboot, permission to override shutdown inhibitors, or general root access. If the service uses a different account, use that account in the rule. If the obsolete dedicated `/etc/sudoers.d/vanoce-poweroff` file was installed solely for this app, it can be removed. Test once with the Pi accessible; confirming the button will really power it off.

## Playback diagnostics

If music fails to start or starts late after a reboot, run `sudo journalctl -u vanoce.service -b -n 80 --no-pager` on the Pi and look for `[mpv]` entries. The log shows where startup failed, the available mpv output and whether a scheduled retry succeeded. Manual **Přehrát** logs failures without retrying.

## Verification

`npm test` exercises the time rules, the Shelly schedule workflow with in-memory jobs, the Digest request flow with fake responses and track-selection logic. It does not switch your real lights or start a speaker. Use the dashboard to verify actual relay switching, schedule creation and removal, audio and restart behavior on the Pi. For an end-to-end check, pause the music, turn the lights off manually, then select **1 min**, save the delay, and close the browser. For a cold-start check, reboot first and set the countdown without pressing **Přehrát**. Listen for the music to start, then watch for the lights to come on about two seconds later.
