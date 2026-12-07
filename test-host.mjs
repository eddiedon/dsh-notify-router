/**
 * Host harness: a real HTTP server carries the plugin's upgrade route, real
 * `ws` clients stand in for pages, and a fake Cordis context replays session
 * events. Nothing here talks to the running DSH profile.
 */
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket } from 'ws'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'notify-router-test-'))
process.env.DSH_PROFILE = 'web'

const { apply } = await import('./index.js')

const routes = new Map()
const disposers = []
let upgradeRoute = null
let sessionListener = null
/** Live sessions the Host may look up by id, standing in for `ctx.sessions.get`. */
const liveSessions = new Map()

const ctx = {
  effect(fn, label) {
    void label
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
    return dispose ?? (() => {})
  },
  sessions: { get: (id) => liveSessions.get(id) },
  on(event, handler, label) {
    void label
    if (event === 'session/event') sessionListener = handler
    return () => {}
  },
  connection: {
    fetch: {
      register(route) {
        // Key per method, so a route that answers both GET and POST is found
        // by either helper rather than only by its exact joined signature.
        const keys = route.methods.map((method) => `${route.path}|${method}`)
        for (const key of keys) routes.set(key, route)
        return () => {
          for (const key of keys) routes.delete(key)
        }
      }
    }
  },
  webServer: {
    registerUpgrade(route) {
      upgradeRoute = route
      return () => { upgradeRoute = null }
    }
  }
}

apply(ctx, { remindAfterMs: 250 })

