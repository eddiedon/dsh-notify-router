import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { sendPush } from './push.js'

const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
const profile = process.env.DSH_PROFILE ?? 'web'
const statePath = join(home, 'profiles', profile, 'notify-router.json')

const store = JSON.parse(readFileSync(statePath, 'utf8'))
const subscriptions = Array.isArray(store.subscriptions) ? store.subscriptions : []
if (subscriptions.length === 0) {
  console.log('NO SUBSCRIPTIONS: enable push on the phone first')
  process.exit(2)
}

const payload = {
  title: process.argv[2] ?? 'DSH 测试推送',
  body: process.argv[3] ?? `直接推送测试 ${new Date().toLocaleTimeString()}`,
  sessionId: process.argv[4] ?? '',
  // The badge the Service Worker puts on the app icon. Without this the
  // push arrives but leaves the icon alone, which is what a plain "did the
  // channel work" check wants.
  ...(process.argv[5] === undefined ? {} : { unread: Number(process.argv[5]) })
}

for (const subscription of subscriptions) {
  try {
    const result = await sendPush(subscription, payload, store.vapid, 'mailto:admin@example.com')
    console.log(`${new URL(subscription.endpoint).host} -> ${result.status}${result.gone ? ' (gone)' : ''}`)
  } catch (error) {
    console.log(`${new URL(subscription.endpoint).host} -> ERROR ${String(error)}`)
  }
}
