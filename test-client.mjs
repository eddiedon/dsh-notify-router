/**
 * Browser harness: a fake WebSocket stands in for the Host channel, so the
 * tests judge exactly what the page does with a reminder and what it reports.
 */
import { readFileSync } from 'node:fs'

const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

const calls = []
const notifications = []
const audioStates = []
const openedSessions = []
let factory

let hasFocus = false
let visibleState = 'hidden'
let pageUrl = 'https://example.test/'

class FakeWebSocket {
  static instances = []
  constructor(url) {
    this.url = String(url)
    this.readyState = 0
    this.sent = []
    this.listeners = new Map()
    FakeWebSocket.instances.push(this)
    queueMicrotask(() => this.open())
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  emit(type, event = {}) {
    for (const listener of this.listeners.get(type) ?? []) listener(event)
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  open() {
    this.readyState = 1
    this.emit('open')
  }

  receive(payload) {
    this.emit('message', { data: JSON.stringify(payload) })
  }

  close() {
    this.readyState = 3
    this.emit('close')
  }
}

class FakeAudio {
  constructor() {
    this.state = 'running'
    this.currentTime = 0
    this.destination = {}
    audioStates.push(this.state)
  }

  resume() {
    return Promise.resolve()
  }

  close() {
    return Promise.resolve()
  }

  createOscillator() {
    return { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {}, onended: null }
  }

  createGain() {
    return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect() {} }
  }
}

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      factory = spec.factory
    }
  },
  location: { get href() { return pageUrl } },
  addEventListener() {},
  removeEventListener() {},
  focus() {},
  AudioContext: FakeAudio,
  WebSocket: FakeWebSocket,
  history: {
    state: null,
    replaceState(state, unused, next) {
      calls.push({ url: String(next), method: 'REPLACE' })
    }
  }
}
globalThis.WebSocket = FakeWebSocket
globalThis.document = {
  hasFocus: () => hasFocus,
  get visibilityState() { return visibleState },
  addEventListener() {},
  removeEventListener() {}
}
globalThis.localStorage = {
  getItem: () => 'device-test',
  setItem() {}
}
// Node 26 exposes navigator as getter-only; an iPhone UA turns the mobile
// paths (badge clearing, wake claims) on for the cases below.
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'iPhone' }, configurable: true })
globalThis.Notification = class {
  static permission = 'granted'
  static requestPermission = async () => 'granted'
  constructor(title, options) {
    notifications.push({ title, options })
  }
}
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body })
  if (String(url).includes('/pending') && (init?.method ?? 'GET') === 'GET') {
    return { ok: true, status: 200, json: async () => ({ ok: true, sessionId: pendingIntent }) }
  }
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, devices: [], trail: [], election: { device: null, reason: 'no-device' } })
  }
}
let pendingIntent = null
globalThis.setInterval = () => 0
globalThis.clearInterval = () => {}

// eslint-disable-next-line no-eval
eval(code)
if (typeof factory !== 'function') throw new Error('module loader was not called')

const createStore = (initial) => {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      value = next
      for (const listener of listeners) listener()
    }
  }
}

const sessions = createStore({ byId: {
  s1: { id: 's1', title: 'demo' },
  s2: { id: 's2', origin: 'subagent', parentId: 's1' },
  s3: { id: 's3', origin: 'side', parentId: 's1' },
  'session-deeplink': { id: 'session-deeplink', title: 'target' }
} })
const statuses = createStore(new Map())
const viewed = new Set(['s1'])
const ctx = {
  effect(fn) {
    fn()
    return () => {}
  },
  sessions: {
    list: sessions,
    retainInfo: (id) => ({ getSnapshot: () => ({ retainedBy: { mainView: viewed.has(id) ? 1 : 0 } }) })
  },
  uiSession: { sessionStatus: statuses },
  uiWorkspace: { openSession(id) { openedSessions.push(id) } },
  slots: { inject() {}, register() { return () => {} } }
}

const mod = factory(() => ({}))
mod.apply(ctx)

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const results = []
// Snapshot the actual value: several cases below mutate the same arrays, and
// a stored reference would print the final state instead of what was compared.
const check = (name, actual, expected) => {
  const frozen = JSON.stringify(actual)
  results.push({
    name,
    actual: frozen === undefined ? undefined : JSON.parse(frozen),
    expected,
    ok: frozen === JSON.stringify(expected)
  })
}

await tick()
let socket = FakeWebSocket.instances.at(-1)

check('opens a secure channel', socket.url.startsWith('wss://'), true)
check('carries the device id', socket.url.includes('deviceId=device-test'), true)
check('announces focus on connect', socket.sent.at(-1)?.type, 'focus')
check('reports the current focus state', socket.sent.at(-1)?.focused, false)

