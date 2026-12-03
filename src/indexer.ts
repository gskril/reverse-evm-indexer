// Each run: forward from the stored finalized head to the new finalized block, then the unsaved
// tip window, then backward to the floor. One scan per id at a time (Web Locks); other callers
// follow it over a BroadcastChannel and run once the lock frees.
import {
  type AbiEvent,
  type Address,
  type Client,
  type GetLogsParameters,
  type GetLogsReturnType,
  type Hex,
  type RpcLog,
  encodeEventTopics,
  formatLog,
  numberToHex,
  parseEventLogs,
} from 'viem'
import { getBlock, getBlockNumber, getChainId, getLogs } from 'viem/actions'

import { classifyLogError, errorInfo, isAbort, isTimeout, rangeHint, shortMessage } from './errors'
import {
  ConflictError,
  FORMAT,
  type ScanStorage,
  type StoredCheckpoint,
  type StoredEntry,
  type StoredRange,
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
  readonly timestamp?: bigint
  readonly value: T
}

export type ScanStatus = 'idle' | 'saved' | 'scanning' | 'following' | 'done' | 'error' | 'aborted'

export interface ScanState<T> {
  readonly entries: readonly Entry<T>[]
  readonly floor: bigint
  readonly latestBlock?: bigint
  readonly finalizedHead?: bigint
  readonly scannedDownTo?: bigint
  readonly complete: boolean
  readonly progress: number
}

export type Snapshot<T> = ScanState<T> &
  (
    | { readonly status: 'error'; readonly error: string }
    | { readonly status: Exclude<ScanStatus, 'error'>; readonly error?: undefined }
  )

export interface ReverseIndexerOptions<TEvent extends AbiEvent | undefined, T> {
  readonly id: string
  readonly version?: number
  readonly client?: Client
  readonly address?: Address | readonly Address[]
  readonly event?: TEvent
  readonly args?: GetLogsParameters<TEvent>['args']
  readonly strict?: boolean
  readonly floor: bigint | number
  readonly map?: (log: IndexedLog<TEvent>) => T | undefined | Promise<T | undefined>
  readonly stopWhen?: (entry: Entry<T>) => boolean
  readonly timestamps?: boolean
  readonly fallbackDepth?: bigint
  readonly initialChunkSize?: bigint
  /** `eth_getLogs` requests in flight when an RPC is first used. Default 4. */
  readonly concurrency?: number
  /** The most requests in flight. Default 8; 1 scans one chunk at a time. */
  readonly maxConcurrency?: number
  readonly retries?: number
  readonly storage?: ScanStorage
  readonly dbName?: string
  readonly locks?: LockManager
}

export interface RunOptions<T> {
  readonly client?: Client
  readonly signal?: AbortSignal
  readonly onProgress?: (snapshot: Snapshot<T>) => void
  readonly shouldRun?: () => boolean | Promise<boolean>
}

type Broadcast<T> = { readonly ns: string; readonly snapshot: Snapshot<T> }

type FollowPhase<T> =
  | { readonly kind: 'waiting'; readonly last?: Snapshot<T> }
  | { readonly kind: 'leading' }
  | { readonly kind: 'finished' }

class ScanError extends Error {}

/** Browsers hide why a fetch failed: say what it usually means. */
const rpcMessage = (e: unknown) => {
  const m = shortMessage(e)
  const { status } = errorInfo(e)
  if (/^\s*"?\s*<(!doctype|html)/i.test(m) || /unexpected token '?<|<!doctype|<html/i.test(errorInfo(e).message))
    return `HTTP ${status ?? 'error'}: the RPC answered with a web page instead of JSON (wrong URL, or it needs a key)`
  return /failed to fetch|networkerror|load failed/i.test(errorInfo(e).message)
    ? `${m} (the RPC is unreachable, or doesn't allow requests from this site)`
    : m
}

/** Monad mainnet and testnet. */
const MIP16_CHAINS = [143, 10143]

const NO_LOCKS = "This browser doesn't support Web Locks, which reverse-evm-indexer needs."
const CHANGED = 'This scan was changed or deleted elsewhere (another tab, or a reset), so this run stopped.'

const withStatus = <T>(s: Snapshot<T>, status: Exclude<ScanStatus, 'error'>): Snapshot<T> => {
  const { error: _error, status: _status, ...state } = s
  return { ...state, status }
}

/** Stops waiting for the caller's callback as soon as `signal` aborts, so it can't hold the lock. */
const abortable = <A>(fn: () => A | Promise<A>, signal?: AbortSignal) =>
  new Promise<A>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => reject(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', onAbort))
  })
