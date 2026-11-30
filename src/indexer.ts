// The reverse scan. Each run:
//
//   1. Forward: from the stored finalized head up to the new finalized block, saving each chunk.
//   2. Tip: the blocks above the finalized one, re-fetched in full every run and never saved,
//      so a reorg needs no bookkeeping.
//   3. Backward: from below what's stored down to the floor (or until `stopWhen` matches),
//      saving each chunk, so the newest entries show first and a scan can stop anywhere.
//
// Only one scan of an id runs per origin at a time (Web Locks); other callers follow it over a
// BroadcastChannel and take over if it stops.
import type { AbiEvent, Address, Client, GetLogsParameters, GetLogsReturnType, Hex } from 'viem'
import { getBlock, getBlockNumber, getLogs } from 'viem/actions'

import { findBlockByTimestamp, findDeploymentBlock } from './blocks'
import { classifyLogError, errorInfo, isAbort, rangeHint, shortMessage } from './errors'
import { type StoredCheckpoint, type StoredEntry, Store, namespace } from './storage'

/** Where the backward scan stops. */
export type Floor =
  | bigint
  | number
  /** The first block at or after this time (seconds, or a Date). Resolved once, then stored. */
  | { readonly timestamp: bigint | number | Date }
  /** The block this contract was deployed in. Needs an RPC that serves old state. Resolved once. */
  | { readonly deployment: Address }
  /** Anything else. Resolved once per version: bump `version` to resolve it again. */
  | ((ctx: { readonly client: Client; readonly latest: bigint }) => Promise<bigint>)

export type IndexedLog<TEvent extends AbiEvent | undefined> = GetLogsReturnType<TEvent>[number]

export interface Entry<T> {
  readonly blockNumber: bigint
  readonly logIndex: number
  readonly transactionHash: Hex
  readonly blockHash?: Hex
  /** Unix seconds. Set when the RPC includes it in logs, or with `timestamps: true`. */
  readonly timestamp?: bigint
  readonly value: T
}

export type ScanStatus =
  /** Nothing stored yet and nothing fetched. */
  | 'idle'
  /** Read back from storage, before anything is fetched. */
  | 'saved'
  | 'scanning'
  /** Another tab or worker is scanning this id; these are its updates. */
  | 'following'
  | 'done'
  | 'error'
  | 'aborted'

export interface Snapshot<T> {
  readonly status: ScanStatus
  readonly error?: string
  /** Newest first, including the unsaved tip window. */
  readonly entries: readonly Entry<T>[]
  readonly floor?: bigint
  readonly latestBlock?: bigint
  /** Every block from `scannedDownTo` to `finalizedHead` is stored. */
  readonly finalizedHead?: bigint
  readonly scannedDownTo?: bigint
  /** The scan reached the floor, or `stopWhen` matched. */
  readonly complete: boolean
  /** The share of blocks from the floor to the finalized head that are scanned, 0 to 1. */
  readonly progress: number
}

export interface ReverseIndexerOptions<TEvent extends AbiEvent | undefined, T> {
  /** Names this scan in storage, e.g. `my-app:transfers:1:0xabc…`. Include the chain id. */
  readonly id: string
  /**
   * Bump when stored entries would come out differently: a new `map`, filter or event. A new
   * version re-indexes from scratch, and the old version's data is deleted once it's done.
   */
  readonly version?: string | number
  readonly client: Client
  /** Keys the learned chunk size. Defaults to the client's transport URL. */
  readonly rpcUrl?: string
  readonly address?: Address | readonly Address[]
  readonly event?: TEvent
  readonly args?: GetLogsParameters<TEvent>['args']
  readonly strict?: boolean
  readonly floor: Floor
  /**
   * Turns a log into what's stored; `undefined` skips it. The result must survive
   * `structuredClone` (bigints are fine, functions and class instances aren't). Defaults to
   * storing the log itself.
   */
  readonly map?: (log: IndexedLog<TEvent>) => T | undefined | Promise<T | undefined>
  /** Ends the backward scan early, e.g. at a contract's creation event. */
  readonly stopWhen?: (entry: Entry<T>) => boolean
  /** Read each block's timestamp when the RPC doesn't put it in logs. One request per block. */
  readonly timestamps?: boolean
  /** Without a `finalized` tag, stay this far behind the tip. Default 96. */
  readonly fallbackDepth?: bigint
  /** First eth_getLogs range tried. Range errors shrink it tenfold, or to the RPC's hint. Default 1,000,000. */
  readonly initialChunkSize?: bigint
  /** Attempts for a call that fails with a temporary error, about a minute in all. Default 8. */
  readonly retries?: number
  /** IndexedDB database name. Default `reverse-evm-indexer`. */
  readonly dbName?: string
  /** Defaults to `globalThis.indexedDB`. */
  readonly indexedDB?: IDBFactory
  /** Defaults to `navigator.locks`. `null` turns cross-tab exclusion off. */
  readonly locks?: LockManager | null
}

