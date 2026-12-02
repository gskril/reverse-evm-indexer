// One IndexedDB database: `checkpoints` keyed by ns (indexed by id), `entries` keyed by
// [ns, block, logIndex]. `ns` is id + version + FORMAT, so a bump starts a fresh namespace.
import type { Hex } from 'viem'

/** Opening an older database drops every store: all scans re-index. */
export const DB_VERSION = 2
export const FORMAT = 4

export interface StoredRange {
  readonly head: string
  /** `head + 1` until anything below the head is scanned. */
  readonly down: string
  readonly stopped?: boolean
}

export interface StoredCheckpoint {
  readonly ns: string
  readonly id: string
  readonly format: number
  readonly version: number
  readonly rpcKey: string
  readonly chainId?: number
  readonly chunkSize: string
  /** How many `eth_getLogs` requests the RPC took at once, last time. */
  readonly concurrency?: number
  readonly range?: StoredRange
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

export class ConflictError extends Error {
  override name = 'ConflictError'
}

export interface ScanStorage {
  /** Scans coordinate (one lock, one channel) only when their storages share a key. */
  readonly key: string
  listCheckpoints(id: string): Promise<StoredCheckpoint[]>
  getScan(ns: string): Promise<{ checkpoint?: StoredCheckpoint; entries: StoredEntry[] }>
  /**
   * All or nothing. Throws `ConflictError` if the stored checkpoint's `updatedAt` isn't
   * `expected`, or a newer version of the id exists. Deletes `replaces` in the same transaction.
   */
  commit(
    checkpoint: StoredCheckpoint,
    entries: readonly StoredEntry[],
    expected: number | undefined,
    replaces?: readonly string[],
  ): Promise<void>
  deleteNamespaces(namespaces: readonly string[]): Promise<void>
}

export const namespace = (id: string, version: number) => `${id}\u0000v${version}\u0000f${FORMAT}`

export const isNewerScan = (a: StoredCheckpoint, b: StoredCheckpoint) =>
  a.format !== b.format ? a.format > b.format : a.version > b.version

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

export function indexedDBStorage(name = 'reverse-evm-indexer'): ScanStorage {
  let connection: Promise<IDBDatabase> | undefined

  const db = () => {
    connection ??= new Promise<IDBDatabase>((resolve, reject) => {
      if (!globalThis.indexedDB) return reject(new Error('IndexedDB is not available in this environment'))
      const open = indexedDB.open(name, DB_VERSION)
      open.onupgradeneeded = () => {
        const d = open.result
        for (const store of Array.from(d.objectStoreNames)) d.deleteObjectStore(store)
        d.createObjectStore(CHECKPOINTS, { keyPath: 'ns' }).createIndex('id', 'id')
        d.createObjectStore(ENTRIES, { keyPath: ['ns', 'block', 'logIndex'] })
      }
      open.onsuccess = () => {
        const d = open.result
        const opened = connection
        const forget = () => {
          if (connection === opened) connection = undefined
        }
        // Lets a newer library version upgrade the database; reopens on next use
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

  const getCheckpoint = (store: IDBObjectStore, ns: string) =>
    req(store.get(ns) as IDBRequest<StoredCheckpoint | undefined>)
  const listCheckpoints = (store: IDBObjectStore, id: string) =>
    req(store.index('id').getAll(id) as IDBRequest<StoredCheckpoint[]>)

  return {
    key: `indexeddb:${name}`,
    async listCheckpoints(id) {
      return listCheckpoints((await db()).transaction(CHECKPOINTS).objectStore(CHECKPOINTS), id)
    },
    async getScan(ns) {
      const tx = (await db()).transaction([CHECKPOINTS, ENTRIES])
      const [checkpoint, entries] = await Promise.all([
        getCheckpoint(tx.objectStore(CHECKPOINTS), ns),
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
          getCheckpoint(checkpoints, checkpoint.ns),
          listCheckpoints(checkpoints, checkpoint.id),
        ])
        refused = conflict(checkpoint, expected, current, sameId)
        if (refused) {
          tx.abort()
        } else {
          const store = tx.objectStore(ENTRIES)
          for (const ns of replaces) {
            checkpoints.delete(ns)
            store.delete(nsRange(ns))
          }
          // put() throws synchronously for a value that can't be cloned
          for (const e of entries) store.put(e)
          checkpoints.put(checkpoint)
        }
      } catch (e) {
        try {
          tx.abort()
        } catch {}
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

export function memoryStorage(): ScanStorage {
  const checkpoints = new Map<string, StoredCheckpoint>()
  const entries = new Map<string, Map<string, StoredEntry>>()
  const remove = (namespaces: readonly string[]) => {
    for (const ns of namespaces) {
      checkpoints.delete(ns)
      entries.delete(ns)
    }
  }
  return {
    key: `memory:${Math.random().toString(36).slice(2)}`,
    listCheckpoints: async (id) => structuredClone([...checkpoints.values()].filter((c) => c.id === id)),
    async getScan(ns) {
      const checkpoint = structuredClone(checkpoints.get(ns))
      const list = structuredClone([...(entries.get(ns)?.values() ?? [])])
      return checkpoint ? { checkpoint, entries: list } : { entries: list }
    },
    async commit(checkpoint, list, expected, replaces = []) {
      const sameId = [...checkpoints.values()].filter((c) => c.id === checkpoint.id)
      const refused = conflict(checkpoint, expected, checkpoints.get(checkpoint.ns), sameId)
      if (refused) throw new ConflictError(refused)
      const cloned = structuredClone(list)
      const map = entries.get(checkpoint.ns) ?? new Map<string, StoredEntry>()
      for (const e of cloned) map.set(`${e.block}:${e.logIndex}`, e)
      remove(replaces)
      entries.set(checkpoint.ns, map)
      checkpoints.set(checkpoint.ns, structuredClone(checkpoint))
    },
    deleteNamespaces: async (namespaces) => remove(namespaces),
  }
}