const askUnlessAborted = (ask: () => boolean | Promise<boolean>, signal?: AbortSignal) =>
  abortable(ask, signal).catch((e: unknown) => {
    if (signal?.aborted) return false
    throw e
  })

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

// FNV-1a: RPC URLs often hold API keys, so only a hash is stored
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

const byNewest = <T>(a: Entry<T>, b: Entry<T>) =>
  a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber < b.blockNumber ? 1 : -1

function merge<T>(list: Entry<T>[], found: readonly Entry<T>[]): Entry<T>[] {
  if (found.length === 0) return list
  const fresh = new Set(found.map(keyOf))
  return [...found, ...list.filter((e) => !fresh.has(keyOf(e)))].sort(byNewest)
}

// Only the RPC's own words (viem's `details`) count: viem's messages quote the request, which
// contains "finalized"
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
  private readonly floor: bigint
  private readonly storage: ScanStorage
  private readonly lockName: string
  /** Block timestamps by block hash (by number when the RPC gives no hash), across runs. */
  private readonly timestamps = new Map<string, bigint>()
  /** Whether each RPC (by URL, else by client) answers eth_queryLogs: unknown until it's tried. */
  private readonly queryLogs = new Map<unknown, boolean>()

  constructor(private readonly opts: ReverseIndexerOptions<TEvent, T>) {
    this.version = opts.version ?? 1
    if (!Number.isSafeInteger(this.version) || this.version < 1)
      throw new Error('`version` must be a positive integer')
    this.ns = namespace(opts.id, this.version)
    const floor = BigInt(opts.floor)
    this.floor = floor < 0n ? 0n : floor
    this.storage = opts.storage ?? indexedDBStorage(opts.dbName)
    this.lockName = `reverse-evm-indexer:${JSON.stringify([this.storage.key, opts.id])}`
  }

  private get locks(): LockManager | undefined {
    return this.opts.locks ?? globalThis.navigator?.locks
  }

  async read(): Promise<Snapshot<T>> {
    const { checkpoint: cp, entries } = await this.storage.getScan(this.ns)
    if (!cp?.range) return this.snapshot('idle', cp, [])
    return this.snapshot('saved', cp, entries.map((e) => fromStored<T>(e)).sort(byNewest))
  }

  async run({ client, signal, onProgress, shouldRun }: RunOptions<T> = {}): Promise<Snapshot<T>> {
    const rpc = client ?? this.opts.client
    if (!rpc) throw new Error('No client: pass one to createReverseIndexer or to run()')
    const locks = this.locks
    if (!locks) return this.snapshot('error', undefined, [], { error: NO_LOCKS })
    const channel =
      typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel(this.lockName)
    const post = (snapshot: Snapshot<T>) =>
      channel?.postMessage({ ns: this.ns, snapshot } satisfies Broadcast<T>)
    const lead = async () => {
      if (shouldRun && !(await askUnlessAborted(shouldRun, signal))) {
        const saved = await this.read().catch(() => this.snapshot('idle', undefined, []))
        return withStatus(saved, 'aborted')
      }
      // Followers need progress, not every snapshot: each post copies every entry
      let posted = 0
      const result = await this.scan(rpc, signal, (s) => {
        onProgress?.(s)
        if (Date.now() - posted < 500) return
        posted = Date.now()
        post(s)
      })
      post(result)
      return result
    }
    try {
      const led = await locks.request(this.lockName, { ifAvailable: true }, async (lock) =>
        lock ? { result: await lead() } : undefined,
      )
      return led ? led.result : await this.follow(locks, channel, signal, onProgress, lead)
    } finally {
      channel?.close()
    }
  }

  async reset({ signal, when }: { signal?: AbortSignal; when?: () => boolean | Promise<boolean> } = {}) {
    const locks = this.locks
    if (!locks) throw new Error(NO_LOCKS)
    await locks.request(this.lockName, signal ? { signal } : {}, async () => {
      if (when && !(await askUnlessAborted(when, signal))) return
      const cps = await this.storage.listCheckpoints(this.opts.id)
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
      // A leading run's own scan handles the abort
      const onAbort = () => {
        if (phase.kind === 'waiting')
          finish(withStatus(phase.last ?? this.snapshot('idle', undefined, []), 'aborted'))
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })

      if (channel)
        channel.onmessage = ({ data }: MessageEvent<Broadcast<T>>) => {
          const s = data.snapshot
          if (phase.kind !== 'waiting' || data.ns !== this.ns || s.floor !== this.floor) return
          // A failed or aborted leader: run this one once the lock frees
          if (s.status === 'done') finish(s)
          else if (s.status !== 'error' && s.status !== 'aborted') show(s)
        }
      this.read().then(
        (s) => {
          if (phase.kind === 'waiting' && !phase.last) show(s)
        },
        () => {},
      )

      locks
        .request(this.lockName, { signal: waiting.signal }, async () => {
          if (phase.kind !== 'waiting') return undefined
          phase = { kind: 'leading' }
          return await lead()
        })
        .then(
          (result) => result && finish(result),
          (e: unknown) => settle(() => reject(e)),
        )
    })
  }

  private snapshot(
    status: ScanStatus,
    cp: StoredCheckpoint | undefined,
    all: readonly Entry<T>[],
    extra: { error?: string; latest?: bigint } = {},
  ): Snapshot<T> {
    const floor = this.floor
    const head = big(cp?.range?.head)
    const down = big(cp?.range?.down)
    const latest =
      head !== undefined && (extra.latest === undefined || head > extra.latest) ? head : extra.latest
    const complete = !!cp?.range?.stopped || (down !== undefined && down <= floor)
    let progress = complete ? 1 : 0
    if (!complete && head !== undefined && down !== undefined && head >= floor)
      progress = Math.min(1, Math.max(0, Number(head - down + 1n) / Number(head - floor + 1n)))
    const entries = all.some((e) => e.blockNumber < floor) ? all.filter((e) => e.blockNumber >= floor) : all
    const state: ScanState<T> = {
      entries,
      floor,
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
    rpc: Client,
    signal: AbortSignal | undefined,
    report: (s: Snapshot<T>) => void,
  ): Promise<Snapshot<T>> {
    const { opts: o, ns, storage, floor } = this
    // Its own requests, caches and batches, all cancelled by an abort
    const client = signal ? rpc.scope({ signal }) : rpc
    const initialChunk = o.initialChunkSize ?? 1_000_000n
    const transport = client.transport as { url?: string; key?: string }
    const rpcKey = hashKey(transport.url ?? transport.key ?? 'default')

    let cp: StoredCheckpoint = {
      ns,
      id: o.id,
      format: FORMAT,
      version: this.version,
      rpcKey,
      chunkSize: initialChunk.toString(),
      updatedAt: 0,
    }
    let expected: number | undefined
    let stored: Entry<T>[] = []
    let tip: Entry<T>[] = []
    let latest: bigint | undefined
    const snap = (status: ScanStatus, error?: string) =>
      this.snapshot(status, cp, tip.length ? [...tip, ...stored] : stored, {
        ...(error ? { error } : {}),
        ...(latest !== undefined ? { latest } : {}),
      })
    const fail = (e: unknown, prefix: string) => {
      if (signal?.aborted || isAbort(e)) return snap('aborted')
      if (e instanceof ConflictError) return snap('error', CHANGED)
      return snap('error', e instanceof ScanError ? e.message : `${prefix}: ${rpcMessage(e)}`)
    }

    const commit = async (next: StoredCheckpoint, entries: readonly Entry<T>[], replaces?: string[]) => {
      signal?.throwIfAborted()
      const stamped = { ...next, updatedAt: Math.max(Date.now(), cp.updatedAt + 1) }
      try {
        await storage.commit(stamped, entries.map((e) => toStored(ns, e)), expected, replaces)
      } catch (e) {
        if (e instanceof ConflictError || signal?.aborted) throw e
        throw new ScanError(`Couldn't save the scan: ${shortMessage(e)}`)
      }
      cp = stamped
      expected = stamped.updatedAt
    }

    let all: StoredCheckpoint[]
    try {
      all = await storage.listCheckpoints(o.id)
      if (all.some((c) => isNewerScan(c, cp)))
        throw new ScanError('A newer version of this scan has replaced this one. Reload the page to use it.')
      const loaded = all.find((c) => c.ns === ns)
      if (loaded) {
        expected = loaded.updatedAt
        const { concurrency: _learned, ...forOtherRpc } = loaded
        cp = loaded.rpcKey === rpcKey ? loaded : { ...forOtherRpc, rpcKey, chunkSize: initialChunk.toString() }
        stored = (await storage.getScan(ns)).entries.map((e) => fromStored<T>(e)).sort(byNewest)
      }
    } catch (e) {
      return fail(e, "Couldn't read the saved scan")
    }

    const retry = async <A>(
      fn: () => Promise<A>,
      {
        times = o.retries ?? 8,
        retryable = (e: unknown) => classifyLogError(errorInfo(e)) === 'temporary',
        signal: stop = signal,
      }: { times?: number; retryable?: (e: unknown) => boolean; signal?: AbortSignal | undefined } = {},
    ): Promise<A> => {
      for (let attempt = 1; ; attempt++) {
        stop?.throwIfAborted()
        try {
          return await fn()
        } catch (e) {
          if (stop?.aborted) throw stop.reason
          if (attempt >= times || !retryable(e)) throw e
          await sleep(Math.min(1000 * 2 ** (attempt - 1), 8000), stop)
        }
      }
    }

    // Before anything is written: an RPC for another chain must not replace or extend a scan
    try {
      const chainId = await retry(() => getChainId(client))
      if (client.chain && client.chain.id !== chainId)
        throw new ScanError(`Your RPC is for chain ${chainId}, not ${client.chain.name} (${client.chain.id}).`)
      const other = all.find((c) => c.chainId !== undefined && c.chainId !== chainId)
      if (other)
        throw new ScanError(
          `Your RPC is for chain ${chainId}, but this scan was saved from chain ${other.chainId}. Use an RPC for chain ${other.chainId}, or reset the scan.`,
        )
      cp = { ...cp, chainId }
      // The new version replaces the old ones in the same transaction
      const older = all.filter((c) => c.ns !== ns).map((c) => c.ns)
      if (older.length) await commit(cp, [], older)
    } catch (e) {
      return fail(e, 'Your RPC failed')
    }


    const timestamps = this.timestamps
    if (timestamps.size > 100_000) timestamps.clear()
    const blockKey = (number: bigint, hash: Hex | null | undefined) => hash ?? `#${number}`
    // A few at a time; a block whose header can't be read fails its range rather than saving
    // entries without a timestamp
    const readTimestamps = async (blocks: Map<string, { number: bigint; hash?: Hex | undefined }>) => {
      const missing = [...blocks].filter(([key]) => !timestamps.has(key))
      for (let i = 0; i < missing.length; i += 8) {
        // Settled together, so a quick retry never has more than 8 in flight
        const batch = await Promise.allSettled(
          missing.slice(i, i + 8).map(async ([key, { number, hash }]) => {
            try {
              const b = await retry(() =>
                getBlock(client, hash ? { blockHash: hash } : { blockNumber: number }),
              )
              if (b?.timestamp == null) throw new Error('the block has no timestamp')
              timestamps.set(key, b.timestamp)
            } catch (e) {
              if (signal?.aborted) throw e
              throw new ScanError(`Couldn't read the timestamp of block ${number}: ${rpcMessage(e)}`)
            }
          }),
        )
        const failed = batch.find((r) => r.status === 'rejected')
        if (failed) throw failed.reason
      }
    }

    // Requests in flight: halved when the RPC pushes back (429s and other temporary errors), one
    // more after each run of that many successes. Timeouts shrink the range instead (below).
    const maxConcurrency = Math.max(1, Math.floor(o.maxConcurrency ?? 8))
    let concurrency = Math.min(maxConcurrency, Math.max(1, Math.floor(cp.concurrency ?? o.concurrency ?? 4)))
    // Requests sent before the last cut don't cut again: one burst of 429s halves once
    let epoch = 0
    let streak = 0
    const setConcurrency = (n: number) => {
      concurrency = n
      cp = { ...cp, concurrency: n }
    }
    const congested = (sentIn: number) => {
      if (sentIn !== epoch) return
      epoch++
      streak = 0
      if (concurrency > 1) setConcurrency(Math.ceil(concurrency / 2))
    }
    const succeeded = () => {
      if (concurrency >= maxConcurrency || ++streak < concurrency) return
      streak = 0
      setConcurrency(concurrency + 1)
    }

    const fetchLogs = (fromBlock: bigint, toBlock: bigint, stop: AbortSignal) => {
      const scoped = client.scope({ signal: stop })
      let sentIn = epoch
      return retry(
        () => {
          sentIn = epoch
          return getLogs(scoped, {
            ...(o.address ? { address: o.address as Address | Address[] } : {}),
            ...(o.event ? { event: o.event as AbiEvent } : {}),
            ...(o.args ? { args: o.args as never } : {}),
            ...(o.strict !== undefined ? { strict: o.strict } : {}),
            fromBlock,
            toBlock,
          } as never) as Promise<IndexedLog<TEvent>[]>
        },
        {
          signal: stop,
          // A range that times out is likely too large: shrink it instead
          retryable: (e) => {
            if (isTimeout(e) || isAbort(e) || classifyLogError(errorInfo(e)) !== 'temporary') return false
            congested(sentIn)
            return true
          },
        },
      )
    }

    // MIP-16's eth_queryLogs: the RPC picks each page's size and joins the block timestamps.
    // Only tried on Monad (mainnet, testnet) while MIP-16 is a draft. `null` means the RPC doesn't have it (or failed), so the caller uses eth_getLogs instead
    const queryKey = transport.url ?? rpc
    const topics = o.event
      ? encodeEventTopics({ abi: [o.event], eventName: o.event.name, args: o.args } as never)
      : []
    const queryLogs = async (direction: 'forward' | 'backward', lo: bigint, hi: bigint) => {
      const backward = direction === 'backward'
      const known = this.queryLogs.get(queryKey) === true
      try {
        const res = (await retry(
          () =>
            client.request(
              {
                method: 'eth_queryLogs',
                params: [
                  {
                    order: backward ? 'desc' : 'asc',
                    fromBlock: numberToHex(backward ? hi : lo),
                    toBlock: numberToHex(backward ? lo : hi),
                    ...(o.address || topics.length
                      ? { filter: { ...(o.address ? { address: o.address } : {}), ...(topics.length ? { topics } : {}) } }
                      : {}),
                    fields: {
                      logs: ['address', 'blockHash', 'blockNumber', 'transactionHash', 'transactionIndex', 'logIndex', 'topics', 'data'],
                      blocks: ['number', 'timestamp'],
                    },
                  },
                ],
              } as never,
              { retryCount: 0 },
            ),
          {
            // One try until it has worked: an RPC without it may time out or rate-limit instead of refusing
            ...(known ? {} : { times: 1 }),
            retryable: (e) => {
              const { timeout, status, code } = errorInfo(e)
              return !!timeout || status === 429 || code === 429
            },
          },
        )) as { data?: { logs?: RpcLog[]; blocks?: { number: Hex; timestamp: Hex }[] }; cursorBlock?: { number?: Hex } }
        const cursor = BigInt(res.cursorBlock?.number ?? -1)
        const start = backward ? cursor : lo
        const end = backward ? hi : cursor
        const rpcLogs = res.data?.logs
        if (
          !Array.isArray(rpcLogs) ||
          cursor < lo ||
          cursor > hi ||
          rpcLogs.some(
            (l) => !l.blockNumber || !l.logIndex || !l.transactionHash || BigInt(l.blockNumber) < start || BigInt(l.blockNumber) > end,
          )
        )
          throw new Error('malformed page')
        const times = new Map((res.data?.blocks ?? []).map((b) => [BigInt(b.number), b.timestamp]))
        const formatted = rpcLogs.map((l) =>
          formatLog({ ...l, removed: false, blockTimestamp: times.get(BigInt(l.blockNumber!)) }),
        )
        const logs = (
          o.event
            ? parseEventLogs({ abi: [o.event], args: o.args as never, logs: formatted, strict: o.strict ?? false })
            : formatted
        ) as IndexedLog<TEvent>[]
        this.queryLogs.set(queryKey, true)
        return { logs, start, end }
      } catch (e) {
        if (signal?.aborted) throw e
        // Gone for good on "method not found", or on any first failure except a rate limit or a
        // range the RPC hasn't indexed yet; any other failure only sends the rest of this pass to eth_getLogs
        const { code, status } = errorInfo(e)
        if (code === -32601 || code === -32004 || (!known && code !== -32001 && code !== 429 && status !== 429))
          this.queryLogs.set(queryKey, false)
        return null
      }
    }

    const toEntries = async (logs: IndexedLog<TEvent>[], fromBlock: bigint, toBlock: bigint) => {
      const out: Entry<T>[] = []
      const seen = new Set<string>()
      const needed = new Map<string, { number: bigint; hash?: Hex | undefined }>()
      for (const log of logs) {
        const l = log as IndexedLog<TEvent> & { blockTimestamp?: bigint | null }
        if (l.blockNumber == null || l.logIndex == null || !l.transactionHash)
          throw new ScanError(
            "Your RPC returned a log without its block number, index or transaction hash, so this range wasn't saved.",
          )
        if (l.blockNumber < fromBlock || l.blockNumber > toBlock) continue
        const key = `${l.blockNumber}:${l.logIndex}`
        if (seen.has(key)) continue
        seen.add(key)
        const value = o.map ? await abortable(() => o.map!(log), signal) : (log as unknown as T)
        if (value === undefined) continue
        if (l.blockTimestamp == null && o.timestamps)
          needed.set(blockKey(l.blockNumber, l.blockHash), { number: l.blockNumber, hash: l.blockHash ?? undefined })
        out.push({
          blockNumber: l.blockNumber,
          logIndex: l.logIndex,
          transactionHash: l.transactionHash,
          ...(l.blockHash ? { blockHash: l.blockHash } : {}),
          ...(l.blockTimestamp != null ? { timestamp: BigInt(l.blockTimestamp) } : {}),
          value,
        })
      }
      await readTimestamps(needed)
      return out
        .map((e) => {
          const timestamp = e.timestamp ?? timestamps.get(blockKey(e.blockNumber, e.blockHash))
          return timestamp !== undefined ? { ...e, timestamp } : e
        })
        .sort(byNewest)
    }

    const read = (logs: IndexedLog<TEvent>[], start: bigint, end: bigint) =>
      toEntries(logs, start, end).catch((e: unknown) => {
        if (signal?.aborted || e instanceof ScanError) throw e
        throw new ScanError(`Couldn't read a log with map(): ${shortMessage(e)}`)
      })

    const matches = (entries: readonly Entry<T>[]) => !!o.stopWhen && entries.some((e) => o.stopWhen!(e))

    const shrink = (size: bigint, span: bigint, e: unknown) => {
      if (span <= 1n)
        throw new ScanError(`Your RPC won't serve logs even one block at a time: ${shortMessage(e)}`)
      const hint = isTimeout(e) ? undefined : rangeHint(errorInfo(e).message)
      if (hint !== undefined && hint < span) return hint
      let next = size
      while (next >= span && next > 1n) next /= 10n
      return next < 1n ? 1n : next
    }

    type Fetched = { readonly logs: IndexedLog<TEvent>[] } | { readonly error: unknown }
    interface Task {
      readonly start: bigint
      readonly end: bigint
      readonly size: bigint
      readonly stop: AbortController
      readonly result: Promise<Fetched>
    }

    // Up to `concurrency` ranges in flight, handled in order: each is saved only after the ones
    // before it, so the checkpoint never skips a range
    const chunks = async (
      direction: 'forward' | 'backward',
      lo: bigint,
      hi: bigint,
      onChunk: (start: bigint, end: bigint, found: Entry<T>[]) => Promise<boolean | void>,
    ) => {
      // A timeout may be a blip or an outage rather than a large range: it's retried once before
      // shrinking, and its smaller size is never saved and holds only for this pass
      let timeoutCap: bigint | undefined
      let timeouts = 0
      // eth_queryLogs pages one after another, each from the last one's cursor; a failure sends
      // the rest of this pass to eth_getLogs
      if (MIP16_CHAINS.includes(cp.chainId!) && this.queryLogs.get(queryKey) !== false)
        while (lo <= hi) {
          const page = await queryLogs(direction, lo, hi)
          if (!page) break
          if (await onChunk(page.start, page.end, await read(page.logs, page.start, page.end))) return
          if (direction === 'forward') lo = page.end + 1n
          else hi = page.start - 1n
        }

      const queue: Task[] = []
      // The edge of the next range to send: its end going backward, its start going forward
      let next = direction === 'backward' ? hi : lo
      const left = () => (direction === 'backward' ? next >= lo : next <= hi)

      const launch = (start: bigint, end: bigint, size: bigint): Task => {
        const stop = new AbortController()
        const signals = signal ? [signal, stop.signal] : [stop.signal]
        const result = fetchLogs(start, end, AbortSignal.any(signals)).then(
          (logs): Fetched => ({ logs }),
          (error: unknown): Fetched => ({ error }),
        )
        return { start, end, size, stop, result }
      }
      const fill = () => {
        while (queue.length < concurrency && left()) {
          const saved = BigInt(cp.chunkSize)
          const size = timeoutCap !== undefined && timeoutCap < saved ? timeoutCap : saved
          const start = direction === 'backward' ? (next - size + 1n > lo ? next - size + 1n : lo) : next
          const end = direction === 'forward' ? (next + size - 1n < hi ? next + size - 1n : hi) : next
          queue.push(launch(start, end, size))
          next = direction === 'backward' ? start - 1n : end + 1n
        }
      }
      const cancel = () => {
        for (const t of queue.splice(0)) t.stop.abort()
      }
      // The size changed: drop every range in flight and start again from the first one
      const restartAt = (t: Task) => {
        cancel()
        next = direction === 'backward' ? t.end : t.start
      }

      try {
        for (fill(); queue.length; fill()) {
          const task = queue[0]!
          const fetched = await task.result
          signal?.throwIfAborted()
          if ('error' in fetched) {
            const e = fetched.error
            const span = task.end - task.start + 1n
            if (isTimeout(e)) {
              if (++timeouts >= 2 && span > 1n) {
                timeoutCap = shrink(task.size, span, e)
                timeouts = 0
                restartAt(task)
              } else {
                if (span <= 1n) {
                  if (timeouts >= (o.retries ?? 8))
                    throw new ScanError(`Your RPC timed out even for one block: ${shortMessage(e)}`)
                  await sleep(Math.min(1000 * 2 ** (timeouts - 1), 8000), signal)
                }
                queue[0] = launch(task.start, task.end, task.size)
              }
              continue
            }
            const kind = classifyLogError(errorInfo(e))
            if (kind === 'refused')
              throw new ScanError(`Your RPC doesn't serve historical logs: ${shortMessage(e)}`)
            if (kind !== 'range') throw new ScanError(`Your RPC kept failing: ${rpcMessage(e)}`)
            cp = { ...cp, chunkSize: shrink(task.size, span, e).toString() }
            timeouts = 0
            restartAt(task)
            continue
          }
          queue.shift()
          timeouts = 0
          succeeded()
          if (await onChunk(task.start, task.end, await read(fetched.logs, task.start, task.end))) return
        }
      } finally {
        cancel()
      }
    }

    try {
      const head = await retry(() => getBlockNumber(client, { cacheTime: 0 }))
      latest = head
      const finalizedBlock = await retry(
        () =>
          getBlock(client, { blockTag: 'finalized' }).catch((e: unknown) => {
            if (tagUnsupported(e)) return undefined
            throw e
          }),
        {
          retryable: (e) => {
            const info = errorInfo(e)
            return classifyLogError(info) === 'temporary' || TEMPORARY.test(info.message)
          },
        },
      )
      if (finalizedBlock && finalizedBlock.number == null)
        throw new ScanError("Your RPC's finalized block has no number.")
      const depth = o.fallbackDepth ?? 96n
      const reported = finalizedBlock?.number ?? (head > depth ? head - depth : 0n)
      // Nodes behind a load balancer can disagree: never treat blocks above the head as final
      const finalized = reported > head ? head : reported

      // A range entirely below a raised floor is replaced by an empty one at the floor, so
      // lowering the floor again fetches the gap
      const empty = (top: bigint): StoredRange => ({ head: top.toString(), down: (top + 1n).toString() })
      const rebased = floor - 1n < finalized ? floor - 1n : finalized
      let range: StoredRange = !cp.range
        ? empty(finalized)
        : BigInt(cp.range.head) + 1n < floor && rebased > BigInt(cp.range.head)
          ? empty(rebased)
          : cp.range
      cp = { ...cp, range }
      const save = async (next: StoredRange, found: readonly Entry<T>[]) => {
        await commit({ ...cp, range: next }, found)
        range = next
        stored = merge(stored, found)
        report(snap('scanning'))
      }
      report(snap('scanning'))

      const from = BigInt(range.head) + 1n
      if (from <= finalized)
        await chunks('forward', from > floor ? from : floor, finalized, async (_, end, found) => {
          const stopped = !!range.stopped || matches(found)
          await save({ ...range, head: end.toString(), ...(stopped ? { stopped } : {}) }, found)
        })

      const tipFrom = BigInt(range.head) + 1n
      let tipStopped = false
      if (head >= tipFrom)
        await chunks('forward', tipFrom > floor ? tipFrom : floor, head, async (_, __, found) => {
          tip = [...found, ...tip]
          tipStopped ||= matches(found)
          report(snap('scanning'))
        })

      const top = BigInt(range.down) - 1n
      const needed = !range.stopped && !tipStopped && top >= floor
      if (needed && top > finalized)
        throw new ScanError(
          `Your RPC is behind: its finalized block is ${finalized}, but the saved scan continues from block ${top}. Try again later, or use another RPC.`,
        )
      if (needed)
        await chunks('backward', floor, top, async (start, _, found) => {
          const stopped = matches(found)
          await save({ ...range, down: start.toString(), ...(stopped ? { stopped } : {}) }, found)
          return stopped
        })

      await commit(cp, [])
      return snap('done')
    } catch (e) {
      // Keeps what was learned, like the chunk size
      if (!(e instanceof ConflictError)) await commit(cp, []).catch(() => {})
      return fail(e, 'Your RPC failed')
    }
  }
}

export function createReverseIndexer<
  const TEvent extends AbiEvent | undefined = undefined,
  T = IndexedLog<TEvent>,
>(opts: ReverseIndexerOptions<TEvent, T>): ReverseIndexer<TEvent, T> {
  return new ReverseIndexer(opts)
}
