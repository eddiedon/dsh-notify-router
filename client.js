window.__ModuleLoader__.load({
  id: '@local/dsh-notify-router',
  factory(require) {
    const React = require('react')
    const PRESENCE = '/api/notify-router/presence'
    const GATE = '/api/notify-router/gate'
    const STORAGE_KEY = 'dsh-notify-router:device'
    const MUTE_KEY = 'dsh-notify-router:muted'
    const HEARTBEAT_MS = 20000

    const inject = [
      'sessions',
      'uiSession',
      'uiSession.sessionStatus',
      'uiWorkspace',
      'slots',
      'uiConversation'
    ]

    function readMuted() {
      try {
        const raw = localStorage.getItem(MUTE_KEY)
        const parsed = raw === null ? [] : JSON.parse(raw)
        return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [])
      } catch {
        return new Set()
      }
    }

    function writeMuted(muted) {
      try {
        localStorage.setItem(MUTE_KEY, JSON.stringify([...muted]))
      } catch {}
    }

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

    function chime() {
      try {
        const Audio = window.AudioContext || window.webkitAudioContext
        if (Audio === undefined) return
        const audio = new Audio()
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
          try { audio.close() } catch {}
        }
      } catch {}
    }

    function apply(ctx) {
      const deviceId = readDeviceId()
      const muted = readMuted()
      /** Phones cannot show page notifications; they are only a push target. */
      const isMobileDevice = typeof navigator !== 'undefined' && /iPhone|iPad|iPod/i.test(navigator.userAgent)

      /** The session currently shown in the main view, if any. */
      const currentSessionId = () => {
        try {
          const snapshot = ctx.sessions.list.getSnapshot()
          const list = snapshot?.byId !== undefined ? Object.values(snapshot.byId) : []
          for (const summary of list) {
            const info = ctx.sessions.retainInfo(summary.id)
            if ((info?.getSnapshot?.().retainedBy?.mainView ?? 0) > 0) return summary.id
          }
        } catch {}
        return null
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

      /** Unconditional test: sound plus system notification, ignoring election and focus. */
      const forceNotify = (title = '通知测试', body = '看到这条说明浏览器通道正常。') => {
        chime()
        try {
          if (typeof Notification === 'undefined') return
          new Notification(title, { body, tag: 'notify-router:test' })
        } catch {}
      }

      // `beacon` survives the page being suspended right after the call, which
      // is exactly what happens when an iOS web app is sent to the background.
      const report = (beacon = false) => {
        const focused = typeof document !== 'undefined' && document.hasFocus()
        const visible = typeof document !== 'undefined' && document.visibilityState === 'visible'
        const body = JSON.stringify({ deviceId, focused, visible, mobile: isMobileDevice })
        if (beacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          try {
            navigator.sendBeacon(PRESENCE, new Blob([body], { type: 'application/json' }))
            return
          } catch {}
        }
        fetch(PRESENCE, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body
        }).catch(() => {})
      }

      const onFocus = () => report()
      const onBlur = () => report(true)
      const onVisibility = () => report(document.visibilityState === 'hidden')
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', onFocus)
        window.addEventListener('blur', onBlur)
        document.addEventListener('visibilitychange', onVisibility)
      }
      ctx.effect(() => () => {
        try {
          liveSource?.close()
        } catch {}
        if (typeof window !== 'undefined') {
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('blur', onBlur)
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }, 'notify-router: presence')
      // The open stream is the liveness signal: closing the page closes it.
      const liveSource = typeof EventSource === 'undefined'
        ? null
        : new EventSource(`/api/notify-router/live?deviceId=${encodeURIComponent(deviceId)}&mobile=${isMobileDevice ? '1' : '0'}`)
      // Re-announce focus on every (re)connect: the Host forgets device state
      // when it reloads, and a page that stays focused fires no new focus event.
      if (liveSource !== null) liveSource.onopen = () => report()
      report()

      const askGate = async () => {
        try {
          const response = await fetch(`${GATE}?deviceId=${encodeURIComponent(deviceId)}`)
          if (!response.ok) return { active: false, reason: `http-${String(response.status)}` }
          const body = await response.json()
          console.info('[notify-router] gate', body)
          return body ?? { active: false }
        } catch {
          return { active: false, reason: 'network' }
        }
      }

      /** Nobody is at a desk: ask the Host to push this event to the phone. */
      const requestFallback = (sessionId, title, body) => {
        fetch('/api/notify-router/fallback', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, title, body })
        }).catch(() => {})
      }

      // Console handle for manual checks: __notifyRouter.gate() answers whether
      // this page is the elected device right now.
      try {
        window.__notifyRouter = {
          deviceId,
          gate: async () => {
            const response = await fetch(`${GATE}?deviceId=${encodeURIComponent(deviceId)}`)
            return response.ok ? await response.json() : { ok: false, status: response.status }
          },
          state: async () => {
            const response = await fetch('/api/notify-router/state')
            return response.ok ? await response.json() : { ok: false, status: response.status }
          },
          test: () => forceNotify(),
          report
        }
        console.info('[notify-router] device', deviceId)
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

      // A tapped notification opens this page with the session id in the query.
      try {
        const url = new URL(window.location.href)
        const session = url.searchParams.get('dsh-notify-session')
        if (session !== null && session !== '') {
          url.searchParams.delete('dsh-notify-session')
          window.history.replaceState(null, '', url.toString())
          ctx.uiWorkspace.openSession(session)
        }
      } catch {}
      if (typeof navigator !== 'undefined' && navigator.serviceWorker !== undefined) {
        // Pick up a new worker without waiting for the browser's own update check.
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
        navigator.serviceWorker.addEventListener('message', (event) => {
          const data = event.data
          if (data?.type === 'dsh-notify-router:open' && typeof data.sessionId === 'string' && data.sessionId !== '') {
            try {
              ctx.uiWorkspace.openSession(data.sessionId)
            } catch {}
          }
        })
      }

      const notify = async (sessionId, title, body) => {
        report()
        if (muted.has(sessionId)) {
          recordDecision({ deviceId, sessionId, kind: title, muted: true, rang: false })
          return
        }
        const focused = document.hasFocus()
        const viewing = isViewing(sessionId)
        const verdict = await askGate()
        const active = verdict?.active === true
        const nobodyAtDesk = verdict?.reason === 'idle' || verdict?.reason === 'no-device'
        recordDecision({ deviceId, sessionId, kind: title, focused, viewing, rang: active && !(focused && viewing) })
        if (!active) return
        if (focused && viewing) return
        chime()
        if (focused) return
        try {
          if (typeof Notification === 'undefined') return
          if (Notification.permission === 'default') await Notification.requestPermission()
          if (Notification.permission !== 'granted') return
          const shown = new Notification(title, {
            body,
            tag: `notify-router:${sessionId}`
          })
          shown.onclick = () => {
            try {
              ctx.uiWorkspace.openSession(sessionId)
              window.focus()
            } catch {}
          }
        } catch {}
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

      const recordDecision = (payload) => {
        fetch('/api/notify-router/decision', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload)
        }).catch(() => {})
      }

      let previousRunning = new Map()
      const runs = new Map()
      /** Sessions spawned by another session stay silent. */
      const subagents = new Set()

      /** Read the failure signals of one session, when a chat view is bound. */
      const readDetail = (sessionId) => {
        try {
          const binding = ctx.sessions.binding(sessionId)
          if (binding === undefined) return undefined
          const conversation = ctx.uiConversation.binding(binding)
          conversation.activate('chat')
          const chat = conversation.target('chat').getSnapshot()
          let maxTurnErrorSeq = 0
          let finalText = ''
          for (const node of chat.nodes.values()) {
            if (node.kind === 'turn-error' && node.data.seq > maxTurnErrorSeq) {
              maxTurnErrorSeq = node.data.seq
            } else if (node.kind === 'assistant-step') {
              const text = node.data.blocks
                .filter((block) => block.kind === 'text')
                .map((block) => block.text)
                .join('')
              if (text.length > 0) finalText = text
            }
          }
          return {
            maxTurnErrorSeq,
            finalText,
            lastAgentError: binding.session.getSnapshot().lastAgentError ?? null
          }
        } catch {
          return undefined
        }
      }

      const observe = (snapshot) => {
        // The sessions list snapshot is `{ byId }`; older shapes may be an array
        // or a bare dictionary, so accept those too.
        const list = Array.isArray(snapshot)
          ? snapshot
          : (snapshot?.byId !== undefined ? Object.values(snapshot.byId) : Object.values(snapshot ?? {}))
        const next = new Map()
        for (const summary of list) {
          if (summary === null || typeof summary !== 'object' || typeof summary.id !== 'string') continue
          if (summary.parentId !== undefined && summary.parentId !== null) {
            subagents.add(summary.id)
            continue
          }
          const running = summary.running === true
          next.set(summary.id, running)
          const was = previousRunning.get(summary.id)
          if (was === true && running === false) {
            const baseline = runs.get(summary.id)
            runs.delete(summary.id)
            const detail = readDetail(summary.id)
            const failed = detail !== undefined && baseline !== undefined
              && (detail.maxTurnErrorSeq > baseline.maxTurnErrorSeq
                || (detail.lastAgentError !== null && detail.lastAgentError !== baseline.lastAgentError))
            const label = failed ? '出错' : '回复完成'
            const sessionTitle = summary.title || summary.name || summary.id
            const body = detail?.finalText ? truncate(detail.finalText, 180) : sessionTitle
            void notify(summary.id, `${label} · ${sessionTitle}`, body)
          } else if (was !== true && running) {
            runs.set(summary.id, readDetail(summary.id) ?? { maxTurnErrorSeq: 0, lastAgentError: null })
          }
        }
        previousRunning = next
      }

      ctx.effect(() => {
        observe(ctx.sessions.list.getSnapshot())
        const unsubscribe = ctx.sessions.list.subscribe(() => {
          observe(ctx.sessions.list.getSnapshot())
        })
        return unsubscribe
      }, 'notify-router: session watch')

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
          const approval = interaction?.kind === 'approval'
          const body = approval
            ? (interaction?.toolName ?? '等待审批')
            : (interaction?.questions?.[0]?.question ?? '等待回答')
          void notify(id, `${approval ? '等待审批' : '等待回答'} · ${titleOf(id)}`, truncate(body, 180))
        }
        previousPending = next
      }
      ctx.effect(() => {
        previousPending = readPending()
        return ctx.uiSession.sessionStatus.subscribe(watchPending)
      }, 'notify-router: pending watch')

      /** Settings section: this device, the current election, and a test button. */
      function RouterSection() {
        const [gate, setGate] = React.useState(null)
        const [state, setState] = React.useState(null)
        const refresh = React.useCallback(async () => {
          try {
            const gateResponse = await fetch(`${GATE}?deviceId=${encodeURIComponent(deviceId)}`)
            setGate(gateResponse.ok ? await gateResponse.json() : { ok: false, status: gateResponse.status })
            const stateResponse = await fetch('/api/notify-router/state')
            setState(stateResponse.ok ? await stateResponse.json() : { ok: false, status: stateResponse.status })
          } catch (error) {
            setGate({ ok: false, error: String(error) })
          }
        }, [])
        React.useEffect(() => {
          void refresh()
        }, [refresh])
        const [push, setPush] = React.useState('未启用')
        const [prepared, setPrepared] = React.useState(null)
        const [draftWindow, setDraftWindow] = React.useState(null)
        const [mutedIds, setMutedIds] = React.useState(() => [...readMuted()])
        const muteCurrent = () => {
          const id = currentSessionId()
          if (id === null) return
          muted.add(id)
          writeMuted(muted)
          setMutedIds([...muted])
        }
        const unmute = (id) => {
          muted.delete(id)
          writeMuted(muted)
          setMutedIds([...muted])
        }
        React.useEffect(() => {
          let alive = true
          preparePush()
            .then((value) => {
              if (!alive) return
              setPrepared(value)
              setPush(value.hasSubscription ? '已订阅' : '未启用')
            })
            .catch((error) => {
              if (alive) setPush(`准备失败：${String(error)}`)
            })
          return () => {
            alive = false
          }
        }, [])
        const saveWindow = async () => {
          const minutes = Number(draftWindow)
          if (!Number.isFinite(minutes) || minutes < 1) return
          try {
            await fetch('/api/notify-router/config', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ activeWindowMinutes: minutes })
            })
            setDraftWindow(null)
            await refresh()
          } catch {}
        }
        const enablePushNow = async () => {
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
        return React.createElement('div', { style: { display: 'grid', gap: '12px', padding: '16px' } },
          React.createElement('div', { style: { opacity: 0.8 } }, '只有最近聚焦过 DSH 页面的那台设备会响；超过活动窗口没有任何聚焦事件后，所有设备静音。'),
          row('本机设备', deviceId),
          row('当前选举', gate === null ? '读取中…' : (gate.active === true ? '就是这台' : `不是（${gate.reason ?? '未知'}）`)),
          row('活动窗口', state?.activeWindowMinutes === undefined ? '—' : `${String(state.activeWindowMinutes)} 分钟`),
          devices.length === 0 ? null : React.createElement('div', { style: { display: 'grid', gap: '4px' } },
            React.createElement('div', { style: { opacity: 0.7 } }, '宿主记录到的设备：'),
            ...devices.map((device) => React.createElement('code', { key: device.id, style: { wordBreak: 'break-all' } },
              `${device.id.slice(0, 8)}… 聚焦=${device.focused ? '是' : '否'} 静默=${device.idleMs === null ? '从未聚焦' : `${String(Math.round(device.idleMs / 1000))} 秒`}`))),
          trail.length === 0 ? null : React.createElement('div', { style: { display: 'grid', gap: '4px' } },
            React.createElement('div', { style: { opacity: 0.7 } }, '最近的判定：'),
            ...trail.map((entry, index) => React.createElement('code', { key: `${entry.at}-${String(index)}`, style: { wordBreak: 'break-all' } },
              `${clock(entry.at)} ${entry.type === 'notify' ? `${entry.kind ?? '事件'} ${entry.rang ? '响' : '静默'}` : `gate ${entry.active ? '通过' : (entry.reason ?? '拒绝')}`}`))),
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
          React.createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            React.createElement('span', { style: { opacity: 0.7 } }, '活动窗口（分钟）'),
            React.createElement('input', {
              type: 'number',
              min: 1,
              max: 240,
              value: draftWindow ?? (state?.activeWindowMinutes === undefined ? '' : String(state.activeWindowMinutes)),
              onChange: (event) => setDraftWindow(event.currentTarget.value),
              style: { width: '80px' }
            }),
            React.createElement('button', { type: 'button', disabled: draftWindow === null, onClick: () => void saveWindow() }, '保存')),
          React.createElement('div', { style: { display: 'flex', gap: '8px' } },
            React.createElement('button', { type: 'button', onClick: () => forceNotify() }, '测试通知'),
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
