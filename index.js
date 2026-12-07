/**
 * dsh-notify-router — Host half.
 *
 * One long-lived WebSocket per open page is both the presence signal and the
 * delivery channel. The Host pings every few seconds and terminates a socket
 * that misses two pongs, so a page that is gone is known to be gone within
 * about fifteen seconds; a page that is still there receives its reminder on
 * the same socket, with no extra request at the moment of the event.
 *
 * The Host is the only decider: it picks the page that most recently held
 * focus, sends it a `ring` message, and pushes the phone when no desktop page
 * is present. A page counts as present when its socket is up and its platform's
 * lock fact says the screen is not locked.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { createVapidKeys, sendPush } from './push.js'

const WS_PATH = '/api/notify-router/ws'

const ROUTES = {
  state: '/api/notify-router/state',
  decision: '/api/notify-router/decision',
  read: '/api/notify-router/read',
  mute: '/api/notify-router/mute',
  open: '/api/notify-router/open',
  pending: '/api/notify-router/pending',
  pushKey: '/api/notify-router/push-key',
  subscribe: '/api/notify-router/subscribe',
  worker: '/api/notify-router/sw.js'
}

/** Ping cadence and how many unanswered pings end a socket. */
const HEARTBEAT_MS = 4000
const MISSED_LIMIT = 2

/** Profile-owned state file: VAPID keys plus the registered push subscriptions. */
function statePath() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE ?? 'web'
  return join(home, 'profiles', profile, 'notify-router.json')
}

export const inject = ['connection', 'webServer', 'sessions']

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    }
  })
}

function shortId(value) {
  if (typeof value !== 'string') return null
  // Every session id carries the same `session-` prefix; keeping it would make
  // every session read identically in the log and hide which one rang.
  return value.replace(/^session-/, '').slice(0, 8)
}

/**
 * A subagent session is a step inside its parent's turn, never news of its
 * own. DSH keeps that classification on the header as `origin`; a
 * `parentSession` alone does not qualify, since side conversations and
 * ordinary forks carry one too.
 */
const isSubagent = (session) => session?.header?.origin === 'subagent'

