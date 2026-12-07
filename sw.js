/* dsh-notify-router service worker: receives pushes and opens the session. */
self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

function targetUrl(sessionId) {
  // The deep link is ours, not DSH's: the stock client never reads this
  // parameter. client.js consumes it on load (openSession, then strip the
  // parameter). The name was inherited from a community plugin that used to
  // do the same on this profile; once that plugin was removed the link went
  // dead until the consumer moved here.
  // iOS strips the query string from a URL it opens (it normalizes against
  // the manifest start_url), so the worker aims at a Host route whose 302
  // redirect carries the id instead of at the parameterized page itself.
  const path = sessionId === '' ? '/' : `/api/notify-router/open?session=${encodeURIComponent(sessionId)}`
  return new URL(path, self.location.origin).href
}

self.addEventListener('push', (event) => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    payload = {}
  }
  const title = typeof payload.title === 'string' ? payload.title : 'DSH'
  const body = typeof payload.body === 'string' ? payload.body : ''
  const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
  const unread = Number(payload.unread)
  event.waitUntil((async () => {
    // The push event is the one moment the worker is guaranteed to run; a
    // later notificationclick is not — iOS sometimes wakes the page straight
    // to the foreground and skips the handler entirely. Stash the target now,
    // so the mailbox is filled whether or not the tap ever reaches us. The
    // stash and the badge/notification run in parallel: a flaky network must
    // not delay the visible notification, so each branch catches its own
    // failures.
    const stashPromise = (async () => {
      if (sessionId === '') return
      try {
        await fetch('/api/notify-router/pending', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId })
        })
      } catch {}
    })()
    const badgeAndShowPromise = (async () => {
      // The app icon badge is the unread count the Host sent with this push.
      // The Badging API lives on `navigator`, which workers expose as
      // `self.navigator`; `registration` has no such method. A failure here is
      // logged rather than swallowed: the badge silently missing is exactly
      // the symptom a wrong call would produce.
      if (Number.isFinite(unread) && unread > 0) {
        try {
          await self.navigator.setAppBadge(unread)
        } catch (error) {
          console.error('[notify-router] setAppBadge failed', error)
        }
      }
      await self.registration.showNotification(title, {
        body,
        tag: sessionId === '' ? 'notify-router' : `notify-router:${sessionId}`,
        data: { sessionId }
      })
    })()
    await Promise.all([stashPromise, badgeAndShowPromise])
  })())
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const data = event.notification.data ?? {}
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId : ''
  const target = targetUrl(sessionId)
  event.waitUntil((async () => {
    // iOS ignores the URL handed to openWindow for a cold home-screen app
    // (WebKit 259212), so the page cannot rely on arriving with parameters:
    // stash the target with the Host first, and the page claims it on boot.
    if (sessionId !== '') {
      try {
        await fetch('/api/notify-router/pending', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId })
        })
      } catch {}
    }
    // Opening the notification means the person has seen what arrived, so the
    // badge count starts over from here.
    try {
      await self.navigator.clearAppBadge()
    } catch (error) {
      console.error('[notify-router] clearAppBadge failed', error)
    }
    // Our worker scope is /api/notify-router/, so it does not control the page and
    // postMessage would never reach it. Focus the existing window and navigate it
    // to the deep link instead; that works for any same-origin window.
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const sameOrigin = (client) => {
      try {
        return new URL(client.url).origin === self.location.origin
      } catch {
        return false
      }
    }
    // Prefer a window the user can already see: focusing it beats focusing a
    // background client that may then be hidden behind others anyway.
    const existing = windows.find((client) => sameOrigin(client) && client.visibilityState === 'visible')
      ?? windows.find(sameOrigin)
    if (existing !== undefined) {
      try {
        await existing.focus()
      } catch {}
      if (sessionId !== '') {
        try {
          const navigated = await existing.navigate(target)
          if (navigated !== null) return
        } catch {}
        try {
          await self.clients.openWindow(target)
        } catch {}
      }
      return
    }
    try {
      await self.clients.openWindow(target)
    } catch {}
  })())
})

// Push subscriptions rotate (push service expiry, permission toggles, iOS
// housekeeping). The Host prunes a dead subscription when it 404s, but
// nothing re-subscribes on its own — this handler is that path.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      let sub = await self.registration.pushManager.getSubscription()
      if (sub === null) {
        sub = await self.registration.pushManager.subscribe(event.oldSubscription?.options ?? {})
      }
      await fetch('/api/notify-router/subscribe', {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...sub.toJSON(), mobile: true })
      })
    } catch (error) {
      console.error('[notify-router] subscription renewal failed', error)
    }
  })())
})
