import { apply } from './index.js'

const routes = new Map()
const ctx = {
  effect(fn) {
    const dispose = fn()
    return dispose ?? (() => {})
  },
  on() {},
  connection: {
    fetch: {
      register(route) {
        const key = `${route.path}|${route.methods.join(',')}`
        routes.set(key, route)
        return () => routes.delete(key)
      }
    }
  }
}

apply(ctx, { activeWindowMinutes: 1 })

const call = async (path, method, payload) => {
  const route = routes.get(`${path}|${method}`)
  if (route === undefined) throw new Error(`route ${path} ${method} missing`)
  const url = new URL(path, 'http://localhost')
  if (payload && method === 'GET') for (const [k, v] of Object.entries(payload)) url.searchParams.set(k, v)
  const request = new Request(url, {
    method,
    body: method === 'POST' ? JSON.stringify(payload) : undefined,
    headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined
  })
  const response = await route.fetch(request)
  return { status: response.status, body: await response.json() }
}

const presence = (deviceId, focused) => call('/api/notify-router/presence', 'POST', { deviceId, focused, visible: true })
const gate = (deviceId) => call('/api/notify-router/gate', 'GET', { deviceId })

const results = []
const check = (name, actual, expected) => results.push({ name, actual, expected, ok: actual === expected })

check('no device yet', (await gate('a')).body.reason, 'no-device')
await presence('a', true)
check('a elected after focusing', (await gate('a')).body.active, true)
check('b excluded', (await gate('b')).body.reason, 'other-device')
await presence('b', true)
check('b takes over', (await gate('b')).body.active, true)
check('a excluded', (await gate('a')).body.reason, 'other-device')
await presence('b', false)
check('b still elected after blur', (await gate('b')).body.active, true)
check('b reason recent', (await gate('b')).body.reason, 'recent')
await presence('a', true)
check('a takes back', (await gate('a')).body.active, true)

const state = await call('/api/notify-router/state', 'GET')
check('state lists two devices', state.body.devices.length, 2)

// A device that stops reporting (closed app) must drop out of the election,
// otherwise it holds the "active" seat and the phone push never fires.
routes.clear()
apply(ctx, { activeWindowMinutes: 5, presenceTtlSeconds: 1 })
await presence('phone', true)
check('reporting device is elected', (await gate('phone')).body.active, true)
await new Promise((resolve) => setTimeout(resolve, 1200))
const staleVerdict = await gate('phone')
check('silent device drops out', staleVerdict.body.active, false)
check('silent device reason is stale', staleVerdict.body.reason, 'stale')

// A phone never holds the desk seat: its page cannot show notifications.
routes.clear()
apply(ctx, { activeWindowMinutes: 5 })
await call('/api/notify-router/presence', 'POST', { deviceId: 'ios', focused: true, visible: true, mobile: true })
const phoneVerdict = await gate('ios')
check('phone is never elected', phoneVerdict.body.active, false)

for (const row of results) console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}  (got ${JSON.stringify(row.actual)}, expected ${JSON.stringify(row.expected)})`)
const failed = results.filter((row) => !row.ok).length
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