export function apply(ctx, config) {
  const options = {
    /**
     * A blocking request still unanswered after this long is announced a second
     * time, pushed even if a page looks like it is in front: a card that failed
     * to render must not leave the turn silently stuck. Floored at 5 seconds:
     * a zero or negative value would have every approval treated as overdue
     * the moment it was asked, and forced through at once.
     */
    remindAfterMs: Math.max(5000, Number.isFinite(Number(config?.remindAfterMs)) ? Number(config.remindAfterMs) : 45000)
  }
  /** Small ring of decisions, newest last, exposed through /state for the settings page. */
  const trail = []
  /**
   * A trail the Host writes itself. stdout capture survives every restart and
   * every reload differently, so the plugin keeps its own record next to the
   * state file and diagnosis never depends on how dsh was launched.
   */
  const logPath = join(dirname(statePath()), 'notify-router.log')
  try {
    mkdirSync(dirname(logPath), { recursive: true })
    writeFileSync(logPath, '')
  } catch {}
  const note = (type, detail = {}) => {
    trail.push({ at: new Date().toISOString(), type, ...detail })
    if (trail.length > 40) trail.shift()
    const line = `${new Date().toISOString()} ${type} ${JSON.stringify(detail)}`
    console.error('[notify-router]', line)
    try {
      appendFileSync(logPath, `${line}\n`)
    } catch {}
  }
  /**
   * Open page connections. Keyed per socket, not per device: two tabs of the
   * same browser share a device id but are two candidates, and only the one
   * that holds focus should ring.
   */
  const pages = new Map()
  const now = () => Date.now()
  /** Monotonic order of focus reports, so two reports in the same millisecond still rank. */
  let focusSequence = 0
  /**
  /** Approvals asked and not yet decided, with the payload used to announce them. */
  const pendingApprovals = new Map()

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
  /**
   * Sessions the person muted. Kept on the Host so the choice follows them
   * across devices; a per-browser list meant a desktop mute left the phone
   * still pushing.
   */
  if (!Array.isArray(store.muted)) store.muted = []
  store.muted = store.muted.filter((id) => typeof id === 'string')
  /**
   * Sessions with a pushed notification nobody has looked at yet. The count
   * is what the app icon badge shows. It is a set, not a tally: three pushes
   * about one session are still one unread session. A page that comes to the
   * front on the phone, or a desktop page that shows the session in a visible
   * focused main view, spends the entry for that session.
   */
  if (!Number.isFinite(store.unread)) store.unread = 0
  if (!Array.isArray(store.unreadSessions)) store.unreadSessions = []
  store.unreadSessions = store.unreadSessions.filter((id) => typeof id === 'string')
  store.unread = store.unreadSessions.length
  const saveStore = () => {
    try {
      mkdirSync(dirname(statePath()), { recursive: true })
      writeFileSync(statePath(), JSON.stringify(store, null, 2))
    } catch (error) {
      note('store-error', { message: String(error) })
    }
  }
  // A saved activity window from an earlier revision has no reader any more;
  // drop it so the state file does not carry a setting nothing honours.
  if ('activeWindowMinutes' in store) {
    delete store.activeWindowMinutes
    saveStore()
  }

  /**
   * Push one payload to every registered phone, dropping dead subscriptions.
   * The payload carries the unread count after this push, so the worker can
   * put it on the app icon.
   */
  const pushAll = async (payload) => {
    const statuses = []
    // Only a phone is a push target: a desktop page rings itself, so pushing to
    // it would deliver the same reminder twice.
    const targets = store.subscriptions.filter((entry) => entry.mobile === true)
    if (targets.length === 0) {
      note('push', { subscriptions: 0, statuses: [], reason: 'no-phone-subscription' })
      return statuses
    }
    if (!store.unreadSessions.includes(payload.sessionId)) store.unreadSessions.push(payload.sessionId)
    store.unread = store.unreadSessions.length
    saveStore()
    const withBadge = { ...payload, unread: store.unread }
    for (const subscription of [...targets]) {
      try {
        const result = await sendPush(subscription, withBadge, store.vapid, subject)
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
   * The page that should ring. Presence is the live socket plus a lock fact,
   * and the fact differs by platform. Chromium pages report the OS lock state
   * through Idle Detection once granted: locked is out, unlocked is in even
   * when the window is minimized or fully covered. WebKit pages have no such
   * API, but a macOS lock kills their socket within a minute (verified on
   * 2026-12-07), so there the live link itself is the "not locked" fact and
   * focus and visibility never exclude the page. Pages with neither signal
   * fall back to the old reading: focus and visibility lost together is
   * treated as a lock. Among the pages left, the most recently focused one
   * rings.
   */
  function elect() {
    const at = now()
    // Per device, only the most recently active socket may hold the desk seat.
    // Keyed per socket elsewhere on purpose (two tabs are two surfaces), but a
    // fresh reconnect from the same browser must supersede whatever older
    // socket a suspend or an unclean close left behind — otherwise a stale
    // connection keeps holding the seat on a machine everyone has left.
    const newestPerDevice = new Map()
    for (const [id, page] of pages) {
      if (page.mobile) continue
      const seated = newestPerDevice.get(page.deviceId)
      if (seated === undefined || page.lastSeenAt >= seated.page.lastSeenAt) {
        newestPerDevice.set(page.deviceId, { id, page })
      }
    }
    let bestId = null
    let best = null
    for (const { id, page } of newestPerDevice.values()) {
      // A direct lock report wins: unlocked means the person is at the machine
      // even when this page is hidden behind other windows.
      if (page.screen === 'locked') continue
      if (page.lockVia !== 'link' && page.screen !== 'unlocked') {
        // No lock signal (denied permission, or an old client): the old
        // two-signal reading is the only lock evidence available. Win+L sends
        // focus:false and hides the page at once.
        if (!page.focused && !page.visible) continue
      }
      if (best === null || page.lastFocusSeq > best.lastFocusSeq) {
        bestId = id
        best = page
      }
    }
    if (best === null) {
      const hasDesk = newestPerDevice.size > 0
      return { device: null, reason: hasDesk ? 'locked' : 'no-device' }
    }
    return {
      device: bestId,
      deviceId: best.deviceId,
      reason: best.focused ? 'focused' : 'unfocused',
      focused: best.focused,
      idleMs: at - best.lastFocusAt
    }
  }

  /** Pending "is the phone looking at this session?" answers, by request id. */
  const viewingQueries = new Map()
  /** How long a phone page gets to answer before the delivery just proceeds. */
  const VIEWING_ANSWER_MS = 600

  /**
   * True while a phone page is in the foreground showing exactly this session:
   * the card is already on its screen. The visible phone pages are asked
   * directly rather than trusting a cached report, so switching sessions inside
   * the app is never stale. Silence counts as "not viewing" — over-delivering
   * beats dropping a notice.
   */
  async function phoneViewingSession(sessionId) {
    const asked = []
    for (const page of pages.values()) {
      if (!page.mobile || !page.visible) continue
      if (page.socket.readyState !== WebSocket.OPEN) continue
      asked.push(new Promise((resolve) => {
        const requestId = randomUUID()
        viewingQueries.set(requestId, (viewing) => resolve(viewing === true))
        setTimeout(() => {
          if (viewingQueries.delete(requestId)) resolve(false)
        }, VIEWING_ANSWER_MS)
        try {
          page.socket.send(JSON.stringify({ type: 'viewing', requestId, sessionId }))
        } catch {
          if (viewingQueries.delete(requestId)) resolve(false)
        }
      }))
    }
    if (asked.length === 0) return false
    const answers = await Promise.all(asked)
    return answers.some((viewing) => viewing === true)
  }

  /**
   * Single decision point: ring the elected page over its socket, otherwise
   * push the phone. Returns how the event was delivered, for the log.
   */
  async function deliver(payload, options = {}) {
    const verdict = elect()
    const desk = verdict.device === null ? null : pages.get(verdict.device)

    // A muted session is silent everywhere; the page used to decide this on
    // its own, which left a mute on one browser unknown to every other.
    if (store.muted.includes(payload.sessionId)) {
      note('skip', { kind: payload.kind, session: shortId(payload.sessionId), reason: 'muted' })
      return 'skip'
    }
    // A phone page in the foreground is the screen being looked at, so nothing
    // else needs to ring: the card or the reply is already in front of them.
    if (options.force !== true && await phoneViewingSession(payload.sessionId)) {
      note('skip', { kind: payload.kind, session: shortId(payload.sessionId), reason: 'phone-viewing' })
      return 'skip'
    }
    if (verdict.device === null) {
      // No desk page survived the election: every desktop is locked or
      // offline, so the phone is the only target left. The real reason goes in
      // the log rather than a borrowed one.
      note('push-start', { kind: payload.kind, session: shortId(payload.sessionId), reason: verdict.reason })
      void pushAll({ title: payload.title, body: payload.body, sessionId: payload.sessionId })
      return 'push'
    }
    const page = desk
    if (page !== undefined && page.socket.readyState === WebSocket.OPEN) {
      try {
        page.socket.send(JSON.stringify({ type: 'ring', ...payload, sentAt: now() }))
        note('ring', {
          device: shortId(page.deviceId),
          kind: payload.kind,
          session: shortId(payload.sessionId),
          reason: verdict.reason
        })
        return 'socket'
      } catch (error) {
        note('ring-error', { message: String(error) })
      }
    }
    note('push-start', { kind: payload.kind, session: shortId(payload.sessionId), reason: verdict.reason })
    void pushAll({ title: payload.title, body: payload.body, sessionId: payload.sessionId })
    return 'push'
  }

  const pushed = new Map()
  /** sessionId -> the text of its latest assistant message, for the reminder body. */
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
  /** One reminder per event within the window, however many pages reported it. */
  const dedupe = (key, windowMs = 60000) => {
    const at = now()
    const previous = pushed.get(key)
    if (previous !== undefined && at - previous < windowMs) return true
    pushed.set(key, at)
    if (pushed.size > 64) pushed.delete(pushed.keys().next().value)
    return false
  }

  ctx.on('session/event', (session, event) => {
    try {
      const sessionId = typeof session?.id === 'string' ? session.id : ''
      // Nothing a subagent session does is news of its own, so none of its
      // events reach the reminder logic at all.
      if (isSubagent(session)) return
      if (event?.type === 'turn/start') {
        lastText.delete(sessionId)
        return
      }
      if (event?.type === 'assistant/message') {
        const text = assistantTextOf(event.data)
        if (text !== '') lastText.set(sessionId, text)
        return
      }
      // Approvals are recorded as session events, so the Host can announce one
      // without any page being open — which is the case that used to be silent.
      if (event?.type === 'approval/asked') {
        // The same approval can be asked again after it is decided, or arrive
        // twice from a replayed log; one reminder per half minute is enough.
        if (dedupe(`${sessionId}:approval`, 30000)) return
        const tool = String(event.data?.toolName ?? '')
        const reason = String(event.data?.reason ?? '')
        const body = (reason !== '' ? reason : tool).replace(/\s+/g, ' ').trim()
        // The Host names the event only: display titles are a client-side
        // projection it cannot read, so the page adds the session name.
        const payload = {
          kind: 'approval',
          title: '等待审批',
          body: body.length > 180 ? `${body.slice(0, 179)}…` : body,
          sessionId
        }
        const approvalId = String(event.data?.id ?? '')
        if (approvalId !== '') pendingApprovals.set(approvalId, { at: now(), payload, reminded: false })
        deliver(payload)
        return
      }
      // The decision closes the wait, so the reminder timer stops following it.
      if (event?.type === 'approval/decided') {
        pendingApprovals.delete(String(event.data?.id ?? ''))
        return
      }
      if (event?.type !== 'turn/end') return
      const reason = event.data?.reason?.kind ?? 'completed'
      // Deliberate cancellations and closed-out turns are not news.
      if (reason === 'aborted' || reason === 'blocked' || reason === 'forked') return
      const turn = String(event.data?.turn ?? '')
      if (dedupe(`${sessionId}:${turn}`)) return
      const text = lastText.get(sessionId) ?? ''
      lastText.delete(sessionId)
      const body = text.replace(/\s+/g, ' ').trim()
      const failed = reason === 'error'
      // A reply cut off at the output ceiling did end the turn, but the person
      // should hear that it is incomplete rather than finished.
      const label = failed ? '出错' : (reason === 'max-tokens' ? '回复截断' : '回复完成')
      deliver({
        kind: failed ? 'error' : 'done',
        title: label,
        body: body.length > 180 ? `${body.slice(0, 179)}…` : body,
        sessionId
      })
    } catch (error) {
      note('host-error', { message: String(error) })
    }
  }, 'notify-router: session events')

  /**
   * A question request is raised by the page that sees it, then decided here:
   * the page knows what is being asked, the Host knows who is at the desk.
   * Approvals do not travel this path; the Host reads them from the session
   * log itself.
   */
  const onAttention = (page, message) => {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : ''
    if (sessionId === '') return
    // The page filters subagents from its own session list, but the Host is
    // the decider and checks the session header itself: a page whose list has
    // not caught up, or an older page, must not make a subagent's question ring.
    if (isSubagent(ctx.sessions?.get(sessionId))) return
    const kind = 'question'
    // Two pages can see the same pending interaction a moment apart; the inner
    // key is not stable across them, so a short window per session and kind is
    // what actually collapses the duplicate.
    if (dedupe(`${sessionId}:${kind}`, 5000)) return
    deliver({
      kind,
      title: '等待回答',
      body: typeof message.body === 'string' ? message.body.slice(0, 180) : '',
      sessionId
    })
    note('attention', { device: shortId(page.deviceId), kind, session: shortId(sessionId), key: String(message.key ?? '') })
  }

  /** One open page: its socket, its focus facts, and its place in the election. */
  const attach = (socket, deviceId, mobile) => {
    const id = randomUUID()
    const page = {
      id,
      deviceId,
      mobile,
      socket,
      focused: false,
      visible: false,
      screen: null,
      lockVia: null,
      lastFocusAt: 0,
      lastVisibleAt: 0,
      lastFocusSeq: 0,
      lastSeenAt: now(),
      alive: true,
      missed: 0
    }
    pages.set(id, page)
    note('ws-open', { device: shortId(deviceId), mobile, open: pages.size })
    socket.on('message', (raw) => {
      page.alive = true
      page.lastSeenAt = now()
      let message
      try {
        message = JSON.parse(String(raw))
      } catch {
        return
      }
      if (message?.type === 'focus') {
        const focused = message.focused === true
        if (focused && !page.focused) page.lastFocusSeq = ++focusSequence
        if (focused !== page.focused) {
          note('focus', { device: shortId(deviceId), focused, open: pages.size })
        }
        page.focused = focused
        const visible = message.visible === true
        if (page.visible !== visible) {
          // Visibility is the one signal today's Mac/Edge cases turned on; it
          // used to be the only state that never reached the log.
          note('visibility', { device: shortId(deviceId), visible, open: pages.size })
        }
        page.visible = visible
        page.screen = message.screen === 'locked' || message.screen === 'unlocked' ? message.screen : page.screen
        if (message.lockVia === 'detector' || message.lockVia === 'link') page.lockVia = message.lockVia
        if (page.visible) page.lastVisibleAt = now()
        if (focused) page.lastFocusAt = now()
      } else if (message?.type === 'attention') {
        onAttention(page, message)
      } else if (message?.type === 'viewing') {
        const answer = viewingQueries.get(message.requestId)
        if (answer !== undefined) {
          viewingQueries.delete(message.requestId)
          answer(message.viewing === true)
        }
      }
    })
    socket.on('pong', () => {
      page.alive = true
      page.missed = 0
    })
    socket.on('close', () => {
      pages.delete(id)
      note('ws-close', { device: shortId(deviceId), mobile, open: pages.size })
    })
    socket.on('error', (error) => {
      note('ws-error', { device: shortId(deviceId), message: String(error) })
    })
    return page
  }

  const wss = new WebSocketServer({ noServer: true })
  const heartbeat = setInterval(() => {
    for (const page of pages.values()) {
      if (page.socket.readyState !== WebSocket.OPEN) continue
      if (page.missed >= MISSED_LIMIT) {
        page.socket.terminate()
        continue
      }
      page.missed = page.alive ? 1 : page.missed + 1
      page.alive = false
      try {
        page.socket.ping()
      } catch {}
    }
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  const reminderPeriod = Math.max(250, Math.min(5000, Math.floor(options.remindAfterMs / 2) || 5000))
  const reminder = setInterval(() => {
    const at = now()
    for (const [id, entry] of pendingApprovals) {
      if (at - entry.at > 10 * 60000) {
        pendingApprovals.delete(id)
        continue
      }
      if (entry.reminded || at - entry.at < options.remindAfterMs) continue
      entry.reminded = true
      note('remind', { session: shortId(entry.payload.sessionId) })
      deliver({ ...entry.payload, title: '仍在等待审批' }, { force: true })
    }
  }, reminderPeriod)
  reminder.unref?.()

  ctx.effect(() => {
    const disposers = [
      ctx.webServer.registerUpgrade({
        path: WS_PATH,
        handler: (request, socket, head) => {
          wss.handleUpgrade(request, socket, head, (upgraded) => {
            const url = new URL(request.url ?? WS_PATH, 'http://localhost')
            const deviceId = url.searchParams.get('deviceId') ?? ''
            if (deviceId === '') {
              try {
                upgraded.close(1008, 'missing device')
              } catch {}
              return
            }
            attach(upgraded, deviceId, url.searchParams.get('mobile') === '1')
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
          if (body.reason === 'deeplink-waiting' && typeof body.sessionId === 'string') {
            // iOS can open two page instances for one tap; without this the
            // trail shows the same wait twice per deep link.
            if (dedupe(`notify:${body.sessionId}:waiting`, 10000)) {
              return json({ ok: true })
            }
          }
          note('notify', {
            device: shortId(body.deviceId),
            kind: typeof body.kind === 'string' ? body.kind : null,
            session: typeof body.sessionId === 'string' ? shortId(body.sessionId) : null,
            rang: body.rang === true,
            reason: typeof body.reason === 'string' ? body.reason : null,
            audio: typeof body.audio === 'string' ? body.audio : null,
            permission: typeof body.permission === 'string' ? body.permission : null
          })
          // A page that reports "looking" is a page showing that session in a
          // visible, focused main view: the person has just read it. The badge
          // counts pushes nobody has looked at, so this is the moment to spend
          // it, on any device, without touching DSH's own reading record.
          if (body.reason === 'looking' && typeof body.sessionId === 'string') {
            const before = store.unread
            const index = store.unreadSessions.indexOf(body.sessionId)
            if (index !== -1) {
              store.unreadSessions.splice(index, 1)
              store.unread = store.unreadSessions.length
              if (store.unread !== before) saveStore()
              note('read', { device: shortId(body.deviceId), session: shortId(body.sessionId), unread: store.unread, reason: 'looking' })
            }
          }
          return json({ ok: true })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.pushKey,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => json({ ok: true, key: store.vapid.publicKey })
      }),
      ctx.connection.fetch.register({
        path: ROUTES.read,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await request.json().catch(() => null)
          if (body === null) {
            return json({ ok: false, error: 'invalid read report' }, 400)
          }
          // A page on the phone that comes to the front has shown the person
          // everything that arrived, so the count starts over. A report that
          // names a count only ever lowers it, never raises: an old page must
          // not turn back the clock on a newer one.
          const before = store.unread
          const reported = Number(body.unread)
          // A phone page that comes to the front has shown the person every
          // pushed session; a count that is not zero keeps the newest entries.
          store.unreadSessions = Number.isFinite(reported) && reported > 0
            ? store.unreadSessions.slice(-Math.min(store.unreadSessions.length, Math.max(0, reported)))
            : []
          store.unread = store.unreadSessions.length
          if (store.unread !== before) saveStore()
          note('read', { device: shortId(body.deviceId), unread: store.unread })
          return json({ ok: true, unread: store.unread })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.mute,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method === 'GET') {
            return json({ ok: true, muted: store.muted })
          }
          const body = await request.json().catch(() => null)
          if (body === null || typeof body.sessionId !== 'string' || body.sessionId === '') {
            return json({ ok: false, error: 'invalid mute request' }, 400)
          }
          const id = body.sessionId
          const muted = body.muted === true
          const before = store.muted.length
          store.muted = muted ? [...new Set([...store.muted, id])] : store.muted.filter((entry) => entry !== id)
          if (store.muted.length !== before || muted) saveStore()
          note('mute', { session: shortId(id), muted })
          return json({ ok: true, muted: store.muted })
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
        path: ROUTES.open,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: (request) => {
          const url = new URL(request.url)
          const sessionId = url.searchParams.get('session')
          // iOS home-screen apps normalize an opened URL against the
          // manifest start_url and drop its query string, so the worker
          // opens this route instead and the redirect carries the id.
          if (sessionId !== null
            && (sessionId === '' || sessionId.length > 128 || /\s/.test(sessionId))) {
            return json({ ok: false, error: 'invalid session' }, 400)
          }
          const target = sessionId === null ? '/' : `/?dshSession=${encodeURIComponent(sessionId)}`
          return new Response(null, { status: 302, headers: { location: target } })
        }
      }),
      ctx.connection.fetch.register({
        path: ROUTES.pending,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          // iOS home-screen apps ignore the URL a service worker hands to
          // clients.openWindow (WebKit bug 259212): a cold-opened page always
          // lands on start_url. So the worker stashes the tapped session here
          // first, and the page — however iOS opened it — claims it on boot.
          if (request.method === 'POST') {
            const body = await request.json().catch(() => null)
            if (body === null) return json({ ok: false, error: 'invalid pending' }, 400)
            if (body.clear === true) {
              if (store.pendingSession !== null) {
                store.pendingSession = null
                saveStore()
              }
              return json({ ok: true, cleared: true })
            }
            if (typeof body.sessionId !== 'string' || body.sessionId === '') {
              return json({ ok: false, error: 'invalid pending' }, 400)
            }
            // The id travels through a URL the worker built and a store the
            // page reads back, so a malformed value must be refused here
            // rather than surface later as a broken redirect.
            if (body.sessionId.length > 128 || /\s/.test(body.sessionId)) {
              return json({ ok: false, error: 'invalid pending' }, 400)
            }
            store.pendingSession = body.sessionId
            store.pendingSessionAt = Date.now()
            saveStore()
            note('pending', { session: shortId(body.sessionId), set: true })
            return json({ ok: true })
          }
          const id = typeof store.pendingSession === 'string' ? store.pendingSession : ''
          const at = Number(store.pendingSessionAt)
          store.pendingSession = null
          store.pendingSessionAt = null
          saveStore()
          // A claim older than two minutes is stale: the tap it belonged to
          // is long over, and opening that session now would only surprise.
          const fresh = id !== '' && Number.isFinite(at) && Date.now() - at < 120000
          if (id !== '') note('pending', { session: shortId(id), claimed: fresh })
          return json({ ok: true, sessionId: fresh ? id : null })
        }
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
          // A desktop browser has a page that can ring, so a push subscription
          // from it is refused at the source rather than stored and ignored.
          if (body.mobile !== true) {
            return json({ ok: false, error: 'desktop-subscription-not-supported' }, 400)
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
        path: ROUTES.state,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: () => {
          const at = now()
          return json({
            ok: true,
            election: elect(),
            unread: store.unread,
            unreadSessions: store.unreadSessions,
            subscriptions: store.subscriptions.length,
            muted: store.muted,
            trail: trail.slice(-20),
            devices: [...pages.values()].map((page) => ({
              id: page.deviceId,
              mobile: page.mobile,
              focused: page.focused,
              visible: page.visible,
              screen: page.screen,
              idleMs: page.lastFocusAt === 0 ? null : at - page.lastFocusAt,
              seenMs: at - page.lastSeenAt
            }))
          })
        }
      })
    ]
    return () => {
      for (const dispose of disposers) dispose()
      for (const page of pages.values()) {
        try {
          page.socket.terminate()
        } catch {}
      }
      pages.clear()
      clearInterval(heartbeat)
      clearInterval(reminder)
      wss.close()
    }
  }, 'notify-router: routes and socket')
}
