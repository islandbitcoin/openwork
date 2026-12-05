import {schnorr} from '@noble/curves/secp256k1.js'
import {bech32} from '@scure/base'

const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
export const createSecret = () => schnorr.utils.randomSecretKey()
export const exportSecret = secret => bech32.encode('nsec', bech32.toWords(secret))
export function importSecret(value) {
  const {prefix, words} = bech32.decode(value)
  const secret = Uint8Array.from(bech32.fromWords(words))
  if (prefix !== 'nsec' || secret.length !== 32) throw Error('Invalid account backup.')
  schnorr.getPublicKey(secret)
  return secret
}
export async function signEvent(event, secret) {
  const pubkey = hex(schnorr.getPublicKey(secret))
  const serialized = JSON.stringify([0, pubkey, event.created_at, event.kind, event.tags, event.content])
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized)))
  return {...event, pubkey, id: hex(digest), sig: hex(schnorr.sign(digest, secret))}
}