export interface RunOptions<T> {
  readonly signal?: AbortSignal
  readonly onProgress?: (snapshot: Snapshot<T>) => void
}

class ScanError extends Error {}

const DEFAULT_DB = 'reverse-evm-indexer'
const FINAL: ReadonlySet<ScanStatus> = new Set(['done', 'error'])

const sleep = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/** FNV-1a, so the RPC URL (which may hold an API key) isn't stored as is. */
const hashKey = (s: string) => {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0
  return h.toString(16)
}

const big = (s: string | undefined) => (s === undefined ? undefined : BigInt(s))

const toStored = <T>(ns: string, e: Entry<T>): StoredEntry => ({
  ns,
  block: Number(e.blockNumber),
  logIndex: e.logIndex,
  transactionHash: e.transactionHash,
  ...(e.blockHash ? { blockHash: e.blockHash } : {}),
  ...(e.timestamp !== undefined ? { timestamp: e.timestamp } : {}),
  value: e.value,
})

const fromStored = <T>(e: StoredEntry): Entry<T> => ({
  blockNumber: BigInt(e.block),
  logIndex: e.logIndex,
  transactionHash: e.transactionHash,
  ...(e.blockHash ? { blockHash: e.blockHash } : {}),
  ...(e.timestamp !== undefined ? { timestamp: e.timestamp } : {}),
  value: e.value as T,
})

const byNewest = <T>(a: Entry<T>, b: Entry<T>) =>
  a.blockNumber === b.blockNumber
    ? b.logIndex - a.logIndex
    : a.blockNumber < b.blockNumber
      ? 1
      : -1

function floorSource(floor: Floor): string {
  if (typeof floor === 'bigint' || typeof floor === 'number') return `n:${floor}`
  if (typeof floor === 'function') return 'f'
  if ('deployment' in floor) return `d:${floor.deployment.toLowerCase()}`
  const t = floor.timestamp
  return `t:${t instanceof Date ? Math.floor(t.getTime() / 1000) : t}`
}

export class ReverseIndexer<TEvent extends AbiEvent | undefined = undefined, T = IndexedLog<TEvent>> {
  readonly ns: string
  private readonly lockName: string
  private readonly dbName: string

  constructor(private readonly opts: ReverseIndexerOptions<TEvent, T>) {
    this.ns = namespace(opts.id, String(opts.version ?? 1))
    this.dbName = opts.dbName ?? DEFAULT_DB
    this.lockName = `reverse-evm-indexer:${this.dbName}:${this.ns}`
  }

  private get locks(): LockManager | undefined {
    if (this.opts.locks === null) return undefined
    return this.opts.locks ?? globalThis.navigator?.locks
  }

  private open() {
    return Store.open(this.dbName, this.opts.indexedDB)
  }

  /** What's stored, without fetching anything. */
  async read(): Promise<Snapshot<T>> {
    const store = await this.open()
    try {
      const cp = await store.checkpoint(this.ns)
      if (!cp?.finalizedHead) return this.snapshot('idle', cp, [], [])
      const entries = (await store.entries(this.ns)).map((e) => fromStored<T>(e)).reverse()
      return this.snapshot('saved', cp, entries, [])
    } finally {
      store.close()
    }
  }

  /**
   * Scans, or follows the scan another tab or worker is running and takes over if it stops.
   * Resolves with the final snapshot; doesn't reject for RPC failures (status `error`) or an
   * abort (status `aborted`).
   */
  async run({ signal, onProgress }: RunOptions<T> = {}): Promise<Snapshot<T>> {
    const channel =
      typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(this.lockName)
    const lead = async () => {
      const result = await this.scan(signal, (s) => {
        onProgress?.(s)
        channel?.postMessage(s)
      })
      channel?.postMessage(result)
      return result
    }
    try {
      const locks = this.locks
      if (!locks) return await lead()
      const started = Date.now()
      const led = await locks.request(this.lockName, { ifAvailable: true }, async (lock) =>
        lock ? { result: await lead() } : undefined,
      )
      if (led) return led.result
      return await this.follow(locks, channel, signal, onProgress, lead, started)
    } finally {
      channel?.close()
    }
  }