// A tapped push lands on /?dshSession=<id>; this page is the only consumer.
// openSession throws unless the list already carries the id, so the consumer
// waits for the list the same way DSH's own liveshare viewer does.
const applyWithUrl = (url) => {
  pageUrl = url
  openedSessions.length = 0
  calls.length = 0
  const mod = factory(() => ({}))
  mod.apply(ctx)
}
applyWithUrl('https://example.test/?dshSession=session-deeplink')
check('deep link opens a listed session at once', openedSessions, ['session-deeplink'])
check('deep link strips the parameter', calls.find((c) => c.method === 'REPLACE')?.url, '/')
check('a parameter arrival clears the stash', calls.some((c) => String(c.url).includes('/pending') && c.method === 'POST'), true)

// Cold opens on iOS carry no parameter: the page claims the tapped session
// from the Host instead. DSH's boot restore may land on top of the open, so
// the page re-checks the main view a moment later and takes the view back.
pendingIntent = 'session-pending'
applyWithUrl('https://example.test/')
check('a stashed tap is claimed without a parameter', openedSessions, [])
const coldSnapshot = sessions.getSnapshot()
sessions.set({ byId: { ...coldSnapshot.byId, 'session-pending': { id: 'session-pending', title: 'cold' } } })
await tick()
check('the claimed session opens once listed', openedSessions, ['session-pending'])
await tick(1600)
const reclaim = calls.filter((c) => String(c.url).includes('/decision')).at(-1)
check('the view is reclaimed when restore wins', JSON.parse(reclaim.body).reason, 'deeplink-reclaimed')
pendingIntent = null
sessions.set(coldSnapshot)
await tick()

// A wake from suspension reconnects the socket while visible; that wake is a
// claim window for a tap iOS never delivered to the worker's click handler.
pendingIntent = 'session-wake'
hasFocus = true
visibleState = 'visible'
socket.close()
await tick(1100)
check('a wake claims the stashed session', calls.some((c) => String(c.url).includes('/pending') && (c.method ?? 'GET') === 'GET'), true)
const wakeSnapshot = sessions.getSnapshot()
sessions.set({ byId: { ...wakeSnapshot.byId, 'session-wake': { id: 'session-wake', title: 'wake' } } })
await tick()
check('the claimed session opens once listed', openedSessions.includes('session-wake'), true)
pendingIntent = null
sessions.set(wakeSnapshot)
await tick()
hasFocus = false
visibleState = 'hidden'

const lateId = 'session-late'
applyWithUrl(`https://example.test/?dshSession=${lateId}`)
check('an unlisted target is not opened yet', openedSessions, [])
const snapshot = sessions.getSnapshot()
sessions.set({ byId: { ...snapshot.byId, [lateId]: { id: lateId, title: 'late' } } })
await tick()
check('it opens once the list carries the id', openedSessions, [lateId])
sessions.set(snapshot)
await tick()
check('it does not open twice', openedSessions, [lateId])
// The deep-link applies above opened fresh sockets; the ring cases below
// talk to the page that is live now.
socket = FakeWebSocket.instances.at(-1)

// Focused on the very session being reminded about: stay quiet.
hasFocus = true
socket.receive({ type: 'ring', kind: 'done', title: '回复完成', body: 'hi', sessionId: 's1' })
await tick()
check('stays quiet while looking at it', notifications.length, 0)
const looking = calls.filter((c) => c.url.includes('/decision')).at(-1)
check('records why it stayed quiet', JSON.parse(looking.body).reason, 'looking')

// A blocking approval rings even while the page is being watched: it stops the
// turn until someone acts, so silence there is how a request gets lost.
const audioBefore = audioStates.length
socket.receive({ type: 'ring', kind: 'approval', title: '等待审批', body: 'bash', sessionId: 's1' })
await tick()
check('approval rings even while looking', audioStates.length, audioBefore + 1)

// Focused on another window: the tone still rings.
hasFocus = true
viewed.clear()
socket.receive({ type: 'ring', kind: 'done', title: '回复完成', body: 'hi', sessionId: 's2' })
await tick()
check('rings for a session out of view', audioStates.length >= 1, true)

// Focused here but watching a different session: the tone rings and the system
// notification still shows, because the chime alone does not say which session
// finished.
hasFocus = true
viewed.add('s1')
const focusedOtherBefore = notifications.length
socket.receive({ type: 'ring', kind: 'done', title: '回复完成', body: 'hi', sessionId: 's3' })
await tick()
check('focused on another session still shows the card', notifications.length, focusedOtherBefore + 1)
viewed.clear()

