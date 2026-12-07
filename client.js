window.__ModuleLoader__.load({
  id: '@local/dsh-notify-router',
  factory(require) {
    const React = require('react')
    const WS_PATH = '/api/notify-router/ws'
    const DECISION = '/api/notify-router/decision'
    const STATE = '/api/notify-router/state'
    const READ = '/api/notify-router/read'
    const MUTE = '/api/notify-router/mute'
    const PENDING = '/api/notify-router/pending'
    const STORAGE_KEY = 'dsh-notify-router:device'

    const inject = [
      'sessions',
      'uiSession',
      'uiSession.sessionStatus',
      'uiWorkspace',
      'slots'
    ]

    function truncate(text, max) {
      const collapsed = String(text).replace(/\s+/g, ' ').trim()
      return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`
    }

    function readDeviceId() {
      try {
        const existing = localStorage.getItem(STORAGE_KEY)
        if (existing !== null && existing.length > 0) return existing
        const fresh = (typeof crypto !== 'undefined' && crypto.randomUUID !== undefined)
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`
        localStorage.setItem(STORAGE_KEY, fresh)
        return fresh
      } catch {
        return `volatile-${Math.random().toString(36).slice(2)}`
      }
    }

    function urlBase64ToUint8Array(base64) {
      const padding = '='.repeat((4 - (base64.length % 4)) % 4)
      const normalized = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/')
      const raw = atob(normalized)
      const bytes = new Uint8Array(raw.length)
      for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index)
      return bytes
    }

    /**
     * Play the reminder tone and report what actually happened. A suspended
     * context is the normal outcome of autoplay policy, and it must not be
     * logged as "rang".
     */
    async function chime() {
      try {
        const Audio = window.AudioContext || window.webkitAudioContext
        if (Audio === undefined) return 'unsupported'
        const audio = new Audio()
        if (audio.state === 'suspended') {
          try {
            await audio.resume()
          } catch {}
        }
        if (audio.state !== 'running') {
          const state = audio.state
          try { void audio.close() } catch {}
          return state
        }
        const oscillator = audio.createOscillator()
        const gain = audio.createGain()
        oscillator.type = 'sine'
        oscillator.frequency.value = 880
        gain.gain.setValueAtTime(0.0001, audio.currentTime)
        gain.gain.exponentialRampToValueAtTime(0.18, audio.currentTime + 0.01)
        gain.gain.exponentialRampToValueAtTime(0.0001, audio.currentTime + 0.28)
        oscillator.connect(gain)
        gain.connect(audio.destination)
        oscillator.start()
        oscillator.stop(audio.currentTime + 0.3)
        oscillator.onended = () => {
          try { void audio.close() } catch {}
        }
        return 'running'
      } catch {
        return 'error'
      }
    }

    function apply(ctx) {
      const deviceId = readDeviceId()
      /** Phones cannot show page notifications; they are only a push target. */
      const isMobileDevice = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent)

      let socket = null
      let reconnectTimer = null
      let reconnectDelay = 1000
      let connecting = false
      /**
       * Generation guard for the reconnect state machine. Every open attempt
       * takes a fresh id, and only handlers of the current attempt may touch
       * the shared state — a stale socket's close event (e.g. one that arrives
       * after iOS resumes a suspended page and a newer attempt has already
       * connected) used to reset `connecting` and schedule a duplicate
       * connection.
       */
      let attemptId = 0
      const pendingTimers = new Set()
      const statusListeners = new Set()
      let status = '未连接'
      const setStatus = (next) => {
        status = next
        for (const listener of [...statusListeners]) listener()
      }

      const send = (payload) => {
        try {
          if (socket === null || socket.readyState !== 1) return false
          socket.send(JSON.stringify(payload))
          return true
        } catch {
          return false
        }
      }

      const focusedNow = () => typeof document !== 'undefined' && document.hasFocus()
      const visibleNow = () => typeof document !== 'undefined' && document.visibilityState === 'visible'

      /**
       * Lock reporting differs by engine. Chromium exposes the OS lock state
       * through Idle Detection (the permission needs one user activation and
       * is normally remembered); WebKit has no equivalent, but on macOS a lock
       * kills the socket within a minute, so there the live link itself is the
       * Host's "not locked" signal and focus and visibility never exclude the
       * page.
       */
      const lockVia = typeof window !== 'undefined' && 'IdleDetector' in window ? 'detector' : 'link'
      let screenState = null

      /** The socket itself carries presence; a message is the report. */
      const sendFocus = () => send({ type: 'focus', focused: focusedNow(), visible: visibleNow(), screen: screenState, lockVia })

      let idleDetector = null
      const startIdleDetector = async () => {
        if (idleDetector !== null || typeof window === 'undefined' || !('IdleDetector' in window)) return
        try {
          const permission = await IdleDetector.requestPermission()
          if (permission !== 'granted') return
          const detector = new IdleDetector({ threshold: 60000 })
          detector.addEventListener('change', () => {
            const next = detector.screenState
            if (next !== screenState) {
              screenState = next === 'locked' || next === 'unlocked' ? next : screenState
              sendFocus()
            }
          })
          await detector.start()
          idleDetector = detector
          const initial = detector.screenState
          if (initial === 'locked' || initial === 'unlocked') {
            screenState = initial
            sendFocus()
          }
        } catch {
          // Denied or unsupported: screenState stays null and the Host falls
          // back to the focus+visibility reading.
        }
      }
      // A remembered grant starts without a gesture; otherwise the first tap
      // supplies the user activation that requestPermission needs.
      void startIdleDetector()
      if (typeof window !== 'undefined') {
        window.addEventListener('pointerdown', () => { void startIdleDetector() }, { once: true })
      }

      /** Display title of one session, falling back to its id. */
      const titleOf = (sessionId) => {
        try {
          const snapshot = ctx.sessions.list.getSnapshot()
          const summary = snapshot?.byId?.[sessionId]
          return summary?.title || summary?.name || sessionId
        } catch {
          return sessionId
        }
      }

      /**
       * The Host names the event; only this page's session list knows the
       * session's display title, so the page adds it. A session the list does
       * not know shows the bare label rather than a raw id.
       */
      const displayTitle = (payload, sessionId) => {
        const label = typeof payload.title === 'string' && payload.title !== '' ? payload.title : 'DSH'
        if (sessionId === '') return label
        const name = titleOf(sessionId)
        return name === sessionId ? label : `${label} · ${name}`
      }

      const isViewing = (sessionId) => {
        try {
          const info = ctx.sessions.retainInfo(sessionId)
          const snapshot = info?.getSnapshot?.()
          return (snapshot?.retainedBy?.mainView ?? 0) > 0
        } catch {
          return false
        }
      }

      const report = (payload, outcome) => {
        fetch(DECISION, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            deviceId,
            kind: typeof payload.kind === 'string' ? payload.kind : null,
            sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
            ...outcome
          })
        }).catch(() => {})
      }

      /**
       * Coming to the front on the phone means the person can see everything
       * that was pushed, so the icon badge is spent. The page also clears the
       * badge itself: the worker sets it in the background, and the count the
       * Host keeps and the count on the icon must agree.
       */
      let badgeClearedAt = 0
      const reportRead = () => {
        if (!isMobileDevice) return
        const at = Date.now()
        // iOS fires focus and visibilitychange together on the same return;
        // one report per couple of seconds is enough.
        if (at - badgeClearedAt < 2000) return
        badgeClearedAt = at
        try {
          void navigator.clearAppBadge()
        } catch (error) {
          console.error('[notify-router] clearAppBadge failed', error)
        }
        fetch(READ, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId, unread: 0 })
        }).catch(() => {})
      }

      /** Show a system notification when the window is not the one in front. */
      const show = (title, body, sessionId) => {
        try {
          if (typeof Notification === 'undefined') return false
          if (Notification.permission === 'default') {
            void Notification.requestPermission()
            return false
          }
          if (Notification.permission !== 'granted') return false
          const notice = new Notification(title, { body, tag: `notify-router:${sessionId}` })
          notice.onclick = () => {
            try {
              ctx.uiWorkspace.openSession(sessionId)
              window.focus()
            } catch {}
          }
          return true
        } catch {
          return false
        }
      }

      /**
       * A reminder chosen by the Host. The only local judgement left is the one
       * the Host cannot make: whether this window is looking at that session.
       */
      const handleRing = async (payload) => {
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
        const focused = focusedNow()
        // A page that is in front and showing the session already has the card
        // on screen, which is enough for a completion notice. A blocking request
        // is not the same thing: it stops the turn until someone acts, so it
        // rings even while the page is being watched.
        const blocking = payload.kind === 'approval' || payload.kind === 'question'
        const viewing = isViewing(sessionId)
        if (!blocking && focused && viewing) {
          report(payload, { rang: false, reason: 'looking' })
          return
        }
        const audio = await chime()
        // A focused page watching a different session still gets the card: the
        // chime alone does not say which session finished. Only a page showing
        // that very session skips the toast — the card is already on screen.
        const shown = focused && viewing ? false : show(displayTitle(payload, sessionId), payload.body ?? '', sessionId)
        report(payload, {
          rang: audio === 'running' || shown,
          reason: null,
          audio,
          permission: typeof Notification === 'undefined' ? 'unsupported' : Notification.permission
        })
      }

      const open = () => {
        if (connecting) return
        if (socket !== null && (socket.readyState === 0 || socket.readyState === 1)) return
        connecting = true
        reconnectTimer = null
        const attempt = ++attemptId
        let next
        try {
          const url = new URL(WS_PATH, window.location.href)
          url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
          url.searchParams.set('deviceId', deviceId)
          if (isMobileDevice) url.searchParams.set('mobile', '1')
          next = new WebSocket(url.toString())
        } catch {
          connecting = false
          schedule()
          return
        }
        socket = next
        // A connection attempt that neither opens nor fails would leave the
        // reconnect loop stuck on `connecting`; give it ten seconds and retry.
        const attemptTimer = setTimeout(() => {
          if (attempt === attemptId && next.readyState === 0) {
            try { next.close() } catch {}
          }
        }, 10000)
        next.addEventListener('open', () => {
          if (attempt !== attemptId || socket !== next) {
            // Superseded by a newer attempt: this socket must not report
            // presence or be treated as the live connection.
            try { next.close() } catch {}
            return
          }
          clearTimeout(attemptTimer)
          connecting = false
          reconnectDelay = 1000
          setStatus('已连接')
          sendFocus()
          if (visibleNow()) reportRead()
          if (visibleNow() && isMobileDevice) claimPendingOnWake()
        })
        next.addEventListener('message', (event) => {
          let message
          try {
            message = JSON.parse(event.data)
          } catch {
            return
          }
          if (message?.type === 'ring') void handleRing(message)
          if (message?.type === 'viewing') {
            // The Host is about to deliver for this session and asks whether
            // this page is showing it; the answer decides a phone-side skip.
            send({ type: 'viewing', requestId: message.requestId, viewing: isViewing(message.sessionId) })
          }
        })
        next.addEventListener('close', () => {
          if (attempt !== attemptId || socket !== next) return
          clearTimeout(attemptTimer)
          connecting = false
          setStatus('重连中')
          schedule()
        })
        next.addEventListener('error', () => {})
      }

      const schedule = () => {
        if (reconnectTimer !== null) return
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null
          open()
        }, reconnectDelay)
        reconnectDelay = Math.min(30000, reconnectDelay * 2)
      }

      const onFocus = () => sendFocus()
      const onBlur = () => sendFocus()
      const onVisibility = () => {
        sendFocus()
        if (visibleNow()) reportRead()
        if (visibleNow() && isMobileDevice) claimPendingOnWake()
      }
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', () => {
          onFocus()
          reportRead()
        })
        window.addEventListener('blur', onBlur)
        document.addEventListener('visibilitychange', onVisibility)
        window.addEventListener('online', onFocus)
      }
      open()

      /**
       * Deep link from a tapped push: the worker opens `/?dshSession=<id>`,
       * and this page is the only thing that reads it. The stock DSH client
       * never looks at this parameter, so without this consumer the link
       * landed on whatever view the app restored. The parameter is consumed
       * once and stripped, so a refresh does not reopen the session.
       *
       * openSession cannot be called from here directly: it is synchronous,
       * throws when the session list has not loaded the id yet, and the
       * workspace service may not even be registered this early. The same
       * wait DSH uses for its own liveshare viewer applies: open as soon as
       * the list carries the id, unsubscribing first so the open cannot
       * re-enter the listener.
       */
      const openFromDeepLink = () => {
        const url = new URL(window.location.href)
        const sessionId = url.searchParams.get('dshSession')
        if (sessionId === null || sessionId === '') {
          if (isMobileDevice) {
            // iOS hands a cold-opened home-screen app the start_url, whatever
            // the worker asked for. The tapped session is waiting at the Host.
            // A desktop refresh must not claim a phone's pending intent.
            fetch(PENDING)
              .then((response) => (response.ok ? response.json() : null))
              .then((intent) => {
                const id = intent?.sessionId
                if (typeof id === 'string' && id !== '') consumeSession(id, false)
              })
              .catch(() => {})
          }
          return
        }
        consumeSession(sessionId, true)
      }
      const clearPending = () => fetch(PENDING, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clear: true })
      }).catch(() => {})
      /**
       * A wake from suspension is a claim window: iOS sometimes skips the
       * worker's notificationclick and just brings the suspended page back,
       * so the page asks the Host for a stashed tap whenever it comes back
       * to the front. The push handler fills the mailbox at delivery time —
       * the one moment the worker is guaranteed to run.
       */
      let lastWakeClaimAt = 0
      const claimPendingOnWake = () => {
        const at = Date.now()
        if (at - lastWakeClaimAt < 3000) return
        lastWakeClaimAt = at
        fetch(PENDING)
          .then((response) => (response.ok ? response.json() : null))
          .then((intent) => {
            const id = intent?.sessionId
            if (typeof id === 'string' && id !== '') consumeSession(id, false)
          })
          .catch(() => {})
      }
      function consumeSession(sessionId, fromUrl) {
        if (fromUrl) {
          // The worker also stashed the target in case the URL never arrived;
          // it arrived, so the stash must not fire on some future boot.
          clearPending()
          try {
            const url = new URL(window.location.href)
            url.searchParams.delete('dshSession')
            window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
          } catch {}
        }
        const report = (outcome) => fetch(DECISION, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ deviceId, sessionId, reason: `deeplink-${outcome}` })
        }).catch(() => {})
        // DSH's own boot restore reselects the last session once the lists
        // settle; whoever writes last wins. Re-check a moment later and take
        // the view back if the restore landed on top of us.
        const verifyLater = () => {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer)
            let inFront = false
            try {
              inFront = (ctx.sessions.retainInfo(sessionId)?.getSnapshot?.()?.retainedBy?.mainView ?? 0) > 0
            } catch {}
            if (inFront) {
              return
            }
            try {
              ctx.uiWorkspace.openSession(sessionId)
              report('reclaimed')
            } catch (error) {
              report(`lost:${String(error).slice(0, 60)}`)
              console.error('[notify-router] deep link lost to restore', error)
            }
          }, 1500)
          pendingTimers.add(timer)
        }
        const open = () => {
          try {
            ctx.uiWorkspace.openSession(sessionId)
            // Success is silent: the view changing is its own report. Only
            // the recovery paths (reclaimed / lost) reach the trail.
            verifyLater()
          } catch (error) {
            report(`threw:${String(error).slice(0, 80)}`)
            console.error('[notify-router] openSession failed', error)
          }
        }
        const listed = () => {
          try {
            return ctx.sessions.list.getSnapshot()?.byId?.[sessionId] !== undefined
          } catch {
            return false
          }
        }
        if (listed()) {
          open()
          return
        }
        report('waiting')
        ctx.effect(() => {
          let opened = false
          const onListed = () => {
            if (opened || !listed()) return
            opened = true
            unsubscribe()
            open()
          }
          const unsubscribe = ctx.sessions.list.subscribe(onListed)
          return () => unsubscribe()
        }, 'notify-router: deep link')
      }
      openFromDeepLink()

      ctx.effect(() => () => {
        if (reconnectTimer !== null) clearTimeout(reconnectTimer)
        for (const timer of pendingTimers) clearTimeout(timer)
        pendingTimers.clear()
        try {
          socket?.close()
        } catch {}
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('blur', onBlur)
          document.removeEventListener('visibilitychange', onVisibility)
          window.removeEventListener('online', onFocus)
        }
      }, 'notify-router: socket')

      // Console handle for manual checks: __notifyRouter.state() answers what
      // the Host currently believes, __notifyRouter.test() rings locally.
      try {
        window.__notifyRouter = {
          deviceId,
          status: () => status,
          state: async () => {
            const response = await fetch(STATE)
            return response.ok ? await response.json() : { ok: false, status: response.status }
          },
          test: async () => {
            const audio = await chime()
            return { audio, shown: show('通知测试', '看到这条说明浏览器通道正常。', '') }
          }
        }
      } catch {}

      /**
       * Prepare push without a gesture: register the worker, read the VAPID key
       * and note whether this device already holds a subscription.
       */
      const preparePush = async () => {
        const keyResponse = await fetch('/api/notify-router/push-key')
        if (!keyResponse.ok) throw new Error(`push-key ${String(keyResponse.status)}`)
        const { key } = await keyResponse.json()
        const registration = await navigator.serviceWorker.register('/api/notify-router/sw.js', {
          scope: '/api/notify-router/'
        })
        // Wait for activation through the registration itself: navigator.serviceWorker.ready
        // only resolves for a worker that controls this page, and ours has its own scope.
        const worker = registration.installing ?? registration.waiting
        if (worker !== null && worker !== undefined && worker.state !== 'activated') {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, 20000)
            worker.addEventListener('statechange', () => {
              if (worker.state === 'activated' || worker.state === 'redundant') {
                clearTimeout(timer)
                resolve()
              }
            })
          })
        }
        const existing = await registration.pushManager.getSubscription()
        return { key, registration, hasSubscription: existing !== null }
      }

      const registerSubscription = async (subscription) => {
        const response = await fetch('/api/notify-router/subscribe', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...subscription.toJSON(), mobile: isMobileDevice })
        })
        if (!response.ok) throw new Error(`subscribe ${String(response.status)}`)
        return await response.json()
      }

      if (isMobileDevice && typeof navigator !== 'undefined' && navigator.serviceWorker !== undefined) {
        try {
          if (typeof navigator.serviceWorker.getRegistrations === 'function') {
            navigator.serviceWorker.getRegistrations()
              .then((registrations) => {
                for (const registration of registrations) {
                  try {
                    const pending = registration.update()
                    if (pending !== undefined) pending.catch(() => {})
                  } catch {}
                }
              })
              .catch(() => {})
          }
        } catch {}
      }

      /**
       * Subagent sessions stay silent. The list summary carries the same
       * `origin` the Host reads from the header; a `parentId` alone also covers
       * side conversations, which are the user's own talk and must ring.
       */
      const subagents = new Set()
      const observeSubagents = (snapshot) => {
        const list = Array.isArray(snapshot)
          ? snapshot
          : (snapshot?.byId !== undefined ? Object.values(snapshot.byId) : Object.values(snapshot ?? {}))
        for (const summary of list) {
          if (summary === null || typeof summary !== 'object' || typeof summary.id !== 'string') continue
          if (summary.origin === 'subagent') subagents.add(summary.id)
        }
      }
      observeSubagents(ctx.sessions.list.getSnapshot())
      ctx.effect(() => ctx.sessions.list.subscribe(() => {
        observeSubagents(ctx.sessions.list.getSnapshot())
      }), 'notify-router: subagent index')

      /**
       * Approval and question requests: the page reads them, the Host decides
       * who rings, because the Host is the one that knows where the person is.
       */
      let previousPending = new Map()
      const readPending = () => {
        const out = new Map()
        const statuses = ctx.uiSession.sessionStatus.getSnapshot()
        for (const [id, status] of statuses) {
          const interaction = status?.pendingInteraction
          if (interaction === undefined || interaction === null) continue
          out.set(id, `${interaction.kind}:${interaction.key ?? ''}`)
        }
        return out
      }
      const watchPending = () => {
        const next = readPending()
        for (const [id, key] of next) {
          if (previousPending.get(id) === key) continue
          if (subagents.has(id)) continue
          const status = [...ctx.uiSession.sessionStatus.getSnapshot()].find(([sid]) => sid === id)?.[1]
          const interaction = status?.pendingInteraction
          // Approvals are recorded as `approval/asked` session events, which the
          // Host reads on its own; a question has no such event, so only a
          // question is worth reporting from here. Reporting both used to need
          // a cross-path dedupe to keep one approval from ringing twice.
          if (interaction?.kind !== 'question') continue
          const detail = interaction?.questions?.[0]?.question ?? '等待回答'
          // The Host derives the label from the kind and the page adds the
          // session name when it shows the reminder, so no title travels here.
          send({
            type: 'attention',
            kind: 'question',
            key,
            sessionId: id,
            body: truncate(detail, 180)
          })
        }
        previousPending = next
      }
      ctx.effect(() => {
        previousPending = readPending()
        return ctx.uiSession.sessionStatus.subscribe(watchPending)
      }, 'notify-router: pending watch')

      /** Settings section: this device, the current election, and a test button. */
      function RouterSection() {
        const [state, setState] = React.useState(null)
        const [channel, setChannel] = React.useState(status)
        React.useEffect(() => {
          const listener = () => setChannel(status)
          statusListeners.add(listener)
          return () => statusListeners.delete(listener)
        }, [])
        const refresh = React.useCallback(async () => {
          try {
            const response = await fetch(STATE)
            const next = response.ok ? await response.json() : { ok: false, status: response.status }
            setState(next)
            if (Array.isArray(next.muted)) setMutedIds(next.muted)
          } catch (error) {
            setState({ ok: false, error: String(error) })
          }
        }, [])
        React.useEffect(() => {
          void refresh()
        }, [refresh])
        const [push, setPush] = React.useState('未启用')
        const [prepared, setPrepared] = React.useState(null)
        const [mutedIds, setMutedIds] = React.useState([])
        const setMute = async (id, next) => {
          try {
            const response = await fetch(MUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: id, muted: next })
            })
            if (!response.ok) return
            const result = await response.json()
            setMutedIds(Array.isArray(result.muted) ? result.muted : [])
          } catch {}
        }
        const muteCurrent = () => {
          const list = ctx.sessions.list.getSnapshot()
          const byId = list?.byId ?? {}
          for (const summary of Object.values(byId)) {
            const info = ctx.sessions.retainInfo(summary.id)
            if ((info?.getSnapshot?.().retainedBy?.mainView ?? 0) > 0) {
              void setMute(summary.id, true)
              return
            }
          }
        }
        const unmute = (id) => {
          void setMute(id, false)
        }
        React.useEffect(() => {
          let alive = true
          // The mute list lives on the Host, so it is the same on every device.
          fetch(MUTE)
            .then((response) => (response.ok ? response.json() : { muted: [] }))
            .then((result) => {
              if (alive && Array.isArray(result.muted)) setMutedIds(result.muted)
            })
            .catch(() => {})
          if (isMobileDevice) {
            preparePush()
              .then((value) => {
                if (!alive) return
                setPrepared(value)
                setPush(value.hasSubscription ? '已订阅' : '未启用')
              })
              .catch((error) => {
                if (alive) setPush(`准备失败：${String(error)}`)
              })
          } else {
            setPush('这台是桌面端，通知直接在页面里响')
          }
          return () => {
            alive = false
          }
        }, [])
        const enablePushNow = async () => {
          // A desktop page already rings in place; registering a push target
          // there would only create a fallback that fires twice.
          if (!isMobileDevice) {
            setPush('这台是桌面端，通知直接在页面里响，不需要推送')
            return
          }
          if (prepared === null) {
            setPush('还在准备，稍等再点')
            return
          }
          setPush('启用中…')
          const timeout = new Promise((resolve, reject) => {
            setTimeout(() => reject(new Error('超时 30 秒')), 30000)
          })
          try {
            // The subscribe call starts synchronously inside the click handler so
            // Safari keeps the user gesture that push permission requires.
            const work = (async () => {
              const subscription = prepared.hasSubscription
                ? await prepared.registration.pushManager.getSubscription()
                : await prepared.registration.pushManager.subscribe({
                  userVisibleOnly: true,
                  applicationServerKey: urlBase64ToUint8Array(prepared.key)
                })
              if (subscription === null) throw new Error('没有拿到订阅')
              return await registerSubscription(subscription)
            })()
            const result = await Promise.race([work, timeout])
            setPush(`已订阅（宿主共 ${String(result.total)} 台）`)
          } catch (error) {
            setPush(`失败：${String(error)}`)
          }
        }
        const row = (label, value) => React.createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'baseline' } },
          React.createElement('span', { style: { opacity: 0.7, minWidth: '96px' } }, label),
          React.createElement('code', { style: { wordBreak: 'break-all' } }, value))
        const devices = Array.isArray(state?.devices) ? state.devices : []
        const trail = Array.isArray(state?.trail) ? state.trail.slice(-8).reverse() : []
        const clock = (iso) => {
          const at = new Date(iso)
          return Number.isNaN(at.getTime()) ? String(iso) : at.toLocaleTimeString()
        }
        const verdictText = state?.election === undefined || state.election === null
          ? '读取中…'
          : (state.election.device === null
              ? `没有设备在场（${state.election.reason ?? '未知'}）`
              : `交给 ${String(state.election.deviceId ?? state.election.device).slice(0, 8)}…（${state.election.reason ?? '未知'}）`)
        return React.createElement('div', { style: { display: 'grid', gap: '12px', padding: '16px' } },
          React.createElement('div', { style: { opacity: 0.8 } }, '宿主每四秒 ping 一次这条连接，连续两次没有回应就判定设备已离开；在场的那台会直接收到提醒，不在场时改推手机。锁屏判定：Chromium 页面在授权后直接上报系统锁屏状态；Safari 无此接口，连接活着就算在场，合盖或入睡后连接断开即按离开处理。'),
          row('本机设备', deviceId),
          row('通道', channel),
          row('当前选举', verdictText),
          row('未读角标', state?.unread === undefined ? '—' : String(state.unread)),
          devices.length === 0 ? null : React.createElement('div', { style: { display: 'grid', gap: '4px' } },
            React.createElement('div', { style: { opacity: 0.7 } }, '已连接的页面：'),
            ...devices.map((device, index) => React.createElement('code', { key: `${device.id}-${String(index)}`, style: { wordBreak: 'break-all' } },
              `${device.id.slice(0, 8)}… ${device.mobile ? '手机' : '桌面'} 聚焦=${device.focused ? '是' : '否'} 锁屏=${device.screen === 'locked' ? '是' : device.screen === 'unlocked' ? '否' : '未知'} 静默=${device.idleMs === null ? '从未聚焦' : `${String(Math.round(device.idleMs / 1000))} 秒`}`))),
          trail.length === 0 ? null : React.createElement('div', { style: { display: 'grid', gap: '4px' } },
            React.createElement('div', { style: { opacity: 0.7 } }, '最近的判定：'),
            ...trail.map((entry, index) => React.createElement('code', { key: `${entry.at}-${String(index)}`, style: { wordBreak: 'break-all' } },
              `${clock(entry.at)} ${entry.type}${entry.kind === undefined ? '' : ` ${String(entry.kind)}`}${entry.reason === undefined ? '' : ` (${String(entry.reason)})`}${entry.rang === undefined ? '' : (entry.rang ? ' 响' : ' 未响')}${entry.audio === undefined || entry.audio === null ? '' : ` 音频=${String(entry.audio)}`}`))),
          React.createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            React.createElement('button', { type: 'button', onClick: () => void enablePushNow() }, '启用手机推送'),
            React.createElement('span', { style: { opacity: 0.7 } },
              state?.subscriptions === undefined ? push : `${push}（宿主 ${String(state.subscriptions)} 台）`)),
          React.createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            React.createElement('button', { type: 'button', onClick: () => void muteCurrent() }, '静音当前会话'),
            React.createElement('span', { style: { opacity: 0.7 } },
              mutedIds.length === 0 ? '没有静音的会话' : `已静音 ${String(mutedIds.length)} 个`)),
          mutedIds.length === 0 ? null : React.createElement('div', { style: { display: 'grid', gap: '4px' } },
            ...mutedIds.map((id) => React.createElement('div', { key: id, style: { display: 'flex', gap: '8px', alignItems: 'center' } },
              React.createElement('code', null, id.slice(0, 8)),
            React.createElement('button', { type: 'button', onClick: () => void unmute(id) }, '取消静音')))),
          React.createElement('div', { style: { display: 'flex', gap: '8px' } },
            React.createElement('button', { type: 'button', onClick: () => void window.__notifyRouter?.test() }, '测试通知'),
            React.createElement('button', { type: 'button', onClick: () => void refresh() }, '刷新状态')))
      }

      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'notify-router',
        order: 42,
        label: () => '通知路由'
      }, RouterSection))
    }

    return { inject, apply }
  }
})
