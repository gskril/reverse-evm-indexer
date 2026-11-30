// The reverse scan. Each run:
//
//   1. Forward: from the stored finalized head up to the new finalized block, saving each chunk.
//   2. Tip: the blocks above the finalized one, re-fetched in full every run and never saved,
//      so a reorg needs no bookkeeping.
//   3. Backward: from below what's stored down to the floor (or until `stopWhen` matches),
//      saving each chunk, so the newest entries show first and a scan can stop anywhere.
//
// Only one scan of an id (any version) runs per origin at a time (Web Locks); other callers
// follow it over a BroadcastChannel, then run once the lock frees (a quick refresh if it
// finished, a takeover if it stopped).
import type { AbiEvent, Address, Client, GetLogsParameters, GetLogsReturnType, Hex } from 'viem'
import { getBlock, getBlockNumber, getLogs } from 'viem/actions'

import {
  type ErrorInfo,
  classifyLogError,
  errorInfo,
  isAbort,
  rangeHint,
  shortMessage,
} from './errors'
import {
  ConflictError,
  FORMAT,
  type ScanStorage,
  type StoredCheckpoint,
  type StoredRange,
  type StoredEntry,
  indexedDBStorage,
  isNewerScan,
  namespace,
} from './storage'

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

/** What a snapshot says about the scan, whatever its status. */
export interface ScanState<T> {
  /** Newest first, including the unsaved tip window when this run fetched it. */
  readonly entries: readonly Entry<T>[]
  readonly floor?: bigint
  /** The newest block the entries cover: read anything that must match them at this block. */
  readonly latestBlock?: bigint
  /** Every block from `scannedDownTo` to `finalizedHead` is stored. */
  readonly finalizedHead?: bigint
  readonly scannedDownTo?: bigint
  /** The stored scan reached the floor, or `stopWhen` matched a stored entry. */
  readonly complete: boolean
  /** The share of blocks from the floor to the finalized head that are scanned, 0 to 1. */
  readonly progress: number
}

/** `error` is set exactly when `status` is `'error'`. */
export type Snapshot<T> = ScanState<T> &
  (
    | { readonly status: 'error'; readonly error: string }
    | { readonly status: Exclude<ScanStatus, 'error'>; readonly error?: undefined }
  )

/** A snapshot under another (non-error) status, e.g. a leader's shown as `following`. */
const withStatus = <T>(s: Snapshot<T>, status: Exclude<ScanStatus, 'error'>): Snapshot<T> => {
  const { error: _error, status: _status, ...state } = s
  return { ...state, status }
}

/**
 * A run that found another tab or worker scanning:
 * - waiting: shows the other scan's progress (`last` is the latest);
 * - leading: got the lock and scans itself; the other scan's messages and this run's first read
 *   of storage no longer count, and an abort is left to its own scan;
 * - finished: resolved.
 */
type FollowPhase<T> =
  | { readonly kind: 'waiting'; readonly last?: Snapshot<T> }
  | { readonly kind: 'leading' }
  | { readonly kind: 'finished' }

export interface ReverseIndexerOptions<TEvent extends AbiEvent | undefined, T> {
  /** Names this scan in storage, e.g. `my-app:transfers:1:0xabc…`. Include the chain id. */
  readonly id: string
  /**
   * A positive integer. Bump it when stored entries would come out differently: a new `map`,
   * filter or event. A higher version deletes the lower ones and re-indexes from scratch; a tab
   * still running a lower version stops with an error.
   */
  readonly version?: number
  /** The RPC. Can also be given (or changed) per run. */
  readonly client?: Client
  readonly address?: Address | readonly Address[]
  readonly event?: TEvent
  readonly args?: GetLogsParameters<TEvent>['args']
  readonly strict?: boolean
  /**
   * The lowest block scanned. For a contract's deployment block, see `findDeploymentBlock`.
   * Changing it is fine: a lower floor scans further, a higher one hides what's below it.
   */
  readonly floor: bigint | number
  /**
   * Turns a log into what's stored; `undefined` skips it. The result must survive
   * `structuredClone` (bigints are fine, functions and class instances aren't). Defaults to
   * storing the log itself.
   */
  readonly map?: (log: IndexedLog<TEvent>) => T | undefined | Promise<T | undefined>
  /**
   * Nothing older than a matching entry is needed, e.g. a contract's creation event. A match in
   * a saved range ends the scan for good; a match in the tip window skips this run's backward
   * scan only.
   */
  readonly stopWhen?: (entry: Entry<T>) => boolean
  /** Read each block's timestamp when the RPC doesn't put it in logs. One request per block. */
  readonly timestamps?: boolean
  /**
   * Only for RPCs that don't support the `finalized` tag: treat blocks this far behind the tip
   * as final. Default 96 (about two Mainnet epochs). An assumption, not a guarantee.
   */
  readonly fallbackDepth?: bigint
  /** First eth_getLogs range tried. Range errors shrink it tenfold, or to the RPC's hint. Default 1,000,000. */
  readonly initialChunkSize?: bigint
  /** Attempts for a call that fails with a temporary error, about a minute in all. Default 8. */
  readonly retries?: number
  /** For tests: `memoryStorage()`. Default: IndexedDB. */
  readonly storage?: ScanStorage
  /** IndexedDB database name for the default storage. Default `reverse-evm-indexer`. */
  readonly dbName?: string
  /** Defaults to `navigator.locks`, which is required (every current browser has it). */
  readonly locks?: LockManager
}

