# dsh-notify-router

A DeepSeek Harness notification plugin that follows the device you are actually using.

- Every open browser page holds one WebSocket to the Host. The page reports focus/visibility on it, and the Host pings it every four seconds.
- The Host terminates a socket that misses two pings, so a page that is gone is known to be gone within about twelve seconds — no heartbeat from the page, no guessing from the server.
- The Host elects the page that most recently held focus and sends it a `ring` message over that same socket. The reminder therefore travels on the channel whose liveness is already known.
- A page you are reading stays quiet; a page that is focused on something else still rings.
- When no desktop page is present, the Host pushes to the phone through Web Push instead.

## Install

```sh
dsh plugin --profile web add <this directory>
```

Then open Settings -> 通知路由 / Notification router.

## Files

- `index.js` — Host half: the socket, the heartbeat, the election, the JSON routes, Web Push delivery.
- `push.js` — VAPID (RFC 8292) signing and aes128gcm (RFC 8291) encryption on node:crypto.
- `sw.js` — Service Worker: shows pushes and opens `/?dshSession=<id>` on tap.
- `client.js` — browser half: the socket and its reconnect loop, focus reporting, the settings section.
- `test-host.mjs` / `test-client.mjs` / `test-push.mjs` — harnesses; each prints PASS/FAIL and exits non-zero on failure.

## How a reminder is decided

1. The Host sees `turn/end` on a non-subagent session, reads the reason (`error` becomes 出错, everything else 回复完成), and takes the last assistant text for the body.
2. If a page is elected, the Host sends it `{type:'ring', …}`. If the page decides it is showing that very session, it stays quiet; otherwise it plays the tone and, when the window is in the background, raises a system notification.
3. If no page is elected and no phone page is in the foreground, the Host pushes the phone.

Approval and question requests work the same way: the page that observes the pending interaction sends `{type:'attention', …}` and the Host decides who rings.

## Limitations

- A browser that keeps a window focused on an unattended machine (for example over remote desktop) is indistinguishable from a person sitting there.
- iOS suspends the page socket in the background, so the phone never holds the desk seat; it is only the push target.
- Mute lists are stored per browser.
