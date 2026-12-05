// The browser keeps the encrypted signer and a non-exportable wrapping key.
// Same-origin code can still sign. The local signer does not replace an external hardware signer.
import {createSecret, exportSecret, importSecret, signEvent} from './vendor/nostr-signer.js'

const signerName = 'primary'
const database = () => new Promise((resolve, reject) => {
  const request = indexedDB.open('openwork-local-account', 1)
  request.onupgradeneeded = () => request.result.createObjectStore('signers')
  request.onerror = () => reject(request.error)
  request.onsuccess = () => resolve(request.result)
})

async function access(mode, operation) {
  const db = await database()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('signers', mode)
      const request = operation(tx.objectStore('signers'))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error)
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

async function load() {
  return access('readonly', store => store.get(signerName))
}

async function seal(secret) {
  const key = await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, secret)
  return {key, iv, ciphertext}
}

export async function localSigner({create = false} = {}) {
  let record = await load()
  if (!record && create) {
    const secret = createSecret()
    try {
      const pending = await seal(secret)
      // add is atomic and will not overwrite a key created in a second tab.
      try {
        await access('readwrite', store => store.add(pending, signerName))
      } catch (error) {
        if (error?.name !== 'ConstraintError' && !await load()) throw error
      }
      record = await load()
    } finally {
      secret.fill(0)
    }
  }
  if (!record) return null
  const useSecret = async fn => {
    const secret = new Uint8Array(await crypto.subtle.decrypt({name: 'AES-GCM', iv: record.iv}, record.key, record.ciphertext))
    try {
      return await fn(secret)
    } finally {
      secret.fill(0)
    }
  }
  return {sign: event => useSecret(secret => signEvent(event, secret)), backup: () => useSecret(exportSecret)}
}

export async function restoreSigner(nsec) {
  const secret = importSecret(nsec)
  try {
    const record = await seal(secret)
    await access('readwrite', store => store.add(record, signerName))
  } finally {
    secret.fill(0)
  }
}
