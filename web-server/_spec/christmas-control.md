# Christmas control

## Deployment and interface

001: The Node.js app shall start from `server.js` on the Raspberry Pi and serve the dashboard on the local router network in Wi-Fi station mode.

002: The dashboard shall be usable in iPhone portrait view and show Christmas Eve first, followed by manual controls and the after-Eve lights schedule.

## Christmas Eve

003: On December 24, the user shall be able to set independent, same-day, one-time start times for the tree lights and music and see the time remaining for each scheduled start.

004: The Raspberry Pi shall run the saved starts without an open browser. Manual controls shall remain available before and after the starts.

## Manual controls

005: The user shall be able to switch the tree lights on and off through the Shelly plug over the local network.

009: The app shall contact the Shelly plug at its built-in mDNS URL, `http://shellyplugsg3-5432045d0374.local`, without a password or a deployment configuration file.

006: By default, the Raspberry Pi shall play the local playlist from the `hudba` folder next to `web-server` (`/home/vanoce/vanoce/hudba` on the Pi). The dashboard shall provide play, pause, next track, previous track, first track and volume controls.

## After-Eve lights schedule

007: The user shall be able to install a daily schedule on the Shelly plug for lights on at 06:00 and 15:30 and off at 08:00 and 22:00, in the plug's local time. The plug shall execute this schedule independently of the dashboard.

008: The user shall be able to see the schedule status and remove the schedule installed by this app without removing unrelated Shelly schedules.
