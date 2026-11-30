/**
 * dsh-notify-router — Host half.
 *
 * Tracks which browser device most recently had the Harness page focused and
 * answers "may I notify?" for each page. Pages are the only notifiers, so this
 * election decides which single device rings; a device that stays idle longer
 * than the active window is no longer elected, so nobody rings.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { createVapidKeys, sendPush } from './push.js'

const ROUTES = {
  presence: '/api/notify-router/presence',
  gate: '/api/notify-router/gate',
  state: '/api/notify-router/state',
  decision: '/api/notify-router/decision',
  pushKey: '/api/notify-router/push-key',
  subscribe: '/api/notify-router/subscribe',
  fallback: '/api/notify-router/fallback',
  worker: '/api/notify-router/sw.js'
}

/** Profile-owned state file: VAPID keys plus the registered push subscriptions. */
function statePath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE ?? 'web'
  return join(home, 'profiles', profile, 'notify-router.json')
}

export const inject = ['connection']

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  })
}

function clampMinutes(value, fallback) {
  const minutes = Number(value)
  if (!Number.isFinite(minutes)) return fallback
  return Math.min(240, Math.max(1, Math.round(minutes)))
}

export function apply(ctx, config) {
  const options = {
    activeWindowMinutes: clampMinutes(config?.activeWindowMinutes, 15)
  }
  /** Small ring of decisions, newest last, exposed through /state for the settings page. */
  const trail = []
  const note = (type, detail) => {
    trail.push({ at: new Date().toISOString(), type, ...detail })
    if (trail.length > 40) trail.shift()
    console.error('[notify-router]', new Date().toISOString(), type, JSON.stringify(detail))
  }

  /** deviceId -> { focused, visible, lastFocusAt, lastSeenAt } */
  const devices = new Map()
  /** deviceId -> the open EventSource controller: the page being open IS this stream. */
  const live = new Map()
  const now = () => Date.now()
  /** Monotonic order of focus reports, so two reports in the same millisecond still rank. */
  let focusSequence = 0

  const subject = typeof config?.vapidSubject === 'string' && config.vapidSubject !== ''
    ? config.vapidSubject
    : 'mailto:admin@example.com'
  let store = {}
  try {
    store = JSON.parse(readFileSync(statePath(), 'utf8'))
  } catch {}
  if (store === null || typeof store !== 'object') store = {}
  if (store.vapid?.publicKey === undefined) store.vapid = createVapidKeys()
  if (!Array.isArray(store.subscriptions)) store.subscriptions = []
  const saveStore = () => {
    try {
      mkdirSync(dirname(statePath()), { recursive: true })
      writeFileSync(statePath(), JSON.stringify(store, null, 2))
    } catch (error) {
      note('store-error', { message: String(error) })
    }
  }
  saveStore()

  /** The active window: a saved override wins over the patch-layer default. */
  let activeWindowMinutes = clampMinutes(store.activeWindowMinutes ?? options.activeWindowMinutes, 15)

  /** Push one payload to every registered device, dropping dead subscriptions. */
  const pushAll = async (payload) => {
    const statuses = []
    const mobile = store.subscriptions.filter((entry) => entry.mobile === true)
    const targets = mobile.length > 0 ? mobile : store.subscriptions
    for (const subscription of [...targets]) {
      try {
        const result = await sendPush(subscription, payload, store.vapid, subject)
        statuses.push(result.status)
        if (result.gone) {
          store.subscriptions = store.subscriptions.filter((entry) => entry.endpoint !== subscription.endpoint)
          saveStore()
        }
      } catch (error) {
        statuses.push(String(error))
      }
    }
    note('push', { subscriptions: statuses.length, statuses })
    return statuses
  }

  /**
   * Host-side fallback: when a turn ends and no browser device is active, push
   * directly. Pages only report on events they see, so this keeps the phone
   * reachable even when every page is closed.
   */
  const pushed = new Map()
  /** sessionId -> the text of its latest assistant message, for the push body. */
  const lastText = new Map()
  const assistantTextOf = (data) => {
    if (data === null || data === undefined) return ''
    const blocks = data.blocks ?? data.content ?? data.message?.content ?? data.message?.blocks
    if (typeof blocks === 'string') return blocks
    if (!Array.isArray(blocks)) return ''
    return blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
  }
  ctx.on('session/event', (session, event) => {
    try {
      const eventSession = typeof session?.id === 'string' ? session.id : ''
      if (event?.type === 'turn/start') {
        lastText.delete(eventSession)
        return
      }
      if (event?.type === 'assistant/message') {
        const text = assistantTextOf(event.data)
        if (text !== '') lastText.set(eventSession, text)
        return
      }
      // Approval and question requests travel as session events too; mirror the
      // page's two attention kinds so the phone sees the same four events.
      if (event?.type === 'approval/requested' || event?.type === 'user-question/requested'
        || event?.type === 'question/requested') {
        if (session?.parentId !== undefined && session?.parentId !== null) return
        if (elect().device !== null) return
        const windowMs = activeWindowMinutes * 60000
        const phoneWatching = [...devices].some(([id, entry]) => entry.mobile && live.has(id)
          && entry.focused && now() - entry.lastFocusAt <= windowMs)
        if (phoneWatching) return
        const approval = event.type === 'approval/requested'
        const data = event.data ?? {}
        const detail = approval
          ? (data.toolName ?? data.tool ?? '')
          : (data.questions?.[0]?.question ?? data.question ?? '')
        const key = `${eventSession}:${event.type}:${String(data.key ?? '')}`
        const at = now()
        const previous = pushed.get(key)
        if (previous !== undefined && at - previous < 60000) return
        pushed.set(key, at)
        if (pushed.size > 64) pushed.delete(pushed.keys().next().value)
        const title = typeof session?.title === 'string' && session.title !== '' ? session.title : eventSession
        note('host-push', { session: eventSession.slice(0, 8), kind: approval ? 'approval' : 'question' })
        void pushAll({
          title: `${approval ? '等待审批' : '等待回答'} · ${title}`,
          body: String(detail).replace(/\s+/g, ' ').trim().slice(0, 180),
          sessionId: eventSession
        })
        return
      }
      if (event?.type !== 'turn/end') return
      // Subagent sessions are steps inside their parent turn; stay quiet.
      if (session?.parentId !== undefined && session?.parentId !== null) return
      if (session?.origin === 'subagent') return
      if (elect().device !== null) return
      // One window for everything: a phone focused within it is being used.
      const phoneAwake = [...devices].some(([id, entry]) => entry.mobile && live.has(id)
        && entry.focused && now() - entry.lastFocusAt <= activeWindowMinutes * 60000)
      if (phoneAwake) return
      const sessionId = eventSession
      const key = `${sessionId}:${String(event.data?.turn ?? '')}`
      const at = now()
      const previous = pushed.get(key)
      if (previous !== undefined && at - previous < 60000) return
      pushed.set(key, at)
      if (pushed.size > 64) pushed.delete(pushed.keys().next().value)
      const title = typeof session?.title === 'string' && session.title !== '' ? session.title : sessionId
      note('host-push', { session: sessionId.slice(0, 8) })
      const text = lastText.get(sessionId) ?? ''
      lastText.delete(sessionId)
      const body = text.replace(/\s+/g, ' ').trim()
      void pushAll({ title: `回复完成 · ${title}`, body: body.length > 180 ? `${body.slice(0, 179)}…` : body, sessionId })
    } catch (error) {
      note('host-push-error', { message: String(error) })
    }
  }, 'notify-router: host-side push fallback')

  function record(deviceId, payload) {
    const at = now()
    const previous = devices.get(deviceId)
    const focused = payload.focused === true
    const entry = {
      focused,
      visible: payload.visible === true,
      mobile: payload.mobile === true,
      lastFocusAt: focused ? at : (previous?.lastFocusAt ?? 0),
      lastFocusSeq: focused ? ++focusSequence : (previous?.lastFocusSeq ?? 0),
      lastSeenAt: at
    }
    devices.set(deviceId, entry)
    return entry
  }

  function elect() {
    const at = now()
    const windowMs = activeWindowMinutes * 60000
    let bestId = null
    let best = null
    for (const [id, entry] of devices) {
      // A phone cannot show page notifications, so it never holds the desk
      // seat; it is always the push target instead.
      if (entry.mobile) continue
      // No open page means nobody can ring there, however recently it focused.
      if (!live.has(id)) continue
      // A live page that still holds focus counts as "at the desk" without any
      // decay; the window only applies once focus has moved elsewhere.
      if (!entry.focused && at - entry.lastFocusAt > windowMs) continue
      if (best === null
        || entry.lastFocusSeq > best.lastFocusSeq
        || (entry.lastFocusSeq === best.lastFocusSeq && entry.lastFocusAt > best.lastFocusAt)) {
        bestId = id
        best = entry
      }
    }
    if (best === null) return { device: null, reason: devices.size === 0 ? 'no-device' : 'idle' }
    const idleMs = at - best.lastFocusAt
    if (idleMs > windowMs) return { device: null, reason: 'idle', idleMs }
    return {
      device: bestId,
      reason: best.focused ? 'focused' : 'recent',
      focused: best.focused,
      idleMs
    }
  }

  ctx.effect(() => {
    const disposers = [
      ctx.connection.fetch.register({
        path: ROUTES.presence,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await request.json().catch(() => null)
          if (body === null || typeof body.deviceId !== 'string' || body.deviceId.length === 0) {
            return json({ ok: false, error: 'invalid presence' }, 400)
          }
          const entry = record(body.deviceId, body)
          return json({ ok: true, device: body.deviceId, lastFocusAt: entry.lastFocusAt })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.gate,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const deviceId = new URL(request.url, 'http://localhost').searchParams.get('deviceId')
          const election = elect()
          if (election.device === null) {
            note('gate', { device: deviceId?.slice(0, 8) ?? null, active: false, reason: election.reason })
            return json({ ok: true, active: false, reason: election.reason })
          }
          if (deviceId !== null && election.device !== deviceId) {
            note('gate', { device: deviceId.slice(0, 8), active: false, reason: 'other-device', elected: election.device.slice(0, 8) })
            return json({ ok: true, active: false, reason: 'other-device', device: election.device })
          }
          note('gate', { device: deviceId?.slice(0, 8) ?? null, active: true, reason: election.reason })
          return json({
            ok: true,
            active: true,
            reason: election.reason,
            device: election.device,
            idleMs: election.idleMs
          })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.decision,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await request.json().catch(() => null)
          if (body === null || typeof body.deviceId !== 'string') {
            return json({ ok: false, error: 'invalid decision' }, 400)
          }
          note('notify', {
            device: body.deviceId.slice(0, 8),
            kind: typeof body.kind === 'string' ? body.kind : null,
            session: typeof body.sessionId === 'string' ? body.sessionId.slice(0, 8) : null,
            focused: body.focused === true,
            viewing: body.viewing === true,
            rang: body.rang === true
          })
          return json({ ok: true })
        }
      }),
      ctx.connection.fetch.register({
        path: '/api/notify-router/live',
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          const deviceId = new URL(request.url, 'http://localhost').searchParams.get('deviceId')
          if (typeof deviceId !== 'string' || deviceId === '') return json({ ok: false, error: 'missing device' }, 400)
          const mobile = new URL(request.url, 'http://localhost').searchParams.get('mobile') === '1'
          const encoder = new TextEncoder()
          let streamController
          let keepAlive
          let closed = false
          const finish = () => {
            if (closed) return
            closed = true
            clearInterval(keepAlive)
            if (live.get(deviceId) === streamController) live.delete(deviceId)
            note('live-close', { device: deviceId.slice(0, 8) })
            try {
              streamController?.close()
            } catch {}
          }
          const stream = new ReadableStream({
            start(controller) {
              streamController = controller
              live.set(deviceId, controller)
              const previous = devices.get(deviceId)
                ?? { focused: false, visible: false, lastFocusAt: 0, lastFocusSeq: 0, lastSeenAt: 0 }
              devices.set(deviceId, { ...previous, mobile })
              note('live-open', { device: deviceId.slice(0, 8), mobile })
              controller.enqueue(encoder.encode(': live\n\n'))
              // Writing is also the only reliable way to notice a dead socket:
              // if the tab is gone, this enqueue throws and the device is dropped.
              keepAlive = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(': keep\n\n'))
                } catch {
                  finish()
                }
              }, 15000)
              request.signal?.addEventListener('abort', finish)
            },
            cancel: finish
          })
          return new Response(stream, {
            headers: {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-store',
              'x-accel-buffering': 'no'
            }
          })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.pushKey,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => json({ ok: true, key: store.vapid.publicKey })
      }),
      ctx.connection.fetch.register({
        path: '/api/notify-router/config',
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            return json({ ok: true, activeWindowMinutes })
          }
          const body = await request.json().catch(() => null)
          if (body === null || typeof body.activeWindowMinutes !== 'number') {
            return json({ ok: false, error: 'invalid config' }, 400)
          }
          activeWindowMinutes = clampMinutes(body.activeWindowMinutes, activeWindowMinutes)
          store.activeWindowMinutes = activeWindowMinutes
          saveStore()
          note('config', { activeWindowMinutes })
          return json({ ok: true, activeWindowMinutes })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.worker,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => new Response(readFileSync(new URL('./sw.js', import.meta.url), 'utf8'), {
          headers: {
            'content-type': 'text/javascript; charset=utf-8',
            'cache-control': 'no-store'
          }
        })
      }),
      ctx.connection.fetch.register({
        path: ROUTES.subscribe,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await request.json().catch(() => null)
          const keys = body?.keys
          if (body === null || typeof body.endpoint !== 'string'
            || typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string') {
            return json({ ok: false, error: 'invalid subscription' }, 400)
          }
          const existing = store.subscriptions.find((entry) => entry.endpoint === body.endpoint)
          if (existing === undefined) {
            store.subscriptions.push({
              endpoint: body.endpoint,
              keys: { p256dh: keys.p256dh, auth: keys.auth },
              mobile: body.mobile === true,
              createdAt: new Date().toISOString()
            })
          } else {
            existing.keys = { p256dh: keys.p256dh, auth: keys.auth }
            existing.mobile = body.mobile === true
          }
          saveStore()
          note('subscribe', { host: new URL(body.endpoint).host, total: store.subscriptions.length })
          return json({ ok: true, total: store.subscriptions.length })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.fallback,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await request.json().catch(() => null)
          if (body === null) return json({ ok: false, error: 'invalid fallback' }, 400)
          const election = elect()
          if (election.device !== null) return json({ ok: true, skipped: 'device-active' })
          const statuses = await pushAll({
            title: typeof body.title === 'string' ? body.title : 'DSH',
            body: typeof body.body === 'string' ? body.body : '',
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : ''
          })
          return json({ ok: true, statuses })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.state,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => {
          const at = now()
          return json({
            ok: true,
            activeWindowMinutes,
            election: elect(),
            subscriptions: store.subscriptions.length,
            trail: trail.slice(-20),
            devices: [...devices].map(([id, entry]) => ({
              id,
              focused: entry.focused,
              visible: entry.visible,
              idleMs: entry.lastFocusAt === 0 ? null : at - entry.lastFocusAt,
              seenMs: at - entry.lastSeenAt
            }))
          })
        }
      })
    ]
    return () => {
      for (const dispose of disposers) dispose()
    }
  }, 'notify-router: routes')
}
