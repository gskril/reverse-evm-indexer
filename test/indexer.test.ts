// What the browser e2e (test/e2e/run.ts) doesn't reach: RPC failures, finality, floors,
// versions, stopWhen and the races between tabs.
import 'fake-indexeddb/auto'

import { type Address, TimeoutError, getAddress } from 'viem'
import { describe, expect, it } from 'vitest'

import { type Entry, createReverseIndexer, findDeploymentBlock, memoryStorage } from '../src'
import { MockChain, timestampOf, transferEvent } from './mock-chain'

const TOKEN = getAddress('0x1111111111111111111111111111111111111111')
const ALICE = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
const BOB = getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')
const ALL = [25_000n, 15_000n, 1_500n, 150n]

let dbCounter = 0
const freshDb = () => `test-${++dbCounter}`
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Finalized is 10 behind the head, so the tip window is 29,991–30,000
function chain(head = 30_000n, o: Partial<ConstructorParameters<typeof MockChain>[0]> = {}) {
  const c = new MockChain({ head, ...o })
  for (const b of ALL) if (b <= head) c.addTransfer(b, TOKEN, BOB, ALICE, b)
  c.addTransfer(20_000n, TOKEN, ALICE, BOB, 1n)
  return c
}

function indexer(c: MockChain, o: Record<string, unknown> = {}) {
  return createReverseIndexer({
    id: 'test:transfers',
    client: c.client(),
    address: TOKEN,
    event: transferEvent,
    args: { to: ALICE },
    floor: 100n,
    map: (log) => ({ value: log.args.value! }) as unknown,
    dbName: freshDb(),
    initialChunkSize: 10_000n,
    ...o,
  })
}

const blocks = (entries: readonly Entry<unknown>[]) => entries.map((e) => e.blockNumber)
/** Each range's size, with repeats in a row (ranges sent at once) counted once. */
const sizes = (ranges: readonly [bigint, bigint][]) =>
  ranges.map(([a, b]) => b - a + 1n).filter((n, i, all) => i === 0 || all[i - 1] !== n)