// Window in the background: tone plus a system notification.
hasFocus = false
visibleState = 'hidden'
const before = notifications.length
socket.receive({ type: 'ring', kind: 'error', title: '出错', body: 'boom', sessionId: 's1' })
await tick()
check('shows a system notification', notifications.length, before + 1)
// The Host sends the bare label; the page adds the session name it knows.
check('notification names the session', notifications.at(-1)?.title, '出错 · demo')
const delivered = calls.filter((c) => c.url.includes('/decision')).at(-1)
check('reports a real ring', JSON.parse(delivered.body).rang, true)
check('reports the audio outcome', JSON.parse(delivered.body).audio, 'running')

// A session the list does not know shows the label alone, never a raw id.
socket.receive({ type: 'ring', kind: 'done', title: '回复完成', body: 'x', sessionId: 'not-in-list' })
await tick()
check('unknown session shows the bare label', notifications.at(-1)?.title, '回复完成')

// Autoplay policy blocks the tone: the report must say so instead of claiming a ring.
class SuspendedAudio extends FakeAudio {
  constructor() {
    super()
    this.state = 'suspended'
  }

  resume() {
    return Promise.resolve()
  }
}
window.AudioContext = SuspendedAudio
hasFocus = false
socket.receive({ type: 'ring', kind: 'done', title: '回复完成', body: 'hi', sessionId: 's1' })
await tick()
const blocked = calls.filter((c) => c.url.includes('/decision')).at(-1)
check('records the blocked audio state', JSON.parse(blocked.body).audio, 'suspended')
window.AudioContext = FakeAudio

// Pending interactions: the page reports its own sessions but skips subagents.
// A side conversation has a parent as well and must still be reported.
const attentionBefore = socket.sent.filter((m) => m.type === 'attention').length
statuses.set(new Map([
  ['s2', { pendingInteraction: { kind: 'question', key: 'q-sub' } }],
  ['s3', { pendingInteraction: { kind: 'question', key: 'q-side', questions: [{ question: '继续吗？' }] } }]
]))
await tick()
const attention = socket.sent.filter((m) => m.type === 'attention').slice(attentionBefore)
check('no attention for a subagent', attention.some((m) => m.sessionId === 's2'), false)
check('attention for a side conversation', attention.some((m) => m.sessionId === 's3'), true)
check('attention carries no title', attention.find((m) => m.sessionId === 's3')?.title, undefined)

// An approval reaches the Host through the session log, not through the page;
// reporting it here as well would need a cross-path dedupe to avoid a double ring.
const approvalBefore = socket.sent.filter((m) => m.type === 'attention').length
statuses.set(new Map([
  ['s1', { pendingInteraction: { kind: 'approval', key: 'a1', toolName: 'pwsh' } }],
  ['s3', { pendingInteraction: { kind: 'question', key: 'q-side', questions: [{ question: '继续吗？' }] } }]
]))
await tick()
const approvalAttention = socket.sent.filter((m) => m.type === 'attention').slice(approvalBefore)
check('an approval is not reported by the page', approvalAttention.some((m) => m.sessionId === 's1'), false)
check('every attention report is a question', approvalAttention.every((m) => m.kind === 'question'), true)

// Losing the channel must not crash the page; it reconnects on its own.
const beforeReconnect = FakeWebSocket.instances.length
socket.close()
await tick(1100)
check('reconnects after the channel drops', FakeWebSocket.instances.length, beforeReconnect + 1)

// A desktop page refresh must not claim the phone's pending mailbox: the
// parameterless boot path asks the Host for a stashed tap only on mobile.
pendingIntent = 'session-desktop'
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Windows' }, configurable: true })
applyWithUrl('https://example.test/')
await tick(50)
check('desktop refresh does not claim pending', calls.some((c) => String(c.url).includes('/pending') && c.method === 'GET'), false)
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'iPhone' }, configurable: true })
pendingIntent = null

// The reclaim check runs on a timer; when the page effect unwinds that timer
// must be cleared, or a dead page would fight DSH's boot restore for the view.
const disposers = []
const ctxTrack = {
  ...ctx,
  effect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') disposers.push(cleanup)
    return cleanup
  }
}
pageUrl = 'https://example.test/?dshSession=session-deeplink'
openedSessions.length = 0
calls.length = 0
const modTimer = factory(() => ({}))
modTimer.apply(ctxTrack)
const socketCleanup = disposers[0]
check('the socket effect exposes a cleanup', typeof socketCleanup, 'function')
socketCleanup()
await tick(1600)
// Stale reclaim timers from earlier applies still fire in this window; the
// assertion watches only this apply's target.
check('verifyLater timer cleared on effect cleanup', openedSessions.filter((id) => id === 'session-deeplink').length, 1)
check('no reclaim decision after cleanup', calls.some((c) => String(c.body ?? '').includes('deeplink-reclaimed') && String(c.body).includes('"sessionId":"session-deeplink"')), false)

for (const row of results) {
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}  (got ${JSON.stringify(row.actual)}, expected ${JSON.stringify(row.expected)})`)
}
const failed = results.filter((row) => !row.ok).length
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
