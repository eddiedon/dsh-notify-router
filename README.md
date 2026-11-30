# dsh-notify-router

A DeepSeek Harness notification plugin that follows the device you are actually using.

- Every browser page reports its own device id plus focus/visibility.
- The Host elects the device that was focused most recently as the active one.
- Only that device rings (sound + system notification); a page you are reading stays quiet.
- After the active window (default 15 minutes, configurable) with no focus, the Host pushes to the phone through Web Push instead.

## Install

```sh
dsh plugin --profile web add <this directory>
```

Then open Settings -> 通知路由 / Notification router.

## Files

- `index.js` — Host half: presence registry, election, routes, Web Push delivery.
- `push.js` — VAPID (RFC 8292) signing and aes128gcm (RFC 8291) encryption on node:crypto.
- `sw.js` — Service Worker: shows pushes and opens `/?dshSession=<id>` on tap.
- `client.js` — browser half: presence reporting, event detection, gate check, settings section.

## Limitations

- The phone fallback needs at least one open page to detect the event.
- Failure classification depends on the session detail API; without it the event is reported as completed.
- Mute lists are stored per browser.