export interface RunOptions<T> {
  /** Overrides the indexer's `client` for this run, e.g. after the user changes RPC. */
  readonly client?: Client
  readonly signal?: AbortSignal
  readonly onProgress?: (snapshot: Snapshot<T>) => void
  /**
   * Asked whenever this run gets the lock and is about to scan, including after following
   * another tab. Return false to end without fetching or saving anything (status `aborted`),
   * e.g. when the user turned the feature off meanwhile.
   */
  readonly shouldRun?: () => boolean | Promise<boolean>
}

interface Broadcast<T> {
  readonly ns: string
  readonly snapshot: Snapshot<T>
}

class ScanError extends Error {}

const sleep = (ms: number, signal?: AbortSignal) =>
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

const keyOf = <T>(e: Entry<T>) => `${e.blockNumber}:${e.logIndex}`

/** `found` merged into `list`, newest first, one entry per log (a re-fetched block replaces). */
function merge<T>(list: readonly Entry<T>[], found: readonly Entry<T>[]): Entry<T>[] {
  if (found.length === 0) return list as Entry<T>[]
  const fresh = new Set(found.map(keyOf))
  return [...found, ...list.filter((e) => !fresh.has(keyOf(e)))].sort(byNewest)
}

const byNewest = <T>(a: Entry<T>, b: Entry<T>) =>
  a.blockNumber === b.blockNumber
    ? b.logIndex - a.logIndex
    : a.blockNumber < b.blockNumber
      ? 1
      : -1

/**
 * An RPC saying it doesn't know the `finalized` tag, as opposed to one failing for a moment.
 * Only the RPC's own error text counts (viem's `details`): viem's messages quote the request,
 * which contains "finalized". It must name the tag and say it's unknown, invalid or unsupported.
 * Anything else, including HTTP failures, is retried.
 */
const TAG = /finali[sz]ed|block tag|blocktag/i
const REJECTED = /unknown|invalid|unsupported|not supported|not implemented|unrecognized/i
const TEMPORARY = /temporar|rate.?limit|try again|timeout|timed out|busy|overload/i
function tagUnsupported(e: unknown): boolean {
  const info = errorInfo(e)
  if (info.status !== undefined || info.code === 429 || TEMPORARY.test(info.message)) return false
  for (let cur = e, i = 0; cur && i < 10; i++) {
    const details = (cur as { details?: unknown }).details
    if (typeof details === 'string' && TAG.test(details) && REJECTED.test(details)) return true
    cur = (cur as { cause?: unknown }).cause
  }
  return false
}

export class ReverseIndexer<TEvent extends AbiEvent | undefined = undefined, T = IndexedLog<TEvent>> {
  readonly ns: string
  readonly version: number
  private storageInstance: ScanStorage | undefined

  constructor(private readonly opts: ReverseIndexerOptions<TEvent, T>) {
    this.version = opts.version ?? 1
    if (!Number.isSafeInteger(this.version) || this.version < 1)
      throw new Error('`version` must be a positive integer')
    this.ns = namespace(opts.id, this.version)
  }

  private get floor() {
    const f = BigInt(this.opts.floor)
    return f < 0n ? 0n : f
  }

  /** The Web Lock and BroadcastChannel name: per id (every version) and per store. */
  private get lockName() {
    return `reverse-evm-indexer:${this.storage.key ?? 'custom'}:${this.opts.id}`
  }

