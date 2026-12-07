import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const code = readFileSync(new URL('./sw.js', import.meta.url), 'utf8')

// Minimal fake service-worker global: collects event handlers, records
// side effects, and lets each test drive `self` against the real sw.js.
function makeSandbox() {
  const handlers = {}
  const calls = { fetch: [], showNotification: [], setAppBadge: [], clearAppBadge: [], openWindow: [], focus: [], subscribe: [] }
  const self = {
    location: { origin: 'https://example.test' },
    navigator: {
      setAppBadge: (n) => { calls.setAppBadge.push(n) },
      clearAppBadge: () => { calls.clearAppBadge.push(true) }
    },
    fetch: async (url, init) => { calls.fetch.push({ url: String(url), init }) },
    skipWaiting: () => {},
    registration: {
      showNotification: async (title, options) => { calls.showNotification.push({ title, options }) },
      pushManager: {
        getSubscription: async () => null,
        subscribe: async (options) => {
          calls.subscribe.push(options)
          return { toJSON: () => ({ endpoint: 'https://push.example.test/sub', keys: { p256dh: 'k', auth: 'a' } }) }
        }
      }
    },
    clients: {
      matchAll: async () => [],
      openWindow: async (url) => { calls.openWindow.push(url) },
      claim: async () => {}
    }
  }
  self.addEventListener = (name, fn) => { handlers[name] = fn }
  const sandbox = { self, console, URL, JSON, Promise, Number, isNaN: Number.isNaN, encodeURIComponent, fetch: self.fetch }
  sandbox.self.self = self
  vm.runInNewContext(code, sandbox)
  // Fire one event; waitUntil promises are awaited so tests see the settle.
  const dispatch = async (name, event = {}) => {
    event.waitUntil = (p) => { event.settled = p }
    handlers[name](event)
    await event.settled
    return event
  }
  return { handlers, calls, dispatch, sandbox }
}

let failures = 0
const check = (ok, name) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`)
  if (!ok) failures += 1
}

// push handler: mailbox POST, notification, and badge all happen.
{
  const { calls, dispatch } = makeSandbox()
  const data = { json: () => ({ sessionId: 's1', unread: 3, title: 'T', body: 'B' }) }
  await dispatch('push', { data })
  check(calls.fetch.length === 1 && calls.fetch[0].url.includes('/pending'), 'push: fetch called with /pending URL')
  check(calls.showNotification.length === 1 && calls.showNotification[0].title === 'T', 'push: showNotification called')
  check(calls.setAppBadge.length === 1 && calls.setAppBadge[0] === 3, 'push: setAppBadge called with unread')
}

// notificationclick: visible client is focused over a hidden one.
{
  const { calls, dispatch, sandbox } = makeSandbox()
  const focused = []
  const hidden = { url: 'https://example.test/hidden', visibilityState: 'hidden', focus: async () => { focused.push('hidden') } }
  const visible = { url: 'https://example.test/visible', visibilityState: 'visible', focus: async () => { focused.push('visible') }, navigate: async () => null }
  sandbox.self.clients.matchAll = async () => [hidden, visible]
  await dispatch('notificationclick', { notification: { close: () => {}, data: { sessionId: 's1' } } })
  check(focused.length === 1 && focused[0] === 'visible', 'notificationclick: focuses the visible client')
}

// pushsubscriptionchange: re-subscribes and reports to the host.
{
  const { calls, dispatch } = makeSandbox()
  const oldOptions = { applicationServerKey: 'key', userVisibleOnly: true }
  await dispatch('pushsubscriptionchange', { oldSubscription: { options: oldOptions } })
  check(calls.subscribe.length === 1 && calls.subscribe[0] === oldOptions, 'pushsubscriptionchange: resubscribes with old options')
  const posted = calls.fetch.find((c) => c.url.includes('/subscribe'))
  check(posted !== undefined, 'pushsubscriptionchange: fetch called with /subscribe URL')
  const sent = JSON.parse(posted.init.body)
  check(sent.mobile === true && sent.endpoint === 'https://push.example.test/sub', 'pushsubscriptionchange: posts toJSON with mobile flag')
}

console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`)
process.exit(failures === 0 ? 0 : 1)
