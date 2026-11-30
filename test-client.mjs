/**
 * Browser harness: a fake WebSocket stands in for the Host channel, so the
 * tests judge exactly what the page does with a reminder and what it reports.
 */
import { readFileSync } from 'node:fs'

const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

const calls = []
const notifications = []
const audioStates = []
let factory

let hasFocus = false
let visibleState = 'hidden'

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
  location: { href: 'https://example.test/' },
  addEventListener() {},
  removeEventListener() {},
  focus() {},
  AudioContext: FakeAudio,
  WebSocket: FakeWebSocket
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
globalThis.Notification = class {
  static permission = 'granted'
  static requestPermission = async () => 'granted'
  constructor(title, options) {
    notifications.push({ title, options })
  }
}
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), method: init?.method ?? 'GET', body: init?.body })
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, activeWindowMinutes: 5, devices: [], trail: [], election: { device: null, reason: 'no-device' } })
  }
}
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

const sessions = createStore({ byId: { s1: { id: 's1', title: 'demo' } } })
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
  uiWorkspace: { openSession() {} },
  slots: { inject() {}, register() { return () => {} } }
}

const mod = factory(() => ({}))
mod.apply(ctx)

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const results = []
const check = (name, actual, expected) => results.push({ name, actual, expected, ok: JSON.stringify(actual) === JSON.stringify(expected) })

await tick()
const socket = FakeWebSocket.instances.at(-1)

check('opens a secure channel', socket.url.startsWith('wss://'), true)
check('carries the device id', socket.url.includes('deviceId=device-test'), true)
check('announces focus on connect', socket.sent.at(-1)?.type, 'focus')
check('reports the current focus state', socket.sent.at(-1)?.focused, false)

// Focused on the very session being reminded about: stay quiet.
hasFocus = true
socket.receive({ type: 'ring', kind: 'done', title: '回复完成 · demo', body: 'hi', sessionId: 's1' })
await tick()
check('stays quiet while looking at it', notifications.length, 0)
const looking = calls.filter((c) => c.url.includes('/decision')).at(-1)
check('records why it stayed quiet', JSON.parse(looking.body).reason, 'looking')

// A blocking approval rings even while the page is being watched: the card can
// sit out of view inside the same session, and silence there strands the turn.
const audioBefore = audioStates.length
socket.receive({ type: 'ring', kind: 'approval', title: '等待审批 · demo', body: 'bash', sessionId: 's1' })
await tick()
check('approval rings even while looking', audioStates.length, audioBefore + 1)

// Focused on another window: the tone still rings.
hasFocus = true
viewed.clear()
socket.receive({ type: 'ring', kind: 'done', title: '回复完成 · other', body: 'hi', sessionId: 's2' })
await tick()
check('rings for a session out of view', audioStates.length >= 1, true)

// Window in the background: tone plus a system notification.
hasFocus = false
visibleState = 'hidden'
const before = notifications.length
socket.receive({ type: 'ring', kind: 'error', title: '出错 · demo', body: 'boom', sessionId: 's1' })
await tick()
check('shows a system notification', notifications.length, before + 1)
const delivered = calls.filter((c) => c.url.includes('/decision')).at(-1)
check('reports a real ring', JSON.parse(delivered.body).rang, true)
check('reports the audio outcome', JSON.parse(delivered.body).audio, 'running')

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
socket.receive({ type: 'ring', kind: 'done', title: '回复完成 · demo', body: 'hi', sessionId: 's1' })
await tick()
const blocked = calls.filter((c) => c.url.includes('/decision')).at(-1)
check('records the blocked audio state', JSON.parse(blocked.body).audio, 'suspended')
window.AudioContext = FakeAudio

// Losing the channel must not crash the page; it reconnects on its own.
const beforeReconnect = FakeWebSocket.instances.length
socket.close()
await tick(1100)
check('reconnects after the channel drops', FakeWebSocket.instances.length, beforeReconnect + 1)

for (const row of results) {
  console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}  (got ${JSON.stringify(row.actual)}, expected ${JSON.stringify(row.expected)})`)
}
const failed = results.filter((row) => !row.ok).length
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
