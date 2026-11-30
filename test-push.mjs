import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { createVapidKeys, encryptPayload } from './push.js'

// Simulate one browser subscription: the user agent's P-256 key pair plus its
// 16-byte auth secret.
const userAgent = createECDH('prime256v1')
const userPublic = userAgent.generateKeys()
const auth = randomBytes(16)

const payload = JSON.stringify({ title: 'DSH', body: 'hello', sessionId: 's1' })
const record = encryptPayload(payload, userPublic.toString('base64url'), auth.toString('base64url'))

// Walk the aes128gcm record layout back apart.
const salt = record.subarray(0, 16)
const recordSize = record.readUInt32BE(16)
const idLength = record[20]
const serverPublic = record.subarray(21, 21 + idLength)
const ciphertext = record.subarray(21 + idLength)
const tag = ciphertext.subarray(ciphertext.length - 16)
const body = ciphertext.subarray(0, ciphertext.length - 16)

const shared = userAgent.computeSecret(serverPublic)
const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), userPublic, serverPublic])
const inputKey = Buffer.from(hkdfSync('sha256', shared, auth, keyInfo, 32))
const contentKey = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
const nonce = Buffer.from(hkdfSync('sha256', inputKey, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
const decipher = createDecipheriv('aes-128-gcm', contentKey, nonce)
decipher.setAuthTag(tag)
const plaintext = Buffer.concat([decipher.update(body), decipher.final()])

const decoded = plaintext.subarray(0, plaintext.length - 1).toString('utf8')
const results = [
  { name: 'record size is 4096', ok: recordSize === 4096 },
  { name: 'server key is uncompressed P-256', ok: idLength === 65 },
  { name: 'payload round-trips', ok: decoded === payload },
  { name: 'padding delimiter is 0x02', ok: plaintext[plaintext.length - 1] === 0x02 }
]

const vapid = createVapidKeys()
results.push({ name: 'vapid public key is 65 bytes', ok: Buffer.from(vapid.publicKey, 'base64url').length === 65 })
results.push({ name: 'vapid private jwk has d', ok: typeof vapid.privateKeyJwk.d === 'string' })

for (const row of results) console.log(`${row.ok ? 'PASS' : 'FAIL'}  ${row.name}`)
const failed = results.filter((row) => !row.ok).length
console.log(failed === 0 ? 'ALL PASS' : `${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
