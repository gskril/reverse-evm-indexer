// IndexedDB storage. One database per origin (named by `dbName`) holds every scan:
//
//   checkpoints  { ns, id, version, ... }        key: ns            index: id
//   entries      { ns, block, logIndex, ... }    key: [ns, block, logIndex]
//
// `ns` is the scan's id plus its version and the library's storage format, so a version bump
// starts a new namespace. Old namespaces are deleted once the new one finishes a full scan.
// A chunk's entries and its checkpoint are written in one transaction.
import type { Hex } from 'viem'

/**
 * Bumped when the stored layout changes. Opening an older database drops every store and
 * recreates them, so all scans re-index from scratch.
 */
export const DB_VERSION = 1
/** Part of every namespace: bumped when the library's scan semantics change. */
export const FORMAT = 1

export interface StoredCheckpoint {
  readonly ns: string
  readonly id: string
  readonly version: string
  /** The working chunk size only holds for the RPC it was learned from. */
  readonly rpcKey: string
  readonly chunkSize: string
  /** The floor as resolved (from a timestamp or a deployment, say), so it's resolved once. */
  readonly floor?: string
  /** What the floor was resolved from, so a changed `floor` option is resolved again. */
  readonly floorSource?: string
  /** Every block from scannedDownTo to finalizedHead is stored. */
  readonly finalizedHead?: string
  readonly scannedDownTo?: string
  /** `stopWhen` matched a stored entry: nothing older is needed. */
  readonly stopped?: boolean
  /** How the last run that held the lock ended, so a caller waiting on it doesn't repeat it. */
  readonly lastRun?: { readonly status: 'done' | 'error'; readonly error?: string; readonly at: number }
  readonly updatedAt: number
}

export interface StoredEntry {
  readonly ns: string
  readonly block: number
  readonly logIndex: number
  readonly transactionHash: Hex
  readonly blockHash?: Hex
  readonly timestamp?: bigint
  readonly value: unknown
}

const CHECKPOINTS = 'checkpoints'
const ENTRIES = 'entries'

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result)
    r.onerror = () => reject(r.error)
  })

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })

const nsRange = (ns: string) => IDBKeyRange.bound([ns, -Infinity, -Infinity], [ns, Infinity, Infinity])

export const namespace = (id: string, version: string) => `${id}\u0000v${version}\u0000f${FORMAT}`

export class Store {
  private constructor(private readonly db: IDBDatabase) {}

  static async open(name: string, factory: IDBFactory = globalThis.indexedDB): Promise<Store> {
    if (!factory) throw new Error('IndexedDB is not available in this environment')
    const open = factory.open(name, DB_VERSION)
    open.onupgradeneeded = () => {
      const db = open.result
      // Any older layout is dropped whole: its scans re-index
      for (const store of Array.from(db.objectStoreNames)) db.deleteObjectStore(store)
      db.createObjectStore(CHECKPOINTS, { keyPath: 'ns' }).createIndex('id', 'id')
      db.createObjectStore(ENTRIES, { keyPath: ['ns', 'block', 'logIndex'] })
    }
    const db = await req(open)
    // Let a tab running a newer version of the library upgrade the database
    db.onversionchange = () => db.close()
    return new Store(db)
  }

  close() {
    this.db.close()
  }

  async checkpoint(ns: string): Promise<StoredCheckpoint | undefined> {
    const tx = this.db.transaction(CHECKPOINTS, 'readonly')
    return req(tx.objectStore(CHECKPOINTS).get(ns) as IDBRequest<StoredCheckpoint | undefined>)
  }

  /** Oldest first. */
  async entries(ns: string): Promise<StoredEntry[]> {
    const tx = this.db.transaction(ENTRIES, 'readonly')
    return req(tx.objectStore(ENTRIES).getAll(nsRange(ns)) as IDBRequest<StoredEntry[]>)
  }

  async commit(checkpoint: StoredCheckpoint, entries: readonly StoredEntry[]) {
    const tx = this.db.transaction([CHECKPOINTS, ENTRIES], 'readwrite')
    const store = tx.objectStore(ENTRIES)
    for (const e of entries) store.put(e)
    tx.objectStore(CHECKPOINTS).put(checkpoint)
    await done(tx)
  }

  /** Namespaces stored for this id, other than `keep`. */
  async otherNamespaces(id: string, keep?: string): Promise<string[]> {
    const tx = this.db.transaction(CHECKPOINTS, 'readonly')
    const keys = await req(tx.objectStore(CHECKPOINTS).index('id').getAllKeys(id))
    return keys.map(String).filter((ns) => ns !== keep)
  }

  async deleteNamespaces(namespaces: readonly string[]) {
    if (namespaces.length === 0) return
    const tx = this.db.transaction([CHECKPOINTS, ENTRIES], 'readwrite')
    for (const ns of namespaces) {
      tx.objectStore(CHECKPOINTS).delete(ns)
      tx.objectStore(ENTRIES).delete(nsRange(ns))
    }
    await done(tx)
  }
}
