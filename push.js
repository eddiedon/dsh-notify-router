/**
 * Minimal Web Push sender: VAPID (RFC 8292) plus aes128gcm content encryption
 * (RFC 8291), implemented on node:crypto so this bundle needs no dependencies.
 */
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign
} from 'node:crypto'

const PUBLIC_KEY_LENGTH = 65

function base64url(value) {
  return Buffer.from(value).toString('base64url')
}

/** Mint a fresh P-256 VAPID key pair, public key in uncompressed form. */
export function createVapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const der = publicKey.export({ type: 'spki', format: 'der' })
  return {
    publicKey: base64url(der.subarray(der.length - PUBLIC_KEY_LENGTH)),
    privateKeyJwk: privateKey.export({ format: 'jwk' })
  }
}

/** Build the `Authorization: vapid …` header value for one endpoint. */
function vapidAuthorization(endpoint, keys, subject) {
  const audience = new URL(endpoint).origin
  const header = base64url(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))
  const claims = base64url(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: subject
  }))
  const signingInput = `${header}.${claims}`
  const privateKey = createPrivateKey({ key: keys.privateKeyJwk, format: 'jwk' })
  const signature = sign('sha256', Buffer.from(signingInput), { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${signingInput}.${signature.toString('base64url')}, k=${keys.publicKey}`
}

/** Encrypt one payload for a subscription's p256dh/auth pair (aes128gcm). */
export function encryptPayload(payload, p256dh, authSecret) {
  const salt = randomBytes(16)
  const local = createECDH('prime256v1')
  const localPublic = local.generateKeys()
  const userPublic = Buffer.from(p256dh, 'base64url')
  const shared = local.computeSecret(userPublic)
  const auth = Buffer.from(authSecret, 'base64url')

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), userPublic, localPublic])
  const inputKey = Buffer.from(hkdfSync('sha256', shared, auth, keyInfo, 32))
  const contentKey = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: nonce\0'), 12))

  // The last record carries the 0x02 delimiter that marks the end of padding.
  const plaintext = Buffer.concat([Buffer.from(payload), Buffer.from([0x02])])
  const cipher = createCipheriv('aes-128-gcm', contentKey, nonce)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()])

  const recordSize = Buffer.alloc(4)
  recordSize.writeUInt32BE(4096)
  return Buffer.concat([salt, recordSize, Buffer.from([localPublic.length]), localPublic, ciphertext])
}

/**
 * Deliver one push message.
 * @returns {Promise<{ status: number, gone: boolean }>} `gone` marks a
 * subscription the push service reported as expired (404/410).
 */
export async function sendPush(subscription, payload, keys, subject) {
  const body = encryptPayload(JSON.stringify(payload), subscription.keys.p256dh, subscription.keys.auth)
  const response = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      TTL: '86400',
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      Authorization: vapidAuthorization(subscription.endpoint, keys, subject)
    },
    body
  })
  return { status: response.status, gone: response.status === 404 || response.status === 410 }
}