const server = createServer()
server.on('upgrade', (request, socket, head) => {
  upgradeRoute.handler(request, socket, head)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const call = async (path) => {
  const route = routes.get(`${path}|GET`)
  if (route === undefined) throw new Error(`route ${path} missing`)
  const response = await route.fetch(new Request(`http://localhost${path}`, { method: 'GET' }))
  return await response.json()
}

/** One browser page: its socket plus every ring message it received. */
const openPage = (deviceId, mobile = false) => new Promise((resolve, reject) => {
  const url = `ws://127.0.0.1:${port}/api/notify-router/ws?deviceId=${deviceId}${mobile ? '&mobile=1' : ''}`
  const ws = new WebSocket(url)
  const rings = []
  const state = { viewingSession: null }
  ws.on('message', (raw) => {
    const message = JSON.parse(String(raw))
    if (message.type === 'viewing') {
      ws.send(JSON.stringify({ type: 'viewing', requestId: message.requestId, viewing: state.viewingSession === message.sessionId }))
      return
    }
    rings.push(message)
  })
  ws.once('open', () => resolve({
    ws,
    rings,
    state,
    focus: (focused, visible = true) => ws.send(JSON.stringify({ type: 'focus', focused, visible })),
    attention: (message) => ws.send(JSON.stringify({ type: 'attention', ...message })),
    close: () => ws.close()
  }))
  ws.once('error', reject)
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
/** Let the Host accept a focus report and finish any async delivery. */
const settle = () => sleep(120)

const results = []
const check = (name, actual, expected) => results.push({ name, actual, expected, ok: JSON.stringify(actual) === JSON.stringify(expected) })

// Shaped like the real `Session` the event bus hands over: the id on top, the
// lineage on the header. An earlier harness put `parentId` on the top level,
// matched a wrong guess in the Host, and stayed green while every subagent
// in production rang.
const session = { id: 'session-aaaa1111', header: {} }
const child = { id: 'session-bbbb2222', header: { origin: 'subagent', parentSession: 'session-aaaa1111', delegationDepth: 1 } }
// A side conversation carries a parent too; it is the user's own talk and rings.
const side = { id: 'session-side007', header: { origin: 'side', parentSession: 'session-aaaa1111' } }
const turnEnd = (turn, reason = 'completed', extra = {}) => ({
  type: 'turn/end',
  data: { turn, reason: { kind: reason } },
  ...extra
})

const a = await openPage('device-a')
const b = await openPage('device-b')

check('two pages connected', (await call('/api/notify-router/state')).devices.length, 2)

await b.focus(true)
await settle()
check('focused page is elected', (await call('/api/notify-router/state')).election.device !== null, true)

sessionListener(session, turnEnd(1))
await settle()
check('ring reaches the focused page', b.rings.length, 1)
check('other page stays silent', a.rings.length, 0)
check('ring carries the label', b.rings[0]?.title, '回复完成')
check('ring carries the session for the page to name', b.rings[0]?.sessionId, 'session-aaaa1111')
check('ring kind is done', b.rings[0]?.kind, 'done')

await a.focus(true)
await settle()
sessionListener(session, turnEnd(2))
await settle()
check('newer focus takes the seat', a.rings.length, 1)
check('previous page stops ringing', b.rings.length, 1)

// A page that closes is dropped without waiting for a timeout.
b.close()
await sleep(200)
check('closed page leaves the table', (await call('/api/notify-router/state')).devices.length, 1)

// A failed turn says so.
sessionListener(session, turnEnd(3, 'error'))
await settle()
check('failure label', a.rings.at(-1)?.title, '出错')
check('failure kind', a.rings.at(-1)?.kind, 'error')

// A deliberate cancellation is not news.
sessionListener(session, turnEnd(4, 'aborted'))
await settle()
check('aborted turn is silent', a.rings.length, 2)

// Subagent sessions never ring.
sessionListener(child, turnEnd(1))
await settle()
check('subagent turn is silent', a.rings.length, 2)

// A side conversation has a parent as well; it is the user's own talk.
sessionListener(side, turnEnd(1))
await settle()
check('side conversation rings', a.rings.length, 3)
check('side ring names its own session', a.rings.at(-1)?.sessionId, 'session-side007')

// A reply cut off at the output ceiling says so instead of passing as finished.
sessionListener(session, turnEnd(6, 'max-tokens'))
await settle()
check('truncated turn is labelled', a.rings.at(-1)?.title, '回复截断')
check('truncated turn is still a completion', a.rings.at(-1)?.kind, 'done')

// The same event reported twice within a minute rings once.
sessionListener(session, turnEnd(5))
sessionListener(session, turnEnd(5))
await settle()
check('duplicate delivery is dropped', a.rings.length, 5)

// The log strips the shared id prefix, so sessions can be told apart in it.
const ringLog = (await call('/api/notify-router/state')).trail.filter((entry) => entry.type === 'ring')
check('log names the session behind the prefix', ringLog.at(-1)?.session, 'aaaa1111')
check('log keeps the side session distinct', ringLog.some((entry) => entry.session === 'side007'), true)

// A phone page never holds the desk seat but can raise attention requests.
const seat = (await call('/api/notify-router/state')).election.device
const phone = await openPage('device-phone', true)
await phone.focus(true)
await settle()
check('phone never takes the seat', (await call('/api/notify-router/state')).election.device, seat)
phone.close()
await settle()

// A question is raised by a page (it has no session event) and decided here.
await a.focus(true)
await settle()
a.attention({ kind: 'question', key: 'q1', sessionId: 'session-aaaa1111', title: '等待回答 · 自研通知插件', body: '选哪个？' })
await settle()
check('attention rings the desk', a.rings.at(-1)?.kind, 'question')
check('attention carries the label', a.rings.at(-1)?.title, '等待回答')

// A second page reporting the same pending interaction must not ring twice.
const beforeDuplicate = a.rings.length
a.attention({ kind: 'question', key: 'q1-other-page', sessionId: 'session-aaaa1111', title: '等待回答 · 自研通知插件', body: '选哪个？' })
await settle()
check('duplicate attention is dropped', a.rings.length, beforeDuplicate)

// A page reporting a subagent's question is overruled by the Host, which
// reads the classification from the session header rather than trusting the page.
liveSessions.set(child.id, child)
a.attention({ kind: 'question', key: 'q-child', sessionId: child.id, body: '子代理的问题' })
await settle()
check('attention for a subagent is silent', a.rings.length, beforeDuplicate)
liveSessions.delete(child.id)

// Approvals come from the session log, so they ring with no page involved.
const beforeApproval = a.rings.length
sessionListener(session, { type: 'approval/asked', data: { id: 'a1', toolName: 'pwsh', reason: '需要写入工作区之外' } })
await settle()
check('approval rings the desk', a.rings.length, beforeApproval + 1)
check('approval label', a.rings.at(-1)?.title, '等待审批')
check('approval body prefers the reason', a.rings.at(-1)?.body, '需要写入工作区之外')
// Decide it at once so the reminder timer cannot add a ring to the counts below.
sessionListener(session, { type: 'approval/decided', data: { id: 'a1', outcome: 'allowed-once' } })

sessionListener(session, { type: 'approval/asked', data: { id: 'a1', toolName: 'pwsh' } })
await settle()
check('duplicate approval is dropped', a.rings.length, beforeApproval + 1)

sessionListener(child, { type: 'approval/asked', data: { id: 'a2', toolName: 'pwsh' } })
await settle()
check('subagent approval is silent', a.rings.length, beforeApproval + 1)

// A phone page in the foreground is already showing the card, so an approval
// waits instead of pushing a second copy of the same reminder.
for (const page of [a]) page.close()
await sleep(200)
const awakePhone = await openPage('device-phone', true)
await awakePhone.focus(true)
awakePhone.state.viewingSession = 'session-cccc3333'
await settle()
sessionListener({ ...session, id: 'session-cccc3333' }, { type: 'approval/asked', data: { id: 'a3', toolName: 'bash' } })
await sleep(250)
const awakeTrail = (await call('/api/notify-router/state')).trail
check('approval waits while the phone shows that session', awakeTrail.some((entry) => entry.type === 'skip' && entry.reason === 'phone-viewing'), true)
check('no push while the phone is in front', awakeTrail.some((entry) => entry.type === 'push-start'), false)
sessionListener({ ...session, id: 'session-cccc3333' }, { type: 'approval/decided', data: { id: 'a3', outcome: 'allowed-once' } })

// A card taking window focus makes the page report blur for a moment while it
// stays on screen. Under the per-session rule that detail gates nothing: the
// delivery rule only cares whether the phone shows THIS session, and it does
// not — so session dddd is delivered while cccc stays on screen.
await awakePhone.focus(false, true)
await settle()
sessionListener({ ...session, id: 'session-dddd4444' }, { type: 'approval/asked', data: { id: 'a4', toolName: 'bash' } })
await sleep(250)
const blurredTrail = (await call('/api/notify-router/state')).trail
check('a visible phone watching another session is delivered', blurredTrail.some((entry) => entry.type === 'push-start' && entry.kind === 'approval'), true)
sessionListener({ ...session, id: 'session-dddd4444' }, { type: 'approval/decided', data: { id: 'a4', outcome: 'allowed-once' } })

    // The phone is the only page connected, so there is no desk seat to ring:
    // the reminder goes to the phone.
await awakePhone.focus(false, false)
await settle()
sessionListener({ ...session, id: 'session-eeee5555' }, { type: 'approval/asked', data: { id: 'a5', toolName: 'bash' } })
await sleep(250)
const leftTrail = (await call('/api/notify-router/state')).trail
check('a just-left phone gets the push', leftTrail.some((entry) => entry.type === 'push-start' && entry.kind === 'approval'), true)
sessionListener({ ...session, id: 'session-eeee5555' }, { type: 'approval/decided', data: { id: 'a5', outcome: 'allowed-once' } })
await awakePhone.close()
await settle()

// Presence is two facts: focus and visibility. A lock (both gone at once)
// removes a page from the election immediately — on a machine that locks
// itself whenever the person leaves, that is the whole of "nobody is here".
// Merely switching to another window keeps the page in: the person is still
// at the desk.
const lockable = await openPage('device-lock')
await lockable.focus(true, true)
await settle()
check('a just-focused page holds the seat', (await call('/api/notify-router/state')).election.reason, 'focused')
await lockable.focus(false, false)
await settle()
check('a locked page is out at once', (await call('/api/notify-router/state')).election.reason, 'locked')
check('the locked page is still connected', (await call('/api/notify-router/state')).devices.length, 1)
const lockedRings = lockable.rings.length
sessionListener({ ...session, id: 'session-aaaa1111' }, { type: 'turn/end', data: { turn: 't-locked', reason: { kind: 'completed' } } })
await sleep(250)
const lockedTrail = (await call('/api/notify-router/state')).trail
    // The empty seat sends it straight to the phone under its own reason.
check('an event while locked goes to the phone', lockedTrail.some((entry) => entry.type === 'push-start' && entry.kind === 'done' && entry.session === 'aaaa1111'), true)
check('the locked page does not ring', lockable.rings.length, lockedRings)

// Losing focus alone is not leaving: a page still on screen stays in the
// election and keeps ringing, because the person is at the desk.
await lockable.focus(false, true)
await settle()
const unfocused = (await call('/api/notify-router/state')).election
check('a visible page survives losing focus', unfocused.reason, 'unfocused')
check('a blurred page still holds the seat', unfocused.device !== null, true)
const blurredRings = lockable.rings.length
sessionListener({ ...session, id: 'session-aaaa1111' }, { type: 'turn/end', data: { turn: 't-blur', reason: { kind: 'completed' } } })
await settle()
check('an event still rings the blurred page', lockable.rings.length, blurredRings + 1)

// Two desktop pages both visible: the one focused most recently wins.
const second = await openPage('device-second')
await lockable.focus(false, true)
await second.focus(true)
await settle()
check('two visible desktops elect the later-focused one', (await call('/api/notify-router/state')).election.deviceId, 'device-second')
await lockable.close()
await second.close()
await settle()

// A page that stops answering pings is dropped without any close frame, which
// is what a frozen or silently disconnected tab looks like.
const frozen = await openPage('device-frozen')
await frozen.focus(true)
await settle()
check('frozen page is present', (await call('/api/notify-router/state')).devices.length, 1)
frozen.ws._socket.pause()
await sleep(16000)
check('silent page is dropped by the heartbeat', (await call('/api/notify-router/state')).devices.length, 0)
frozen.ws.terminate()

// Leaving: focus lost long ago means nobody is at the desk.
for (const page of [a]) page.close()
await sleep(200)
const idle = await call('/api/notify-router/state')
check('every page gone', idle.devices.length, 0)
check('no device reason', idle.election.reason, 'no-device')

// A desktop page rings by itself, so its push subscription is refused instead
// of being stored and used as a fallback later.
const post = async (path, payload) => {
  const route = routes.get(`${path}|POST`)
  const response = await route.fetch(new Request(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'content-type': 'application/json' }
  }))
  return { status: response.status, body: await response.json() }
}
const desktopSub = await post('/api/notify-router/subscribe', {
  endpoint: 'http://127.0.0.1:9/desktop',
  keys: { p256dh: 'x', auth: 'y' },
  mobile: false
})
check('desktop push subscription is refused', desktopSub.status, 400)
const phoneSub = await post('/api/notify-router/subscribe', {
  endpoint: 'http://127.0.0.1:9/phone',
  keys: { p256dh: 'x', auth: 'y' },
  mobile: true
})
check('phone push subscription is accepted', phoneSub.status, 200)

// iOS strips the query string from a URL it opens, so the worker targets this
// route and the redirect is what actually carries the session id to the page.
const openRoute = routes.get('/api/notify-router/open|GET')
const redirect = await openRoute.fetch(new Request('http://localhost/api/notify-router/open?session=session-zzz999', { method: 'GET' }))
check('the open route redirects', redirect.status, 302)
check('the redirect carries the session id', redirect.headers.get('location'), '/?dshSession=session-zzz999')
const bare = await openRoute.fetch(new Request('http://localhost/api/notify-router/open', { method: 'GET' }))
check('a redirect without an id lands on home', bare.headers.get('location'), '/')

// Cold opens on iOS always land on start_url, so the worker stashes the
// tapped session here and the page claims it once it is up, whoever opened.
const pendingRoute = routes.get('/api/notify-router/pending|GET')
await post('/api/notify-router/pending', { sessionId: 'session-tap999' })
const claim = await pendingRoute.fetch(new Request('http://localhost/api/notify-router/pending', { method: 'GET' }))
check('the page claims a stashed tap', (await claim.json()).sessionId, 'session-tap999')
const empty = await pendingRoute.fetch(new Request('http://localhost/api/notify-router/pending', { method: 'GET' }))
check('a claim is consumed once', (await empty.json()).sessionId, null)
await post('/api/notify-router/pending', { sessionId: 'session-tap999' })
await post('/api/notify-router/pending', { clear: true })
const cleared = await pendingRoute.fetch(new Request('http://localhost/api/notify-router/pending', { method: 'GET' }))
check('a URL arrival clears the stash', (await cleared.json()).sessionId, null)
const emptyPending = await post('/api/notify-router/pending', { sessionId: '' })
check('a pending stash without a session is refused', emptyPending.status, 400)
const longPending = await post('/api/notify-router/pending', { sessionId: 'x'.repeat(129) })
check('an over-long pending session is refused', longPending.status, 400)
const spaceOpen = await openRoute.fetch(new Request('http://localhost/api/notify-router/open?session=zz%20z9', { method: 'GET' }))
check('an open with whitespace in the session is refused', spaceOpen.status, 400)

// The icon badge counts unread sessions, not pushes: a second push about the
// same session is still one, a different session makes two. A page that comes
// to the front on the phone spends them all; a desktop page that reports
// "looking" spends only the session it is showing. The phone subscription
// points at a closed port, so delivery fails, but the count is kept first.
check('unread starts at zero', (await call('/api/notify-router/state')).unread, 0)
sessionListener(session, turnEnd(7))
await settle()
check('a push raises the unread count', (await call('/api/notify-router/state')).unread, 1)
sessionListener(session, turnEnd(8))
await settle()
check('a second push about the same session stays one', (await call('/api/notify-router/state')).unread, 1)
const other = { ...session, id: 'session-bbbb2222' }
liveSessions.set(other.id, other)
sessionListener(other, turnEnd(1))
await settle()
check('a push about another session raises it again', (await call('/api/notify-router/state')).unread, 2)
const looking = await post('/api/notify-router/decision', { deviceId: 'device-desk', sessionId: session.id, reason: 'looking', rang: false })
check('a looking report is accepted', looking.status, 200)
const afterLooking = await call('/api/notify-router/state')
check('looking at one session spends only that one', afterLooking.unread, 1)
check('the remaining unread session is the other one', afterLooking.unreadSessions, [other.id])
const staleRead = await post('/api/notify-router/read', { deviceId: 'device-phone', unread: 5 })
check('a read report never raises the count', staleRead.body.unread, 1)
const read = await post('/api/notify-router/read', { deviceId: 'device-phone', unread: 0 })
check('a read report clears the count', read.status === 200 && read.body.unread === 0, true)
check('the cleared count is what the page sees', (await call('/api/notify-router/state')).unread, 0)
check('the cleared set is empty', (await call('/api/notify-router/state')).unreadSessions, [])

// The mute list lives on the Host: a muted session is silent on every
// device, and the choice survives a browser change because it is not in
// localStorage any more.
check('nothing is muted at first', (await call('/api/notify-router/state')).muted, [])
const muteOn = await post('/api/notify-router/mute', { sessionId: session.id, muted: true })
check('muting echoes the list', muteOn.body.muted, [session.id])
const unreadBeforeMuted = (await call('/api/notify-router/state')).unread
sessionListener(session, turnEnd(9))
await settle()
check('a muted session does not push', (await call('/api/notify-router/state')).unread, unreadBeforeMuted)
check('the skip names the reason', (await call('/api/notify-router/state')).trail.some((entry) => entry.type === 'skip' && entry.reason === 'muted'), true)
const muteOff = await post('/api/notify-router/mute', { sessionId: session.id, muted: false })
check('unmuting removes it', muteOff.body.muted, [])
sessionListener(session, turnEnd(10))
await settle()
check('an unmuted session pushes again', (await call('/api/notify-router/state')).unread, unreadBeforeMuted + 1)
const muteInvalid = await post('/api/notify-router/mute', { sessionId: '' })
check('a mute without a session is refused', muteInvalid.status, 400)

// A blocking request that is still unanswered must be announced again: the
// first card may never have reached the screen.
const reminderPage = await openPage('device-remind')
await reminderPage.focus(true)
await settle()
sessionListener({ ...session, id: 'session-ffff6666' }, { type: 'approval/asked', data: { id: 'r1', toolName: 'bash' } })
await settle()
const firstRing = reminderPage.rings.length
// remindAfterMs is floored at 5 seconds on the Host, so the second
// announcement cannot come before that even though the harness asked for 250.
await sleep(6000)
check('unanswered approval is announced again', reminderPage.rings.length > firstRing, true)
check('the second reminder says it is still waiting', (reminderPage.rings.at(-1)?.title ?? '').startsWith('仍在等待审批'), true)
sessionListener({ ...session, id: 'session-ffff6666' }, { type: 'approval/decided', data: { id: 'r1', outcome: 'allowed-once' } })
await reminderPage.close()
await settle()

for (const row of results) {
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}  (got ${JSON.stringify(row.actual)}, expected ${JSON.stringify(row.expected)})`)
}
const failed = results.filter((row) => !row.ok).length
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)

for (const dispose of disposers) dispose()
server.close()
process.exit(failed === 0 ? 0 : 1)
