import { readFileSync } from 'node:fs'

const code = readFileSync(new URL('./client.js', import.meta.url), 'utf8')

const calls = []
const notifications = []
let factory

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      factory = spec.factory
    }
  },
  addEventListener() {},
  removeEventListener() {},
  focus() {}
}
globalThis.document = {
  hasFocus: () => false,
  visibilityState: 'hidden',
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
  calls.push({ url: String(url), method: init?.method ?? 'GET' })
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, active: true, device: 'device-test', reason: 'recent' })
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

const sessions = createStore({ byId: { s1: { id: 's1', running: true, title: 'demo' } } })
const statuses = createStore(new Map())
const ctx = {
  effect(fn) {
    fn()
    return () => {}
  },
  sessions: { list: sessions },
  uiSession: { sessionStatus: statuses },
  uiWorkspace: { openSession() {} },
  slots: { inject() {}, register() { return () => {} } }
}

const mod = factory(() => ({}))
mod.apply(ctx)

await new Promise((resolve) => setTimeout(resolve, 0))
const reportedOnStart = calls.some((c) => c.url.includes('/presence') && c.method === 'POST')

sessions.set({ byId: { s1: { id: 's1', running: false, title: 'demo' } } })
await new Promise((resolve) => setTimeout(resolve, 20))

const gateCall = calls.find((c) => c.url.includes('/gate'))
const results = [
  { name: 'reports presence on start', ok: reportedOnStart },
  { name: 'asks gate on completion', ok: gateCall !== undefined },
  { name: 'raises notification when elected and unfocused', ok: notifications.length === 1 }
]
for (const row of results) console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}  (${JSON.stringify(row.ok)})`)
const failed = results.filter((r) => !r.ok).length
console.log('calls:', calls.map((c) => `${c.method} ${c.url}`).join(' | '))
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