  private get storage(): ScanStorage {
    this.storageInstance ??=
      this.opts.storage ??
      indexedDBStorage({ ...(this.opts.dbName ? { name: this.opts.dbName } : {}) })
    return this.storageInstance
  }

  private get locks(): LockManager {
    const locks = this.opts.locks ?? globalThis.navigator?.locks
    if (!locks) throw new Error('This browser doesn\'t support Web Locks, which reverse-evm-indexer needs.')
    return locks
  }

  /** What's stored, without fetching anything. */
  async read(): Promise<Snapshot<T>> {
    // One transaction, so a reset can't land between the checkpoint and its entries
    const { checkpoint: cp, entries: saved } = await this.storage.getScan(this.ns)
    // Judged against this caller's floor: a scan saved to another floor may not be complete for it
    const floor = { floor: this.floor }
    if (!cp?.range) return this.snapshot('idle', cp, [], [], floor)
    const entries = saved.map((e) => fromStored<T>(e))
    return this.snapshot('saved', cp, entries.sort(byNewest), [], floor)
  }

  /**
   * Scans, or follows the scan another tab or worker is running and takes over if it stops.
   * Resolves with the final snapshot; doesn't reject for RPC failures (status `error`) or an
   * abort (status `aborted`).
   */
  async run({ client, signal, onProgress, shouldRun }: RunOptions<T> = {}): Promise<Snapshot<T>> {
    const rpc = client ?? this.opts.client
    if (!rpc) throw new Error('No client: pass one to createReverseIndexer or to run()')
    const channel =
      typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(this.lockName)
    const post = (snapshot: Snapshot<T>) =>
      channel?.postMessage({ ns: this.ns, snapshot } satisfies Broadcast<T>)
    const lead = async () => {
      if (shouldRun && !(await shouldRun())) {
        const saved = await this.read().catch(() => this.snapshot('idle', undefined, [], []))
        return withStatus(saved, 'aborted')
      }
      const result = await this.scan(rpc, signal, (s) => {
        onProgress?.(s)
        post(s)
      })
      post(result)
      return result
    }
    try {
      let locks: LockManager
      try {
        locks = this.locks
      } catch (e) {
        return this.snapshot('error', undefined, [], [], { error: (e as Error).message })
      }
      const led = await locks.request(this.lockName, { ifAvailable: true }, async (lock) =>
        lock ? { result: await lead() } : undefined,
      )
      if (led) return led.result
      return await this.follow(locks, channel, signal, onProgress, lead)
    } finally {
      channel?.close()
    }
  }

  /**
   * Deletes every stored version of this id. Waits for a running scan of it to finish. `when`
   * is asked once the lock is held: false keeps everything (e.g. the feature was turned back
   * on meanwhile).
   */
  async reset({
    signal,
    when,
  }: { signal?: AbortSignal; when?: () => boolean | Promise<boolean> } = {}) {
    await this.locks.request(this.lockName, signal ? { signal } : {}, async () => {
      if (when && !(await when())) return
      const cps = await this.storage.listCheckpoints(this.opts.id)
      // Cancelled after getting the lock: still nothing deleted
      signal?.throwIfAborted()
      await this.storage.deleteNamespaces(cps.map((c) => c.ns))
    })
  }

