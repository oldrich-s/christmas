# Christmas control

## Deployment and interface

001: The Node.js app shall start from `server.js` on the Raspberry Pi and serve the dashboard on the local router network in Wi-Fi station mode.

002: The dashboard shall be usable in iPhone portrait view and show Christmas Eve first, followed by manual controls and the after-Eve lights schedule.

## Christmas Eve

003: On any day, the user shall be able to schedule one start later on the Raspberry Pi's current local date by saving a delay in hours and minutes. The dashboard shall show the remaining time.

016: Quick buttons shall fill in the indicated delay without scheduling a start.

017: The dashboard shall submit a duration. The Raspberry Pi shall start measuring that duration when it accepts the save and persist the corresponding absolute deadline using its own clock.

004: The Raspberry Pi shall run the scheduled start without an open browser. Manual controls shall remain available.

010: The scheduled sequence shall start music first and command the tree lights on two seconds after playback starts. If music does not start, the sequence shall not send the lights-on command.

014: If scheduled playback fails to start or cannot be confirmed, the app shall clean up the failed player, wait briefly and retry once. The two-second lights delay shall begin only after playback is confirmed.

## Manual controls

005: The user shall be able to switch the tree lights on and off through the Shelly plug over the local network.

009: The app shall contact the Shelly plug at its built-in mDNS URL, `http://shellyplugsg3-5432045d0374.local`, without a password or a deployment configuration file.

006: By default, the Raspberry Pi shall play the local playlist from the `hudba` folder next to `web-server` (`/home/vanoce/vanoce/hudba` on the Pi). The dashboard shall provide play, pause, next track, previous track, first track and volume controls.

015: The app shall record music startup failures in the service log with the failure stage, available mpv diagnostics and the outcome of any retry.

## After-Eve lights schedule

007: The user shall be able to install a daily schedule on the Shelly plug for lights on at 06:00 and 15:30 and off at 08:00 and 22:00, in the plug's local time. The plug shall execute this schedule independently of the dashboard.

008: The user shall be able to see the schedule status and remove the schedule installed by this app without removing unrelated Shelly schedules.

## Power

011: The dashboard shall let the user confirm and request a clean shutdown of the Raspberry Pi without changing the Shelly relay or its schedules.

012: The app shall accept shutdown only as an explicitly confirmed same-origin dashboard request and shall execute only a fixed system power-off command.

013: The dashboard shall report whether the shutdown request was accepted, rejected or unconfirmed. Loss of the connection shall not be presented as proof that it is safe to unplug.
