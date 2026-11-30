// Storage. The indexer talks to a `ScanStorage`; the default keeps everything in one IndexedDB
// database per origin:
//
//   checkpoints  { ns, id, format, version, ... }   key: ns            index: id
//   entries      { ns, block, logIndex, ... }       key: [ns, block, logIndex]
//
// `ns` is the scan's id plus its version and the library's storage format, so a version bump
// starts a new namespace, and the old ones are deleted when it starts.
import type { Hex } from 'viem'

/**
 * Bumped when the IndexedDB layout changes. Opening an older database drops every store and
 * recreates them, so all scans re-index from scratch.
 */
export const DB_VERSION = 2
/** Part of every namespace: bumped when the library's scan semantics change. */
export const FORMAT = 3

export interface StoredCheckpoint {
  readonly ns: string
  readonly id: string
  readonly format: number
  readonly version: number
  /** The working chunk size only holds for the RPC it was learned from. */
  readonly rpcKey: string
  readonly chunkSize: string
  /** The floor the stored range was scanned against. */
  readonly floor?: string
  /** What's stored. Absent until a run learns the finalized block. */
  readonly range?: StoredRange
  /** Increases with every write; commits compare it to catch a concurrent writer. */
  readonly updatedAt: number
}

/** Every block from `down` to `head` is stored; `down` is `head + 1` before any is. */
export interface StoredRange {
  readonly head: string
  readonly down: string
  /** `stopWhen` matched an entry in the range: nothing older is needed. */
  readonly stopped?: boolean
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

/** Where scans are kept: IndexedDB, or `memoryStorage` in tests. Internal. */
export interface ScanStorage {
  /**
   * Identifies the underlying store across tabs and workers. Scans with the same id coordinate
   * (one lock, one channel) only when their storages share a key. Default `custom`.
   */
  readonly key?: string
  getCheckpoint(ns: string): Promise<StoredCheckpoint | undefined>
  /** Every checkpoint for an id, across versions. */
  listCheckpoints(id: string): Promise<StoredCheckpoint[]>
  /** A namespace's entries, in any order. */
  getEntries(ns: string): Promise<StoredEntry[]>
  /** A namespace's checkpoint and entries, read in one transaction. */
  getScan(ns: string): Promise<{ checkpoint?: StoredCheckpoint; entries: StoredEntry[] }>
  /**
   * Writes the entries and the checkpoint in one transaction: all or nothing. Rejects with a
   * `ConflictError`, writing nothing, if, inside that transaction:
   * - the stored checkpoint's `updatedAt` isn't `expected` (`undefined`: none stored), or
   * - a checkpoint of the same id is newer (`isNewerScan`).
   */
  commit(
    checkpoint: StoredCheckpoint,
    entries: readonly StoredEntry[],
    expected: number | undefined,
    /** Namespaces deleted in the same transaction (the versions this one replaces). */
    replaces?: readonly string[],
  ): Promise<void>
  /** Deletes the checkpoints and entries of these namespaces, in one transaction. */
  deleteNamespaces(namespaces: readonly string[]): Promise<void>
}

export const namespace = (id: string, version: number) => `${id}\u0000v${version}\u0000f${FORMAT}`

/**
 * Whether checkpoint `a` belongs to a newer scan of the same id than `b`: by storage format,
 * then version. Checkpoints without a numeric format and version (from before 0.1) are oldest.
 */
export function isNewerScan(
  a: Pick<StoredCheckpoint, 'format' | 'version'>,
  b: Pick<StoredCheckpoint, 'format' | 'version'>,
): boolean {
  const fa = typeof a.format === 'number' ? a.format : 0
  const fb = typeof b.format === 'number' ? b.format : 0
  const va = typeof a.version === 'number' ? a.version : 0
  const vb = typeof b.version === 'number' ? b.version : 0
  return fa !== fb ? fa > fb : va > vb
}

const conflict = (
  checkpoint: StoredCheckpoint,
  expected: number | undefined,
  current: StoredCheckpoint | undefined,
  sameId: readonly StoredCheckpoint[],
) =>
  current?.updatedAt !== expected
    ? 'Another scan of this id saved a newer checkpoint'
    : sameId.some((c) => isNewerScan(c, checkpoint))
      ? 'A newer version of this scan exists'
      : undefined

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
        const opened = connection
        // Only this connection's own end clears it, not a later one's
        const forget = () => {
          if (connection === opened) connection = undefined
        }
        d.onversionchange = () => {
          d.close()
          forget()
        }
        d.onclose = forget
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
    key: `indexeddb:${name}`,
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
    async getScan(ns) {
      const tx = (await db()).transaction([CHECKPOINTS, ENTRIES], 'readonly')
      const [checkpoint, entries] = await Promise.all([
        req(tx.objectStore(CHECKPOINTS).get(ns) as IDBRequest<StoredCheckpoint | undefined>),
        req(tx.objectStore(ENTRIES).getAll(nsRange(ns)) as IDBRequest<StoredEntry[]>),
      ])
      return checkpoint ? { checkpoint, entries } : { entries }
    },
    async commit(checkpoint, entries, expected, replaces = []) {
      const tx = (await db()).transaction([CHECKPOINTS, ENTRIES], 'readwrite')
      const finished = done(tx)
      const checkpoints = tx.objectStore(CHECKPOINTS)
      let refused: string | undefined
      try {
        const [current, sameId] = await Promise.all([
          req(checkpoints.get(checkpoint.ns) as IDBRequest<StoredCheckpoint | undefined>),
          req(checkpoints.index('id').getAll(checkpoint.id) as IDBRequest<StoredCheckpoint[]>),
        ])
        refused = conflict(checkpoint, expected, current, sameId)
        if (refused) {
          tx.abort()
        } else {
          const store = tx.objectStore(ENTRIES)
          // put() throws synchronously for a value that can't be cloned: abort, so nothing lands
          for (const ns of replaces) {
            checkpoints.delete(ns)
            store.delete(nsRange(ns))
          }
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
        if (!refused) throw e
      })
      if (refused) throw new ConflictError(refused)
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
    key: `memory:${Math.random().toString(36).slice(2)}`,
    getCheckpoint: async (ns) => structuredClone(checkpoints.get(ns)),
    listCheckpoints: async (id) =>
      structuredClone([...checkpoints.values()].filter((c) => c.id === id)),
    getEntries: async (ns) => structuredClone([...(entries.get(ns)?.values() ?? [])]),
    async getScan(ns) {
      const checkpoint = structuredClone(checkpoints.get(ns))
      const list = structuredClone([...(entries.get(ns)?.values() ?? [])])
      return checkpoint ? { checkpoint, entries: list } : { entries: list }
    },
    async commit(checkpoint, list, expected, replaces = []) {
      const sameId = [...checkpoints.values()].filter((c) => c.id === checkpoint.id)
      const refused = conflict(checkpoint, expected, checkpoints.get(checkpoint.ns), sameId)
      if (refused) throw new ConflictError(refused)
      // Clone first, so a value that can't be cloned fails before anything is written
      const cloned = structuredClone(list)
      const map = entries.get(checkpoint.ns) ?? new Map<string, StoredEntry>()
      for (const e of cloned) map.set(`${e.block}:${e.logIndex}`, e)
      for (const ns of replaces) {
        checkpoints.delete(ns)
        entries.delete(ns)
      }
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
