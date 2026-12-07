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
- `sw.js` — Service Worker: stashes the tapped session with the Host, shows pushes, badges the icon, and focuses/navigates a same-origin window on tap.
- `client.js` — browser half: the socket and its reconnect loop, focus reporting, the settings section.
- `test-host.mjs` / `test-client.mjs` / `test-push.mjs` — harnesses; each prints PASS/FAIL and exits non-zero on failure.
- `docs/DEVLOG.md` — development log and handover notes (Chinese). Read this before changing anything: it records the final rules, the rejected designs, and how to reload without restarting.

## How a reminder is decided

1. The Host sees `turn/end` on a non-subagent session (`session.header.origin === 'subagent'` is the only test; a `parentSession` alone also covers side conversations, which still ring), reads the reason (`error` becomes 出错, `max-tokens` becomes 回复截断, everything else 回复完成), and takes the last assistant text for the body. The page adds the session's display title to the label it receives.
2. Presence is two facts: the socket is up, and the screen is not locked. A lock takes focus and visibility together and removes the page from the election at once — on a machine that locks itself whenever the person leaves, that is the whole of "nobody is here". Switching to another window only takes focus, so the page stays in the election; among the pages left, the most recently focused one rings.
3. A phone page in the foreground is the screen being looked at, so the Host neither rings nor pushes — the card or the reply is already in front of the person.
4. Otherwise the elected desktop page receives `{type:'ring', …}`; with no desktop page, or a phone that was active more recently than any desktop focus, the Host pushes the phone.

Approval and question requests are blocking: they stop the turn until someone acts, so a page that is merely in front still rings (`kind` is `approval` or `question`). An approval that stays unanswered for 45 seconds is announced a second time, forced through even when a page looks like it is in front — a card that failed to render must not leave the turn stuck. Approvals come from the `approval/asked` session event, so they reach the phone even with no page open; questions are reported by the page that sees them.

The decision trail is written to `notify-router.log` next to the profile state file, so diagnosis never depends on how the host's stdout was captured.

The mute list lives on the Host too (`notify-router.json`), so a session muted on one device is silent on every device.

## Limitations

- Switching to another window keeps the page in the election: the person is still at the desk. Only a lock (focus and visibility both gone) removes it at once.
- iOS suspends the page socket in the background, so the phone never holds the desk seat; it is only the push target.
- A phone left open on a desk counts as "active", which can mask a desktop that is actually in use.