  /** Deletes every stored version of this id. Waits for a running scan of it to finish. */
  async reset({ signal }: { signal?: AbortSignal } = {}) {
    const wipe = async () => {
      const store = await this.open()
      try {
        await store.deleteNamespaces(await store.otherNamespaces(this.opts.id))
      } finally {
        store.close()
      }
    }
    const locks = this.locks
    if (!locks) return wipe()
    await locks.request(this.lockName, signal ? { signal } : {}, wipe)
  }

  private async follow(
    locks: LockManager,
    channel: BroadcastChannel | undefined,
    signal: AbortSignal | undefined,
    onProgress: RunOptions<T>['onProgress'],
    lead: () => Promise<Snapshot<T>>,
    started: number,
  ): Promise<Snapshot<T>> {
    let last = await this.read()
    onProgress?.({ ...last, status: 'following' })
    return new Promise<Snapshot<T>>((resolve, reject) => {
      const waiting = new AbortController()
      let settled = false
      const finish = (s: Snapshot<T>) => {
        if (settled) return
        settled = true
        waiting.abort()
        signal?.removeEventListener('abort', onAbort)
        if (channel) channel.onmessage = null
        resolve(s)
      }
      const onAbort = () => finish({ ...last, status: 'aborted' })
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      if (channel)
        channel.onmessage = ({ data }: MessageEvent<Snapshot<T>>) => {
          last = data
          // The leader's own abort isn't the end: this caller takes over when the lock frees up
          if (FINAL.has(data.status)) finish(data)
          else if (data.status !== 'aborted') onProgress?.({ ...data, status: 'following' })
        }
      locks
        .request(this.lockName, { signal: waiting.signal }, async () => {
          if (settled) return
          // The lock can free up before the leader's last message lands. If the leader finished
          // (it records that), give the message a moment, then fall back to what it stored.
          const store = await this.open()
          const cp = await store.checkpoint(this.ns).finally(() => store.close())
          if (cp?.lastRun && cp.lastRun.at >= started) {
            await sleep(100, undefined)
            if (settled) return
            const saved = await this.read()
            const { status, error } = cp.lastRun
            return finish({ ...saved, status, ...(error ? { error } : {}) })
          }
          if (channel) channel.onmessage = null
          finish(await lead())
        })
        .catch((e: unknown) => {
          if (!settled) reject(e)
        })
    })
  }

  private snapshot(
    status: ScanStatus,
    cp: StoredCheckpoint | undefined,
    stored: readonly Entry<T>[],
    tip: readonly Entry<T>[],
    extra: { error?: string; latest?: bigint; tipStopped?: boolean } = {},
  ): Snapshot<T> {
    const floor = big(cp?.floor)
    const head = big(cp?.finalizedHead)
    const down = big(cp?.scannedDownTo)
    const complete =
      !!cp?.stopped ||
      !!extra.tipStopped ||
      (floor !== undefined && down !== undefined && down <= floor)
    let progress = 0
    if (complete) progress = 1
    else if (head !== undefined && down !== undefined && floor !== undefined && head >= floor) {
      progress = Number(head - down + 1n) / Number(head - floor + 1n)
      progress = Math.min(1, Math.max(0, progress))
    }
    return {
      status,
      ...(extra.error ? { error: extra.error } : {}),
      entries: tip.length ? [...tip, ...stored] : stored,
      ...(floor !== undefined ? { floor } : {}),
      ...(extra.latest !== undefined ? { latestBlock: extra.latest } : {}),
      ...(head !== undefined ? { finalizedHead: head } : {}),
      ...(down !== undefined ? { scannedDownTo: down } : {}),
      complete,
      progress,
    }
  }