describe('RPC failures', () => {
  it('shrinks the chunk tenfold, or to the hint, and remembers it per RPC', async () => {
    const c = chain(30_000n, { maxRange: 1_000n })
    const opts = { initialChunkSize: 1_000_000n, dbName: freshDb() }
    expect(blocks((await indexer(c, opts).run()).entries)).toEqual(ALL)
    // The tip (10 blocks), then 29,891 down to the floor, then 10k (several at once), then 1k
    const tried = c.ranges.map(([a, b]) => b - a + 1n)
    expect(sizes(c.ranges).slice(0, 3)).toEqual([10n, 29_891n, 10_000n])
    expect(tried.lastIndexOf(10_000n)).toBeLessThan(tried.indexOf(1_000n))
    expect(tried.slice(tried.indexOf(1_000n)).every((n) => n <= 1_000n)).toBe(true)

    c.head = 35_000n
    c.ranges = []
    await indexer(c, opts).run()
    expect(c.ranges[0]).toEqual([29_991n, 30_990n])

    c.head = 40_000n
    c.ranges = []
    await indexer(c, { ...opts, client: c.client('https://other') }).run()
    expect(c.ranges[0]).toEqual([34_991n, 39_990n])

    const hinted = chain(30_000n, { maxRange: 2_000n, rangeMessage: 'block range greater than {n} max' })
    await indexer(hinted, { initialChunkSize: 1_000_000n }).run()
    expect(sizes(hinted.ranges).slice(0, 3)).toEqual([10n, 29_891n, 2_000n])
  })

  it('reports a refusal, keeps what was saved, and resumes', async () => {
    const c = chain()
    const ix = indexer(c)
    const request = c.request.bind(c)
    let n = 0
    c.request = async (method, params) => {
      if (method === 'eth_getLogs' && ++n === 3) throw { code: -32000, message: 'missing trie node: state is pruned' }
      return request(method, params)
    }
    const failed = await ix.run()
    expect(failed.error).toMatch(/doesn't serve historical logs/)
    expect(blocks(failed.entries)).toEqual([25_000n])
    c.request = request
    expect(blocks((await ix.run()).entries)).toEqual(ALL)
  })

  it('retries temporary errors, including on the finalized tag', async () => {
    const c = chain()
    c.fail('eth_getLogs', { code: 429, message: 'Too many requests' })
    c.fail(
      'eth_getBlockByNumber',
      { status: 502, message: 'HTTP request failed. Request body: {"params":["finalized",false]}' },
      { code: -32000, message: 'Finalized block tag temporarily not supported while syncing' },
    )
    const r = await indexer(c, { retries: 3 }).run()
    expect(r.status).toBe('done')
    expect(r.finalizedHead).toBe(29_990n)
    expect(r.entries).toHaveLength(4)
  })

  it('falls back to the depth only when the RPC rejects the finalized tag', async () => {
    const c = chain()
    c.fail('eth_getBlockByNumber', { code: -32602, message: 'invalid block tag "finalized"' })
    const t0 = Date.now()
    expect((await indexer(c).run()).finalizedHead).toBe(30_000n - 96n)
    expect(Date.now() - t0).toBeLessThan(900)

    const other = chain()
    other.fail('eth_getBlockByNumber', { code: -32000, message: 'Requested API key is not supported' })
    const r = await indexer(other, { retries: 2 }).run()
    expect(r.status).toBe('error')
    expect(r.finalizedHead).toBeUndefined()
  })

  it("doesn't scan blocks a lagging RPC can't serve", async () => {
    const c = chain()
    const dbName = freshDb()
    c.fail('eth_getLogs', { code: -32601, message: 'method not found' })
    expect((await indexer(c, { dbName }).run()).finalizedHead).toBe(29_990n)
    const lagging = await indexer(c, { dbName, client: chain(25_000n).client('mock://behind') }).run()
    expect(lagging.error).toMatch(/behind/)
    expect(lagging.scannedDownTo).toBe(29_991n)
    expect(lagging.latestBlock).toBe(29_990n)
    expect(blocks((await indexer(c, { dbName }).run()).entries)).toEqual(ALL)

    // A log missing its index fails the range rather than saving a gap
    const broken = chain()
    const brokenDb = freshDb()
    const healthy = broken.request.bind(broken)
    broken.request = async (method, params, signal) => {
      const r = await healthy(method, params, signal)
      if (method !== 'eth_getLogs' || !Array.isArray(r) || !r.length) return r
      return r.map((l, i) => (i === 0 ? { ...l, logIndex: null } : l))
    }
    expect((await indexer(broken, { dbName: brokenDb }).run()).error).toMatch(/without its block number/)
    broken.request = healthy
    expect(blocks((await indexer(broken, { dbName: brokenDb }).run()).entries)).toEqual(ALL)

    // An RPC for another chain: against the client's chain, and against the saved scan's
    const base = { id: 8453, name: 'Base' }
    expect((await indexer(c, { client: Object.assign(c.client(), { chain: base }) }).run()).error).toMatch(
      /for chain 1, not Base/,
    )
    const chainRequest = c.request.bind(c)
    c.request = async (method, params, signal) =>
      method === 'eth_chainId' ? '0x2105' : chainRequest(method, params, signal)
    expect((await indexer(c, { dbName }).run()).error).toMatch(/saved from chain 1/)
    // Not even a new version replaces the saved one
    expect((await indexer(c, { dbName, version: 2 }).run()).error).toMatch(/saved from chain 1/)
    expect(blocks((await indexer(c, { dbName }).read()).entries)).toEqual(ALL)
    c.request = chainRequest

    // A finalized block above the head is capped at the head
    const ahead = chain()
    const aheadRequest = ahead.request.bind(ahead)
    ahead.request = async (method, params, signal) => {
      const r = (await aheadRequest(method, params, signal)) as { number?: string }
      if (method === 'eth_getBlockByNumber' && (params as unknown[])[0] === 'finalized')
        return { ...r, number: `0x${(30_008).toString(16)}` }
      return r
    }
    expect((await indexer(ahead).run()).finalizedHead).toBe(30_000n)
  })

  it('shrinks a range that times out, and reports a timeout elsewhere as an error', async () => {
    const c = chain()
    const request = c.request.bind(c)
    c.request = async (method, params, signal) => {
      const [f] = (params ?? []) as [{ fromBlock: string; toBlock: string }]
      if (method === 'eth_getLogs' && BigInt(f.toBlock) - BigInt(f.fromBlock) >= 1_000n)
        throw new TimeoutError({ body: {}, url: 'mock://rpc' })
      return request(method, params, signal)
    }
    const r = await indexer(c).run()
    expect(blocks(r.entries)).toEqual(ALL)
    expect(c.calls.eth_getLogs).toBeLessThan(40)

    const down = chain()
    let hangs = 1
    const downRequest = down.request.bind(down)
    down.request = async (method, params, signal) => {
      // The URL says "archive": still a timeout, retried rather than refused
      if (hangs-- > 0) throw new TimeoutError({ body: {}, url: 'https://archive.example' })
      return downRequest(method, params, signal)
    }
    expect((await indexer(down, { retries: 2 }).run()).status).toBe('done')
    hangs = Number.POSITIVE_INFINITY
    expect((await indexer(down, { retries: 1 }).run()).status).toBe('error')
  })

  it("doesn't keep a chunk size a timeout shrank, or count a timeout in map()", async () => {
    const c = chain()
    const dbName = freshDb()
    const request = c.request.bind(c)
    let timeouts = Number.POSITIVE_INFINITY
    c.request = async (method, params, signal) => {
      if (method === 'eth_getLogs' && timeouts-- > 0)
        throw new TimeoutError({ body: {}, url: 'mock://rpc/1000blocks' })
      return request(method, params, signal)
    }
    expect((await indexer(c, { dbName, retries: 2 }).run()).error).toMatch(/timed out even for one block/)
    // Every range hangs once: each retry at the same size succeeds, so nothing shrinks
    const hung = new Set<string>()
    c.request = async (method, params, signal) => {
      const [f] = (params ?? []) as [{ fromBlock: string; toBlock: string }]
      if (method === 'eth_getLogs' && !hung.has(`${f.fromBlock}-${f.toBlock}`)) {
        hung.add(`${f.fromBlock}-${f.toBlock}`)
        throw new TimeoutError({ body: {}, url: 'mock://rpc' })
      }
      return request(method, params, signal)
    }
    c.ranges = []
    expect((await indexer(c, { dbName }).run()).status).toBe('done')
    expect(c.ranges.filter(([from, to]) => to - from + 1n === 10_000n).length).toBeGreaterThan(1)
    timeouts = 0
    c.request = async (method, params, signal) => {
      if (method === 'eth_getLogs' && timeouts-- > 0)
        throw new TimeoutError({ body: {}, url: 'mock://rpc/1000blocks' })
      return request(method, params, signal)
    }
    const firstSize = async (o: Record<string, unknown> = {}) => {
      c.ranges = []
      c.head += 20_000n
      await indexer(c, { dbName, ...o }).run()
      const [from, to] = c.ranges[0]!
      return to - from + 1n
    }
    expect(await firstSize()).toBe(10_000n)
    let mapTimeouts = 1
    const map = (log: { args: { value?: bigint } }) => {
      if (mapTimeouts-- > 0) throw new TimeoutError({ body: {}, url: 'mock://rpc' })
      return { value: log.args.value }
    }
    c.addTransfer(c.head + 5_000n, TOKEN, BOB, ALICE, 1n)
    await expect(firstSize({ map })).resolves.toBe(10_000n)
    expect(mapTimeouts).toBe(0)
    expect(await firstSize()).toBe(10_000n)
  })

  it('an abort cancels the request in flight', async () => {
    const c = chain()
    c.delayMs = 10_000
    const ctrl = new AbortController()
    const t0 = Date.now()
    const run = indexer(c).run({ signal: ctrl.signal })
    setTimeout(() => ctrl.abort(), 50)
    expect((await run).status).toBe('aborted')
    expect(Date.now() - t0).toBeLessThan(1_000)

    // Nor does a map() that never settles hold the run
    const stuck = new AbortController()
    const mapping = indexer(chain(), { map: () => new Promise(() => {}) }).run({ signal: stuck.signal })
    setTimeout(() => stuck.abort(), 50)
    expect((await mapping).status).toBe('aborted')
  })

  it('counts a log the RPC returns twice once', async () => {
    const c = chain()
    c.logs.push({ ...c.logs[0]! })
    expect((await indexer(c).run()).entries).toHaveLength(4)
  })

  it('saves nothing of a chunk that fails to save', async () => {
    const ix = indexer(chain(), {
      initialChunkSize: 30_000n,
      map: (log: { args: { value?: bigint } }) =>
        log.args.value === 1_500n ? { bad: () => 1 } : { value: log.args.value },
    })
    expect((await ix.run()).status).toBe('error')
    const saved = await ix.read()
    expect(saved.entries).toEqual([])
    expect(saved.scannedDownTo).toBe(29_991n)
  })
})

describe('requests in flight', () => {
  it('sends several ranges at once, and saves them in order', async () => {
    const c = chain(100_000n)
    c.delayMs = 20
    c.addTransfer(60_000n, TOKEN, BOB, ALICE, 6n)
    const downs: bigint[] = []
    const r = await indexer(c, { initialChunkSize: 1_000n }).run({
      onProgress: (s) => s.scannedDownTo !== undefined && downs.push(s.scannedDownTo),
    })
    expect(blocks(r.entries)).toEqual([60_000n, ...ALL])
    expect(c.maxInFlight).toBe(8)
    // Each save moves the checkpoint down by one whole range: none is skipped
    for (let i = 1; i < downs.length; i++) expect(downs[i - 1]! - downs[i]!).toBeOneOf([0n, 1_000n, 891n])

    const one = chain(100_000n)
    one.delayMs = 5
    expect((await indexer(one, { initialChunkSize: 10_000n, maxConcurrency: 1 }).run()).status).toBe('done')
    expect(one.maxInFlight).toBe(1)
  })

  it('halves on rate limits, once per burst, and remembers it per RPC', async () => {
    const c = chain(100_000n)
    const storage = memoryStorage()
    const learned = async () => (await storage.listCheckpoints('test:transfers'))[0]?.concurrency
    const request = c.request.bind(c)
    // Refuses the first `n` ranges below the tip window (the first ones sent together)
    const burst = (n: number) => {
      let calls = 0
      c.request = async (method, params, signal) => {
        if (method === 'eth_getLogs' && ++calls > 1 && calls <= n + 1)
          throw { code: 429, message: 'Too many requests' }
        return request(method, params, signal)
      }
    }
    c.delayMs = 5
    const opts = { storage, initialChunkSize: 1_000n, maxConcurrency: 4, retries: 3 }

    // Four refused at once: one cut, from 4 to 2, then back up one at a time
    burst(4)
    const progress: number[] = []
    const r = await indexer(c, opts).run({ onProgress: () => progress.push(c.inFlight) })
    expect(r.status).toBe('done')
    expect(Math.min(...progress.slice(2, 6))).toBeLessThanOrEqual(2)
    expect(await learned()).toBe(4)

    // A run too short to grow back saves where it got to: 2 after the cut, then 3
    const short = chain(3_000n)
    const shortStorage = memoryStorage()
    const shortRequest = short.request.bind(short)
    let calls = 0
    short.request = async (method, params, signal) => {
      if (method === 'eth_getLogs' && ++calls > 1 && calls <= 4) throw { code: 429, message: 'Too many requests' }
      return shortRequest(method, params, signal)
    }
    short.delayMs = 5
    await indexer(short, { ...opts, storage: shortStorage }).run()
    expect((await shortStorage.listCheckpoints('test:transfers'))[0]?.concurrency).toBe(3)

    // Another RPC starts again from the default, 4: the next 4,000 blocks are 4 ranges at once
    short.request = shortRequest
    short.head = 7_000n
    short.maxInFlight = 0
    await indexer(short, { ...opts, storage: shortStorage, maxConcurrency: 8, client: short.client('mock://other') }).run()
    expect(short.maxInFlight).toBe(4)
  })

  it('cancels the ranges in flight when stopWhen matches', async () => {
    const c = chain(100_000n)
    c.delayMs = 20
    c.addTransfer(95_000n, TOKEN, BOB, ALICE, 1n)
    const r = await indexer(c, {
      initialChunkSize: 1_000n,
      stopWhen: (e: Entry<unknown>) => e.blockNumber === 95_000n,
    }).run()
    expect(blocks(r.entries)).toEqual([95_000n])
    expect(r.complete).toBe(true)
    expect(c.aborted).toBeGreaterThan(0)
    expect(c.inFlight).toBe(0)
  })
})

describe('options', () => {
  it('stopWhen ends the backward scan, but a match in the tip only skips this run', async () => {
    const c = chain()
    const stopWhen = (e: Entry<unknown>) => e.blockNumber === 15_000n
    const ix = indexer(c, { stopWhen })
    const r = await ix.run()
    expect(r.complete).toBe(true)
    expect(blocks(r.entries)).toEqual([25_000n, 15_000n])
    expect((await ix.read()).complete).toBe(true)

    const t = chain()
    t.addTransfer(29_995n, TOKEN, BOB, ALICE, 1n)
    const tip = await indexer(t, { stopWhen: (e: Entry<unknown>) => e.blockNumber === 29_995n }).run()
    expect(tip.complete).toBe(false)
    expect(blocks(tip.entries)).toEqual([29_995n])
  })

  it('adds timestamps from logs or block headers', async () => {
    const withLogTs = chain(30_000n, { logTimestamps: true })
    expect((await indexer(withLogTs).run()).entries[0]!.timestamp).toBe(timestampOf(25_000n))
    expect(withLogTs.calls.eth_getBlockByNumber).toBe(1)
    const headers = chain()
    const b = await indexer(headers, { timestamps: true }).run()
    expect(b.entries.map((e) => e.timestamp)).toEqual(ALL.map(timestampOf))

    // A header that can't be read fails its range, and the next run fills it in
    const dbName = freshDb()
    headers.fail('eth_getBlockByHash', ...Array(20).fill({ code: -32000, message: 'server overloaded' }))
    const failed = await indexer(headers, { dbName, timestamps: true, retries: 2 }).run()
    expect(failed.error).toMatch(/timestamp of block/)
    headers.failures.eth_getBlockByHash = []
    const plain = headers.request.bind(headers)
    headers.request = async (method, params, signal) => {
      const r = await plain(method, params, signal)
      return method === 'eth_getBlockByHash' ? { ...(r as object), timestamp: undefined } : r
    }
    expect((await indexer(headers, { dbName, timestamps: true }).run()).error).toMatch(/timestamp of block/)
    headers.request = plain
    const fixed = await indexer(headers, { dbName, timestamps: true }).run()
    expect(fixed.entries.map((e) => e.timestamp)).toEqual(ALL.map(timestampOf))
  })

  it('uses eth_queryLogs on Monad where the RPC has it, and eth_getLogs where it fails', async () => {
    const c = chain(30_000n, { chainId: 143, queryPage: 7_000n })
    // A range it hasn't indexed yet (the tip here) doesn't count against it
    c.fail('eth_queryLogs', { code: -32001, message: 'block range outside of availability window' })
    const ix = indexer(c, { map: (log: { removed: boolean }) => (log.removed ? undefined : {}) })
    const first = await ix.run()
    expect(blocks(first.entries)).toEqual(ALL)
    // Timestamps come with every page, even without `timestamps`
    expect(first.entries.map((e) => e.timestamp)).toEqual(ALL.map(timestampOf))
    expect(c.calls.eth_getLogs).toBe(1)
    expect(c.calls.eth_getBlockByHash).toBeUndefined()
    // The tip from eth_getLogs, then pages the RPC sized from the finalized block down to the floor
    expect(c.ranges.slice(0, 3)).toEqual([[29_991n, 30_000n], [22_991n, 29_990n], [15_991n, 22_990n]])

    // A failure on an RPC that has served it before uses eth_getLogs for the rest of that pass only
    c.head = 31_000n
    c.addTransfer(30_500n, TOKEN, BOB, ALICE, 1n)
    c.fail('eth_queryLogs', { code: -32000, message: 'oops' })
    const second = await ix.run()
    expect(blocks(second.entries)).toEqual([30_500n, ...ALL])
    expect(c.calls.eth_getLogs).toBe(2)
    expect(c.calls.eth_queryLogs).toBe(8)

    // A Monad RPC without it costs one request per indexer, then everything goes to eth_getLogs
    const without = chain(30_000n, { chainId: 143 })
    const plain = indexer(without)
    await plain.run()
    await plain.run()
    expect(without.calls.eth_queryLogs).toBe(1)

    // Nor does a rate limit: only that pass (the tip) uses eth_getLogs
    const limited = chain(30_000n, { chainId: 143, queryPage: 7_000n })
    limited.fail('eth_queryLogs', { status: 429, message: 'Too Many Requests' })
    expect(blocks((await indexer(limited).run()).entries)).toEqual(ALL)
    expect([limited.calls.eth_getLogs, limited.calls.eth_queryLogs]).toEqual([1, 6])

    // Other chains never try it, even where the RPC has it
    const other = chain(30_000n, { queryPage: 7_000n })
    expect(blocks((await indexer(other).run()).entries)).toEqual(ALL)
    expect(other.calls.eth_queryLogs).toBeUndefined()
  })
})

describe('floors', () => {
  it('findDeploymentBlock finds a floor', async () => {
    const c = chain()
    c.code.set(TOKEN.toLowerCase() as Address, 1_234n)
    const floor = await findDeploymentBlock(c.client(), TOKEN)
    expect(floor).toBe(1_234n)
    expect(blocks((await indexer(c, { floor }).run()).entries)).toEqual([25_000n, 15_000n, 1_500n])
  })

  it('a raised floor hides what is below it; lowering it again fills the gap', async () => {
    const c = chain()
    const dbName = freshDb()
    const stopWhen = (e: Entry<unknown>) => e.blockNumber === 25_000n
    await indexer(c, { dbName, floor: 20_000n, stopWhen }).run()
    c.head = 50_000n
    c.addTransfer(35_000n, TOKEN, BOB, ALICE, 1n)
    c.addTransfer(45_000n, TOKEN, BOB, ALICE, 1n)
    expect(blocks((await indexer(c, { dbName, floor: 40_000n, stopWhen }).run()).entries)).toEqual([45_000n])
    const lowered = await indexer(c, { dbName, floor: 100n, stopWhen }).run()
    expect(blocks(lowered.entries)).toEqual([45_000n, 35_000n, 25_000n])
    expect(lowered.complete).toBe(true)
  })

  it('applies a floor above the finalized head to the tip', async () => {
    const c = chain()
    const ix = indexer(c, { floor: 30_500n })
    expect((await ix.run()).complete).toBe(true)
    c.head = 31_000n
    c.addTransfer(30_200n, TOKEN, BOB, ALICE, 1n)
    c.addTransfer(30_700n, TOKEN, BOB, ALICE, 1n)
    expect(blocks((await ix.run()).entries)).toEqual([30_700n])
  })
})

describe('versions and reset', () => {
  it('a new version replaces the old one as it starts; the old one then refuses to run', async () => {
    const c = chain()
    const dbName = freshDb()
    const v1 = indexer(c, { dbName, version: 1 })
    await v1.run()
    const v2 = indexer(c, {
      dbName,
      version: 2,
      map: (log: { args: { value?: bigint } }) => ({ doubled: log.args.value! * 2n }),
    })
    c.fail('eth_getLogs', { code: -32601, message: 'method not found' })
    expect((await v2.run()).status).toBe('error')
    expect((await v1.read()).status).toBe('idle')
    const done = await v2.run()
    expect(done.entries[0]!.value).toEqual({ doubled: 50_000n })
    expect((await v1.run()).error).toMatch(/newer version/)
  })

  it('reset waits for a running scan, and keeps everything when `when` says no', async () => {
    const c = chain()
    c.delayMs = 5
    const ix = indexer(c, { storage: memoryStorage() })
    const running = ix.run()
    await wait(2)
    await ix.reset({ when: () => false })
    expect((await running).status).toBe('done')
    expect((await ix.read()).entries).toHaveLength(4)
    await ix.reset()
    expect((await ix.read()).status).toBe('idle')
  })
})

describe('tabs', () => {
  const lockOf = (key: string) => `reverse-evm-indexer:${JSON.stringify([key, 'test:transfers'])}`
  function holdLock(name: string) {
    let release!: () => void
    const held = new Promise<void>((r) => (release = r))
    const acquired = new Promise<void>((ready) =>
      navigator.locks.request(name, async () => {
        ready()
        await held
      }),
    )
    return { acquired, release }
  }

  it('shouldRun is asked again when a follower takes over', async () => {
    const c = chain()
    c.delayMs = 5
    const dbName = freshDb()
    expect((await indexer(c).run({ shouldRun: () => false })).status).toBe('aborted')
    expect(c.calls.eth_getLogs ?? 0).toBe(0)
    // Aborting while a slow shouldRun or when is pending frees the lock
    const never = () => new Promise<boolean>(() => {})
    const stuck = new AbortController()
    const slowRun = indexer(c).run({ shouldRun: never, signal: stuck.signal })
    const slowReset = new AbortController()
    await wait(5)
    stuck.abort()
    expect((await slowRun).status).toBe('aborted')
    const resetting = indexer(c).reset({ when: never, signal: slowReset.signal })
    await wait(5)
    slowReset.abort()
    await resetting
    expect((await indexer(c).run()).status).toBe('done')

    // Slow enough that the leader is still scanning when it's aborted
    c.delayMs = 50
    const ctrl = new AbortController()
    const leader = indexer(c, { dbName }).run({ signal: ctrl.signal })
    await wait(10)
    let on = true
    const follower = indexer(c, { dbName }).run({ shouldRun: () => on })
    await wait(10)
    on = false
    ctrl.abort()
    await leader
    const calls = c.calls.eth_getLogs
    expect((await follower).status).toBe('aborted')
    expect(c.calls.eth_getLogs).toBe(calls)
  })

  it("a follower runs its own scan after a leader with another floor, or one that failed", async () => {
    const c = chain()
    c.delayMs = 3
    const dbName = freshDb()
    const [high, low] = await Promise.all([
      indexer(c, { dbName, floor: 10_000n, initialChunkSize: 2_000n }).run(),
      indexer(c, { dbName, floor: 100n, initialChunkSize: 2_000n }).run(),
    ])
    expect(blocks(high.entries)).toEqual([25_000n, 15_000n])
    expect(blocks(low.entries)).toEqual(ALL)

    const bad = chain()
    bad.delayMs = 5
    bad.fail('eth_getLogs', { code: -32601, message: 'method not found' })
    const good = chain()
    const db2 = freshDb()
    const [lead, follow] = await Promise.all([
      indexer(bad, { dbName: db2 }).run(),
      wait(1).then(() => indexer(good, { dbName: db2, client: good.client('mock://good') }).run()),
    ])
    expect(lead.status).toBe('error')
    expect(blocks(follow.entries)).toEqual(ALL)
  })

  it("a follower that takes over doesn't report 'following' afterwards", async () => {
    const c = chain()
    c.delayMs = 5
    const storage = memoryStorage()
    const getScan = storage.getScan.bind(storage)
    storage.getScan = async (ns) => {
      await wait(50)
      return getScan(ns)
    }
    const other = holdLock(lockOf(storage.key))
    await other.acquired
    const statuses: string[] = []
    const run = indexer(c, { storage, initialChunkSize: 1_000n }).run({
      onProgress: (s) => statuses.push(s.status),
    })
    setTimeout(other.release, 5)
    expect((await run).status).toBe('done')
    expect(statuses.slice(statuses.indexOf('scanning'))).not.toContain('following')
  })

  it('an aborted follower that took over resolves once its scan has stopped', async () => {
    const c = chain()
    c.delayMs = 5
    const storage = memoryStorage()
    const other = holdLock(lockOf(storage.key))
    await other.acquired
    const ctrl = new AbortController()
    const run = indexer(c, { storage, initialChunkSize: 1_000n }).run({
      signal: ctrl.signal,
      onProgress: (s) => s.status === 'scanning' && ctrl.abort(),
    })
    other.release()
    expect((await run).status).toBe('aborted')
    expect(await navigator.locks.request(lockOf(storage.key), { ifAvailable: true }, (l) => !!l)).toBe(true)
  })
})
