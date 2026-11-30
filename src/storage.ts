// Storage. The indexer talks to a `ScanStorage`; the default keeps everything in one IndexedDB
// database per origin:
//
//   checkpoints  { ns, id, format, version, ... }   key: ns            index: id
//   entries      { ns, block, logIndex, ... }       key: [ns, block, logIndex]
//
// `ns` is the scan's id plus its version and the library's storage format, so a version bump
// starts a new namespace. Old namespaces are deleted once a newer one completes a scan.
import type { Hex } from 'viem'

/**
 * Bumped when the IndexedDB layout changes. Opening an older database drops every store and
 * recreates them, so all scans re-index from scratch.
 */
export const DB_VERSION = 1
/** Part of every namespace: bumped when the library's scan semantics change. */
export const FORMAT = 1

export interface StoredCheckpoint {
  readonly ns: string
  readonly id: string
  readonly format: number
  readonly version: number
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
  /** How the last run that held the lock ended. */
  readonly lastRun?: { readonly status: 'done' | 'error'; readonly error?: string; readonly at: number }
  /** Increases with every write; commits compare it to catch a concurrent writer. */
  readonly updatedAt: number
}

export interface StoredEntry {
  readonly ns: string
  readonly block: number
  readonly logIndex: number
  readonly transactionHash: Hex
  readonly blockHash?: Hex
  readonly timestamp?: bigint
  /** Whatever `map` returned. */
  readonly value: unknown
}

/** Thrown by `commit` when the stored checkpoint isn't the one the writer last saw. */
export class ConflictError extends Error {
  override name = 'ConflictError'
}

/**
 * Where scans are kept. Implement it to put scans in your own store; `memoryStorage` is a
 * reference implementation.
 */
export interface ScanStorage {
  getCheckpoint(ns: string): Promise<StoredCheckpoint | undefined>
  /** Every checkpoint for an id, across versions. */
  listCheckpoints(id: string): Promise<StoredCheckpoint[]>
  /** A namespace's entries, in any order. */
  getEntries(ns: string): Promise<StoredEntry[]>
  /**
   * Writes the entries and the checkpoint in one transaction: all or nothing. Rejects with a
   * `ConflictError`, writing nothing, if the stored checkpoint's `updatedAt` isn't `expected`
   * (`undefined`: no checkpoint stored).
   */
  commit(
    checkpoint: StoredCheckpoint,
    entries: readonly StoredEntry[],
    expected: number | undefined,
  ): Promise<void>
  /** Deletes the checkpoints and entries of these namespaces, in one transaction. */
  deleteNamespaces(namespaces: readonly string[]): Promise<void>
}

export const namespace = (id: string, version: number) => `${id}\u0000v${version}\u0000f${FORMAT}`

// ---------- IndexedDB ----------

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

/** The default storage: one IndexedDB database (default name `reverse-evm-indexer`). */
export function indexedDBStorage(
  opts: { name?: string; indexedDB?: IDBFactory } = {},
): ScanStorage {
  const name = opts.name ?? 'reverse-evm-indexer'
  let connection: Promise<IDBDatabase> | undefined

  const db = () => {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      const factory = opts.indexedDB ?? globalThis.indexedDB
      if (!factory) return reject(new Error('IndexedDB is not available in this environment'))
      const open = factory.open(name, DB_VERSION)
      open.onupgradeneeded = () => {
        const d = open.result
        // Any older layout is dropped whole: its scans re-index
        for (const store of Array.from(d.objectStoreNames)) d.deleteObjectStore(store)
        d.createObjectStore(CHECKPOINTS, { keyPath: 'ns' }).createIndex('id', 'id')
        d.createObjectStore(ENTRIES, { keyPath: ['ns', 'block', 'logIndex'] })
      }
      open.onsuccess = () => {
        const d = open.result
        // Let a tab with a newer version of the library upgrade the database; reopen on next use
        d.onversionchange = () => {
          d.close()
          connection = undefined
        }
        d.onclose = () => {
          connection = undefined
        }
        resolve(d)
      }
      open.onerror = () => {
        connection = undefined
        reject(open.error)
      }
    })
    return connection
  }

  return {
    async getCheckpoint(ns) {
      const tx = (await db()).transaction(CHECKPOINTS, 'readonly')
      return req(tx.objectStore(CHECKPOINTS).get(ns) as IDBRequest<StoredCheckpoint | undefined>)
    },
    async listCheckpoints(id) {
      const tx = (await db()).transaction(CHECKPOINTS, 'readonly')
      return req(tx.objectStore(CHECKPOINTS).index('id').getAll(id) as IDBRequest<StoredCheckpoint[]>)
    },
    async getEntries(ns) {
      const tx = (await db()).transaction(ENTRIES, 'readonly')
      return req(tx.objectStore(ENTRIES).getAll(nsRange(ns)) as IDBRequest<StoredEntry[]>)
    },
    async commit(checkpoint, entries, expected) {
      const tx = (await db()).transaction([CHECKPOINTS, ENTRIES], 'readwrite')
      const finished = done(tx)
      const checkpoints = tx.objectStore(CHECKPOINTS)
      let conflict = false
      try {
        const current = await req(
          checkpoints.get(checkpoint.ns) as IDBRequest<StoredCheckpoint | undefined>,
        )
        if (current?.updatedAt !== expected) {
          conflict = true
          tx.abort()
        } else {
          const store = tx.objectStore(ENTRIES)
          // put() throws synchronously for a value that can't be cloned: abort, so nothing lands
          for (const e of entries) store.put(e)
          checkpoints.put(checkpoint)
        }
      } catch (e) {
        try {
          tx.abort()
        } catch {
          // already finished
        }
        await finished.catch(() => {})
        throw e
      }
      await finished.catch((e: unknown) => {
        if (!conflict) throw e
      })
      if (conflict) throw new ConflictError('Another scan of this id saved a newer checkpoint')
    },
    async deleteNamespaces(namespaces) {
      if (namespaces.length === 0) return
      const tx = (await db()).transaction([CHECKPOINTS, ENTRIES], 'readwrite')
      for (const ns of namespaces) {
        tx.objectStore(CHECKPOINTS).delete(ns)
        tx.objectStore(ENTRIES).delete(nsRange(ns))
      }
      await done(tx)
    },
  }
}

// ---------- memory ----------

/** Keeps scans in memory, for tests or as a reference for your own `ScanStorage`. */
export function memoryStorage(): ScanStorage {
  const checkpoints = new Map<string, StoredCheckpoint>()
  const entries = new Map<string, Map<string, StoredEntry>>()
  return {
    getCheckpoint: async (ns) => structuredClone(checkpoints.get(ns)),
    listCheckpoints: async (id) =>
      structuredClone([...checkpoints.values()].filter((c) => c.id === id)),
    getEntries: async (ns) => structuredClone([...(entries.get(ns)?.values() ?? [])]),
    async commit(checkpoint, list, expected) {
      if (checkpoints.get(checkpoint.ns)?.updatedAt !== expected)
        throw new ConflictError('Another scan of this id saved a newer checkpoint')
      // Clone first, so a value that can't be cloned fails before anything is written
      const cloned = structuredClone(list)
      const map = entries.get(checkpoint.ns) ?? new Map<string, StoredEntry>()
      for (const e of cloned) map.set(`${e.block}:${e.logIndex}`, e)
      entries.set(checkpoint.ns, map)
      checkpoints.set(checkpoint.ns, structuredClone(checkpoint))
    },
    async deleteNamespaces(namespaces) {
      for (const ns of namespaces) {
        checkpoints.delete(ns)
        entries.delete(ns)
      }
    },
  }
}