  private async scan(
    signal: AbortSignal | undefined,
    report: (s: Snapshot<T>) => void,
  ): Promise<Snapshot<T>> {
    const o = this.opts
    const { client, ns } = { client: o.client, ns: this.ns }
    const initialChunk = o.initialChunkSize ?? 1_000_000n
    const transport = client.transport as { url?: string; key?: string }
    const rpcKey = hashKey(o.rpcUrl ?? transport.url ?? transport.key ?? 'default')
    const attempts = o.retries ?? 8

    const store = await this.open()
    let cp: StoredCheckpoint = (await store.checkpoint(ns)) ?? {
      ns,
      id: o.id,
      version: String(o.version ?? 1),
      rpcKey,
      chunkSize: initialChunk.toString(),
      updatedAt: Date.now(),
    }
    if (cp.rpcKey !== rpcKey) cp = { ...cp, rpcKey, chunkSize: initialChunk.toString() }
    let stored: Entry<T>[] = (await store.entries(ns)).map((e) => fromStored<T>(e)).reverse()
    let tip: Entry<T>[] = []
    let latest: bigint | undefined
    let tipStopped = false
    const snap = (status: ScanStatus, error?: string) =>
      this.snapshot(status, cp, stored, tip, {
        ...(error ? { error } : {}),
        ...(latest !== undefined ? { latest } : {}),
        tipStopped,
      })

    /** Public RPCs fail now and then: temporary errors wait 1 s, 2 s, 4 s, then 8 s each. */
    const retry = async <A>(fn: () => Promise<A>, times = attempts): Promise<A> => {
      for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted()
        try {
          return await fn()
        } catch (e) {
          if (signal?.aborted) throw signal.reason
          if (attempt >= times || classifyLogError(errorInfo(e)) !== 'temporary') throw e
          await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000), signal)
        }
      }
    }

    const commit = async (next: StoredCheckpoint, entries: readonly Entry<T>[]) => {
      signal?.throwIfAborted()
      const stamped = { ...next, updatedAt: Date.now() }
      await store.commit(
        stamped,
        entries.map((e) => toStored(ns, e)),
      )
      cp = stamped
    }

    const timestamps = new Map<bigint, bigint>()
    const timestampOf = async (block: bigint) => {
      if (!timestamps.has(block)) {
        try {
          const b = await retry(() => getBlock(client, { blockNumber: block }), 3)
          timestamps.set(block, b.timestamp)
        } catch (e) {
          if (signal?.aborted) throw e
          // Left undated rather than failing the scan
        }
      }
      return timestamps.get(block)
    }

    /** Newest first. */
    const fetchEntries = async (fromBlock: bigint, toBlock: bigint): Promise<Entry<T>[]> => {
      const logs = await retry(
        () =>
          getLogs(client, {
            ...(o.address ? { address: o.address as Address | Address[] } : {}),
            ...(o.event ? { event: o.event as AbiEvent } : {}),
            ...(o.args ? { args: o.args as never } : {}),
            ...(o.strict !== undefined ? { strict: o.strict } : {}),
            fromBlock,
            toBlock,
          } as never) as Promise<IndexedLog<TEvent>[]>,
      )
      const out: Entry<T>[] = []
      for (const log of logs) {
        const l = log as IndexedLog<TEvent> & { blockTimestamp?: bigint | null }
        if (l.blockNumber == null || l.logIndex == null || !l.transactionHash) continue
        const value = o.map ? await o.map(log) : (log as unknown as T)
        if (value === undefined) continue
        const timestamp =
          l.blockTimestamp != null
            ? BigInt(l.blockTimestamp)
            : o.timestamps
              ? await timestampOf(l.blockNumber)
              : undefined
        out.push({
          blockNumber: l.blockNumber,
          logIndex: l.logIndex,
          transactionHash: l.transactionHash,
          ...(l.blockHash ? { blockHash: l.blockHash } : {}),
          ...(timestamp !== undefined ? { timestamp } : {}),
          value,
        })
      }
      return out.sort(byNewest)
    }

    const matches = (entries: readonly Entry<T>[]) =>
      o.stopWhen ? entries.some((e) => o.stopWhen!(e)) : false

    /** The next chunk size after a range error, or a ScanError when it can't shrink further. */
    const shrink = (size: bigint, span: bigint, e: unknown) => {
      if (span <= 1n)
        throw new ScanError(`Your RPC won't serve logs even one block at a time: ${shortMessage(e)}`)
      const hint = rangeHint(errorInfo(e).message)
      if (hint !== undefined && hint < span) return hint
      // Tenfold steps (1M, 100k, 10k…), skipping any that wouldn't shorten the range that failed
      let next = size
      while (next >= span && next > 1n) next /= 10n
      return next < 1n ? 1n : next
    }

    const failure = (e: unknown) => {
      const kind = classifyLogError(errorInfo(e))
      return new ScanError(
        kind === 'refused'
          ? `Your RPC doesn't serve historical logs: ${shortMessage(e)}`
          : `Your RPC kept failing: ${shortMessage(e)}`,
      )
    }

    /** Scans [lo, hi] in chunks going one way, saving after each. */
    const scanRange = async (direction: 'forward' | 'backward', lo: bigint, hi: bigint) => {
      while (lo <= hi) {
        if (direction === 'backward' && cp.stopped) return
        const size = BigInt(cp.chunkSize)
        const start = direction === 'backward' && hi - size + 1n > lo ? hi - size + 1n : lo
        const end = direction === 'forward' && lo + size - 1n < hi ? lo + size - 1n : hi
        let found: Entry<T>[]
        try {
          found = await fetchEntries(start, end)
        } catch (e) {
          if (signal?.aborted) throw e
          if (classifyLogError(errorInfo(e)) !== 'range') throw failure(e)
          cp = { ...cp, chunkSize: shrink(size, end - start + 1n, e).toString() }
          continue
        }
        const stopped = cp.stopped || matches(found)
        if (direction === 'forward') {
          await commit({ ...cp, finalizedHead: end.toString(), stopped }, found)
          stored = [...found, ...stored]
          lo = end + 1n
        } else {
          await commit({ ...cp, scannedDownTo: start.toString(), stopped }, found)
          stored = [...stored, ...found]
          hi = start - 1n
        }
        report(snap('scanning'))
      }
    }

    try {
      try {
        const [head, finalizedBlock] = await Promise.all([
          retry(() => getBlockNumber(client, { cacheTime: 0 })),
          // Not every RPC supports the tag, so this one isn't retried
          getBlock(client, { blockTag: 'finalized' }).catch(() => undefined),
        ])
        latest = head
        const depth = o.fallbackDepth ?? 96n
        const finalized = finalizedBlock?.number ?? (head > depth ? head - depth : 0n)

        // The floor, resolved once per source
        const source = floorSource(o.floor)
        if (cp.floor === undefined || cp.floorSource !== source) {
          const f = o.floor
          const floor =
            typeof f === 'bigint' || typeof f === 'number'
              ? BigInt(f)
              : await retry(() =>
                  typeof f === 'function'
                    ? f({ client, latest: head })
                    : 'deployment' in f
                      ? findDeploymentBlock(client, f.deployment, { latest: head })
                      : findBlockByTimestamp(client, f.timestamp, { latest: head }),
                )
          cp = { ...cp, floor: floor.toString(), floorSource: source }
        }

        // A first scan starts at the finalized block with nothing scanned yet
        const storedHead = cp.finalizedHead ?? finalized.toString()
        cp = {
          ...cp,
          finalizedHead: storedHead,
          scannedDownTo: cp.scannedDownTo ?? (BigInt(storedHead) + 1n).toString(),
        }
        report(snap('scanning'))

        // 1. Forward: from the stored head up to the new finalized block
        await scanRange('forward', BigInt(storedHead) + 1n, finalized)

        // 2. The tip window: re-fetched every run, never saved. A failure here shouldn't hide
        // the stored history, so it's skipped. (Behind a lagging RPC, it starts at our head.)
        const tipFrom = BigInt(cp.finalizedHead!) + 1n
        if (head >= tipFrom) {
          try {
            tip = await fetchEntries(tipFrom, head)
            tipStopped = matches(tip)
          } catch (e) {
            if (signal?.aborted) throw e
          }
          report(snap('scanning'))
        }

        // 3. Backward: from below what's stored down to the floor
        if (!tipStopped) await scanRange('backward', BigInt(cp.floor!), BigInt(cp.scannedDownTo!) - 1n)

        await commit({ ...cp, lastRun: { status: 'done', at: Date.now() } }, [])
        const result = snap('done')
        // A finished scan replaces older versions of it
        if (result.complete) await store.deleteNamespaces(await store.otherNamespaces(o.id, ns))
        return result
      } catch (e) {
        if (signal?.aborted || isAbort(e)) return snap('aborted')
        const error = e instanceof ScanError ? e.message : `Your RPC failed: ${shortMessage(e)}`
        // Keep what was learned (chunk size, floor) for next time, and how this run ended
        const at = Date.now()
        await store
          .commit({ ...cp, lastRun: { status: 'error', error, at }, updatedAt: at }, [])
          .catch(() => {})
        return snap('error', error)
      }
    } finally {
      store.close()
    }
  }
}

export function createReverseIndexer<
  const TEvent extends AbiEvent | undefined = undefined,
  T = IndexedLog<TEvent>,
>(opts: ReverseIndexerOptions<TEvent, T>): ReverseIndexer<TEvent, T> {
  return new ReverseIndexer(opts)
}