  private follow(
    locks: LockManager,
    channel: BroadcastChannel | undefined,
    signal: AbortSignal | undefined,
    onProgress: RunOptions<T>['onProgress'],
    lead: () => Promise<Snapshot<T>>,
  ): Promise<Snapshot<T>> {
    return new Promise<Snapshot<T>>((resolve, reject) => {
      const waiting = new AbortController()
      let phase: FollowPhase<T> = { kind: 'waiting' }
      const settle = (done: () => void) => {
        if (phase.kind === 'finished') return
        phase = { kind: 'finished' }
        waiting.abort()
        signal?.removeEventListener('abort', onAbort)
        if (channel) channel.onmessage = null
        done()
      }
      const finish = (s: Snapshot<T>) => settle(() => resolve(s))
      const show = (s: Snapshot<T>) => {
        if (phase.kind !== 'waiting') return
        phase = { kind: 'waiting', last: s }
        onProgress?.(withStatus(s, 'following'))
      }
      // While leading, this run's scan sees the same signal and ends itself, lock released
      const onAbort = () => {
        if (phase.kind === 'waiting')
          finish(withStatus(phase.last ?? this.snapshot('idle', undefined, [], []), 'aborted'))
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })

      // Listen before anything is awaited, so no message is missed
      if (channel)
        channel.onmessage = ({ data }: MessageEvent<Broadcast<T>>) => {
          if (phase.kind !== 'waiting') return
          // Another version's scan holds the lock: wait for it, then run this one
          if (data.ns !== this.ns) return
          const s = data.snapshot
          // A leader scanning to another floor isn't this run's scan: run once the lock frees
          if (s.floor !== this.floor) return
          // Its success is this run's result. Its failure may be its RPC's: this run tries its
          // own once the lock frees, as it does when the leader is aborted.
          if (s.status === 'done') return finish(s)
          if (s.status === 'error' || s.status === 'aborted') return
          show(s)
        }
      this.read().then(
        (s) => {
          // Only until the leader's first message
          if (phase.kind === 'waiting' && !phase.last) show(s)
        },
        () => {},
      )

      locks
        .request(this.lockName, { signal: waiting.signal }, async () => {
          // The leader's last message can land after the lock frees. Then this run is a quick
          // refresh (what the leader saved isn't fetched again), not a duplicate scan.
          if (phase.kind !== 'waiting') return undefined
          phase = { kind: 'leading' }
          return await lead()
        })
        // Resolved once the lock is released, like a run that led from the start
        .then(
          (result) => result && finish(result),
          (e: unknown) => settle(() => reject(e)),
        )
    })
  }

  private snapshot(
    status: ScanStatus,
    cp: StoredCheckpoint | undefined,
    stored: readonly Entry<T>[],
    tip: readonly Entry<T>[],
    extra: { error?: string; latest?: bigint; floor?: bigint } = {},
  ): Snapshot<T> {
    const floor = extra.floor ?? big(cp?.floor)
    const head = big(cp?.range?.head)
    const down = big(cp?.range?.down)
    // The entries go up to the stored head even when the RPC's latest block is lower
    const latest =
      head !== undefined && (extra.latest === undefined || head > extra.latest) ? head : extra.latest
    const complete = !!cp?.range?.stopped || (floor !== undefined && down !== undefined && down <= floor)
    let progress = 0
    if (complete) progress = 1
    else if (head !== undefined && down !== undefined && floor !== undefined && head >= floor) {
      progress = Number(head - down + 1n) / Number(head - floor + 1n)
      progress = Math.min(1, Math.max(0, progress))
    }
    let entries = tip.length ? [...tip, ...stored] : stored
    // A raised floor hides what was stored below it
    if (floor !== undefined && entries.some((e) => e.blockNumber < floor))
      entries = entries.filter((e) => e.blockNumber >= floor)
    const state: ScanState<T> = {
      entries,
      ...(floor !== undefined ? { floor } : {}),
      ...(latest !== undefined ? { latestBlock: latest } : {}),
      ...(head !== undefined ? { finalizedHead: head } : {}),
      ...(down !== undefined ? { scannedDownTo: down } : {}),
      complete,
      progress,
    }
    return status === 'error'
      ? { ...state, status, error: extra.error ?? 'The scan failed.' }
      : { ...state, status }
  }

  private async scan(
    client: Client,
    signal: AbortSignal | undefined,
    report: (s: Snapshot<T>) => void,
  ): Promise<Snapshot<T>> {
    const o = this.opts
    const ns = this.ns
    const storage = this.storage
    const initialChunk = o.initialChunkSize ?? 1_000_000n
    const transport = client.transport as { url?: string; key?: string }
    const rpcKey = hashKey(transport.url ?? transport.key ?? 'default')
    const attempts = o.retries ?? 8

    let cp: StoredCheckpoint = {
      ns,
      id: o.id,
      format: FORMAT,
      version: this.version,
      rpcKey,
      chunkSize: initialChunk.toString(),
      updatedAt: 0,
    }
    /** The checkpoint as stored, for the commit's conflict check. */
    let expected: number | undefined
    let stored: Entry<T>[] = []
    let tip: Entry<T>[] = []
    let latest: bigint | undefined
    let floor: bigint | undefined
    const snap = (status: ScanStatus, error?: string) =>
      this.snapshot(status, cp, stored, tip, {
        ...(error ? { error } : {}),
        ...(latest !== undefined ? { latest } : {}),
        ...(floor !== undefined ? { floor } : {}),
      })

    const commit = async (
      next: StoredCheckpoint,
      entries: readonly Entry<T>[],
      replaces?: readonly string[],
    ) => {
      signal?.throwIfAborted()
      const stamped = { ...next, updatedAt: Math.max(Date.now(), cp.updatedAt + 1) }
      try {
        await storage.commit(
          stamped,
          entries.map((e) => toStored(ns, e)),
          expected,
          replaces,
        )
      } catch (e) {
        if (e instanceof ConflictError || signal?.aborted) throw e
        throw new ScanError(`Couldn't save the scan: ${shortMessage(e)}`)
      }
      cp = stamped
      expected = stamped.updatedAt
    }

    try {
      // A higher version of this id replaces this one: don't write under it
      const all = await storage.listCheckpoints(o.id)
      if (all.some((c) => isNewerScan(c, cp)))
        throw new ScanError(
          'A newer version of this scan has replaced this one. Reload the page to use it.',
        )
      const older = all.filter((c) => c.ns !== ns)
      const loaded = all.find((c) => c.ns === ns)
      if (loaded) {
        expected = loaded.updatedAt
        // A checkpoint in another layout (from an older build) is replaced, not resumed
        if (loaded.format === FORMAT && loaded.version === this.version) {
          cp = loaded
          stored = (await storage.getEntries(ns)).map((e) => fromStored<T>(e)).sort(byNewest)
        } else {
          await storage.deleteNamespaces([ns])
          expected = undefined
        }
      }
      if (cp.rpcKey !== rpcKey) cp = { ...cp, rpcKey, chunkSize: initialChunk.toString() }
      // One generation per id: this version's checkpoint replaces the lower versions in one
      // transaction, so a cancelled run leaves either both or neither
      if (older.length)
        await commit(
          cp,
          [],
          older.map((c) => c.ns),
        )
    } catch (e) {
      if (signal?.aborted || isAbort(e)) return snap('aborted')
      if (e instanceof ConflictError) return snap('error', 'This scan was changed elsewhere (another tab, or a reset), so this run stopped.')
      return snap(
        'error',
        e instanceof ScanError ? e.message : `Couldn't read the saved scan: ${shortMessage(e)}`,
      )
    }

    /** Public RPCs fail now and then: temporary errors wait 1 s, 2 s, 4 s, then 8 s each. */
    const retry = async <A>(
      fn: () => Promise<A>,
      opts: { times?: number; retryable?: (info: ErrorInfo) => boolean } = {},
    ): Promise<A> => {
      const times = opts.times ?? attempts
      const retryable = opts.retryable ?? ((info) => classifyLogError(info) === 'temporary')
      for (let attempt = 1; ; attempt++) {
        signal?.throwIfAborted()
        try {
          return await fn()
        } catch (e) {
          if (signal?.aborted) throw signal.reason
          if (attempt >= times || !retryable(errorInfo(e))) throw e
          await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000), signal)
        }
      }
    }

    const timestamps = new Map<bigint, bigint>()
    const timestampOf = async (block: bigint) => {
      if (!timestamps.has(block)) {
        try {
          const b = await retry(() => getBlock(client, { blockNumber: block }), { times: 3 })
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
      const seen = new Set<string>()
      for (const log of logs) {
        const l = log as IndexedLog<TEvent> & { blockTimestamp?: bigint | null }
        if (l.blockNumber == null || l.logIndex == null || !l.transactionHash) continue
        // Some RPCs return logs outside the range asked for; they're not ours to store
        if (l.blockNumber < fromBlock || l.blockNumber > toBlock) continue
        // Or the same log twice
        const key = `${l.blockNumber}:${l.logIndex}`
        if (seen.has(key)) continue
        seen.add(key)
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

    /** The chunk size after a range error over `span` blocks. */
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

    const failure = (e: unknown) =>
      new ScanError(
        classifyLogError(errorInfo(e)) === 'refused'
          ? `Your RPC doesn't serve historical logs: ${shortMessage(e)}`
          : `Your RPC kept failing: ${shortMessage(e)}`,
      )

    /**
     * Fetches [lo, hi] in chunks going one way, shrinking the chunk on range errors. `onChunk`
     * returns true to stop early.
     */
    const chunks = async (
      direction: 'forward' | 'backward',
      lo: bigint,
      hi: bigint,
      onChunk: (start: bigint, end: bigint, found: Entry<T>[]) => Promise<boolean | void>,
    ) => {
      while (lo <= hi) {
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
        if (await onChunk(start, end, found)) return
        if (direction === 'forward') lo = end + 1n
        else hi = start - 1n
      }
    }

    try {
      const head = await retry(() => getBlockNumber(client, { cacheTime: 0 }))
      latest = head
      // Retried like any call; an RPC that doesn't know the tag gives `undefined` at once
      const finalizedBlock = await retry(
        () =>
          getBlock(client, { blockTag: 'finalized' }).catch((e: unknown) => {
            if (tagUnsupported(e)) return undefined
            throw e
          }),
        {
          retryable: (info) =>
            classifyLogError(info) === 'temporary' || TEMPORARY.test(info.message),
        },
      )
      if (finalizedBlock && finalizedBlock.number == null)
        throw new ScanError("Your RPC's finalized block has no number.")
      const depth = o.fallbackDepth ?? 96n
      const finalized = finalizedBlock?.number ?? (head > depth ? head - depth : 0n)

      floor = this.floor
      if (cp.floor !== floor.toString()) cp = { ...cp, floor: floor.toString() }
      const lowest = floor

      // A first scan starts at the finalized block with nothing scanned yet. When everything
      // stored is below a raised floor, a new range starts at the floor: the blocks in between
      // aren't marked scanned, so lowering the floor again fetches them.
      // (Against an RPC behind the stored head, the range is kept until it catches up.) The new
      // range starts without a stopWhen match: one below it says nothing about the gap.
      const empty = (head: bigint): StoredRange => ({
        head: head.toString(),
        down: (head + 1n).toString(),
      })
      const rebased = lowest - 1n < finalized ? lowest - 1n : finalized
      let range: StoredRange = !cp.range
        ? empty(finalized)
        : BigInt(cp.range.head) + 1n < lowest && rebased > BigInt(cp.range.head)
          ? empty(rebased)
          : cp.range
      cp = { ...cp, range }
      /** Saves the range with what was found in it. */
      const save = async (next: StoredRange, found: readonly Entry<T>[]) => {
        await commit({ ...cp, range: next }, found)
        range = next
        stored = merge(stored, found)
        report(snap('scanning'))
      }
      report(snap('scanning'))

      // 1. Forward: from the stored head up to the new finalized block
      const storedHead = BigInt(range.head)
      if (storedHead < finalized) {
        const from = storedHead + 1n
        await chunks('forward', from > lowest ? from : lowest, finalized, async (_, end, found) => {
          const stopped = !!range.stopped || matches(found)
          await save({ ...range, head: end.toString(), ...(stopped ? { stopped } : {}) }, found)
        })
      }

      // 2. The tip window: re-fetched every run, never saved
      const tipFrom = BigInt(range.head) + 1n
      let tipStopped = false
      tip = []
      if (head >= tipFrom) {
        await chunks('forward', tipFrom > lowest ? tipFrom : lowest, head, async (_, __, found) => {
          tip = [...found, ...tip]
          tipStopped ||= matches(found)
          report(snap('scanning'))
        })
      }

      // 3. Backward: from below what's stored down to the floor
      const top = BigInt(range.down) - 1n
      const needed = !range.stopped && !tipStopped && top >= lowest
      if (needed && top > finalized)
        // The RPC is behind the saved scan: what it'd return for those blocks may be incomplete
        throw new ScanError(
          `Your RPC is behind: its finalized block is ${finalized}, but the saved scan continues from block ${top}. Try again later, or use another RPC.`,
        )
      if (needed)
        await chunks('backward', lowest, top, async (start, _, found) => {
          const stopped = matches(found)
          await save({ ...range, down: start.toString(), ...(stopped ? { stopped } : {}) }, found)
          return stopped
        })

      // Saves what this run learned (the chunk size, the floor) even if nothing else changed
      await commit(cp, [])
      return snap('done')
    } catch (e) {
      if (signal?.aborted || isAbort(e)) return snap('aborted')
      const error =
        e instanceof ScanError
          ? e.message
          : e instanceof ConflictError
            ? 'This scan was changed or deleted elsewhere (another tab, or a reset), so this run stopped.'
            : `Your RPC failed: ${shortMessage(e)}`
      // Keep what was learned (chunk size, floor) for next time
      if (!(e instanceof ConflictError)) await commit(cp, []).catch(() => {})
      return snap('error', error)
    }
  }
}

export function createReverseIndexer<
  const TEvent extends AbiEvent | undefined = undefined,
  T = IndexedLog<TEvent>,
>(opts: ReverseIndexerOptions<TEvent, T>): ReverseIndexer<TEvent, T> {
  return new ReverseIndexer(opts)
}
