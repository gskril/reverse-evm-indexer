import 'fake-indexeddb/auto'

import { type Address, getAddress } from 'viem'
import { describe, expect, it } from 'vitest'

import { type Entry, createReverseIndexer } from '../src'
import { MockChain, createdEvent, timestampOf, transferEvent } from './mock-chain'

const TOKEN = getAddress('0x1111111111111111111111111111111111111111')
const ALICE = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
const BOB = getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')

let dbCounter = 0
const freshDb = () => `test-${++dbCounter}`

/** A chain with transfers to Alice at blocks 150, 1_500, 15_000 and 25_000 (the tip window is 29_991+). */
function chain(o: Partial<ConstructorParameters<typeof MockChain>[0]> = {}) {
  const c = new MockChain({ head: 30_000n, ...o })
  for (const b of [150n, 1_500n, 15_000n, 25_000n]) c.addTransfer(b, TOKEN, BOB, ALICE, b)
  c.addTransfer(20_000n, TOKEN, ALICE, BOB, 1n) // not to Alice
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
    map: (log) => ({ value: log.args.value! }),
    dbName: freshDb(),
    initialChunkSize: 10_000n,
    ...o,
  })
}

const blocks = (entries: readonly Entry<unknown>[]) => entries.map((e) => e.blockNumber)

describe('scan', () => {
  it('finds every entry newest first, saves it, and resumes with only new blocks', async () => {
    const c = chain()
    const ix = indexer(c)
    const progress: number[] = []
    const result = await ix.run({ onProgress: (s) => progress.push(s.progress) })
    expect(result.status).toBe('done')
    expect(result.complete).toBe(true)
    expect(result.progress).toBe(1)
    expect(blocks(result.entries)).toEqual([25_000n, 15_000n, 1_500n, 150n])
    expect(result.entries[0]!.value).toEqual({ value: 25_000n })
    expect(result.finalizedHead).toBe(29_990n)
    expect(result.scannedDownTo).toBe(100n)
    // progress only grows
    expect(progress).toEqual([...progress].sort((a, b) => a - b))

    const saved = await ix.read()
    expect(saved.status).toBe('saved')
    expect(blocks(saved.entries)).toEqual(blocks(result.entries))

    // New blocks: a second run scans forward only, plus the tip
    c.head = 31_000n
    c.addTransfer(30_500n, TOKEN, BOB, ALICE, 7n)
    c.ranges = []
    const again = await ix.run()
    expect(blocks(again.entries)).toEqual([30_500n, 25_000n, 15_000n, 1_500n, 150n])
    expect(c.ranges).toEqual([
      [29_991n, 30_990n],
      [30_991n, 31_000n],
    ])
  })

  it('keeps the tip window out of storage', async () => {
    const c = chain()
    c.addTransfer(29_995n, TOKEN, BOB, ALICE, 1n)
    const ix = indexer(c)
    const result = await ix.run()
    expect(result.entries[0]!.blockNumber).toBe(29_995n)
    const saved = await ix.read()
    expect(saved.entries[0]!.blockNumber).toBe(25_000n)
  })

  it('stays behind the tip when the RPC has no finalized tag', async () => {
    const c = chain({ finalityDepth: undefined })
    const result = await indexer(c).run()
    expect(result.finalizedHead).toBe(30_000n - 96n)
    expect(result.complete).toBe(true)
  })

  it('shrinks the chunk tenfold on a range error and remembers it for that RPC', async () => {
    const c = chain({ maxRange: 1_000n })
    const opts = { initialChunkSize: 1_000_000n, dbName: freshDb() }
    const result = await indexer(c, opts).run()
    expect(result.status).toBe('done')
    expect(blocks(result.entries)).toEqual([25_000n, 15_000n, 1_500n, 150n])
    // After the tip window (10 blocks): 29,891 blocks down to the floor, then 10k, then 1k
    const sizes = c.ranges.map(([a, b]) => b - a + 1n)
    expect(sizes.slice(0, 4)).toEqual([10n, 29_891n, 10_000n, 1_000n])

    // Same RPC: starts at the learned size
    c.head = 35_000n
    c.ranges = []
    await indexer(c, opts).run()
    expect(c.ranges[0]).toEqual([29_991n, 30_990n])

    // Another RPC: starts over
    c.head = 40_000n
    c.ranges = []
    await indexer(c, { ...opts, rpcUrl: 'https://other' }).run()
    expect(c.ranges[0]).toEqual([34_991n, 39_990n])
  })

  it("uses the RPC's hinted range", async () => {
    const c = chain({ maxRange: 2_000n, rangeMessage: 'block range greater than {n} max' })
    await indexer(c, { initialChunkSize: 1_000_000n }).run()
    expect(c.ranges.map(([a, b]) => b - a + 1n).slice(0, 3)).toEqual([10n, 29_891n, 2_000n])
  })

  it('reports a refusal as an error, keeps what was saved, and resumes', async () => {
    const c = chain()
    const ix = indexer(c)
    // forward has nothing to do on a first scan; tip ok; backward: one chunk, then refused
    c.fail('eth_getLogs', ...[]) // none yet
    const realRequest = c.request.bind(c)
    let n = 0
    c.request = async (method, params) => {
      if (method === 'eth_getLogs' && ++n === 3)
        throw { code: -32000, message: 'missing trie node: state is pruned' }
      return realRequest(method, params)
    }
    const failed = await ix.run()
    expect(failed.status).toBe('error')
    expect(failed.error).toMatch(/doesn't serve historical logs/)
    expect(blocks(failed.entries)).toEqual([25_000n])
    c.request = realRequest
    const resumed = await ix.run()
    expect(resumed.status).toBe('done')
    expect(blocks(resumed.entries)).toEqual([25_000n, 15_000n, 1_500n, 150n])
  })

  it('retries temporary errors', async () => {
    const c = chain()
    c.fail('eth_getLogs', { code: 429, message: 'Too many requests' })
    const result = await indexer(c).run()
    expect(result.status).toBe('done')
    expect(result.entries).toHaveLength(4)
  })

  it('stops the backward scan when stopWhen matches', async () => {
    const c = new MockChain({ head: 30_000n })
    c.addCreated(12_000n, TOKEN, ALICE)
    c.addTransfer(15_000n, TOKEN, BOB, ALICE, 1n)
    c.addTransfer(5_000n, TOKEN, BOB, ALICE, 1n) // before creation: never reached
    const ix = createReverseIndexer({
      id: 'test:all',
      client: c.client(),
      address: TOKEN,
      floor: 0n,
      dbName: freshDb(),
      initialChunkSize: 5_000n,
      map: (log) => ({ topic0: log.topics[0]! }),
      stopWhen: (e) => e.blockNumber === 12_000n,
    })
    const result = await ix.run()
    expect(result.complete).toBe(true)
    expect(blocks(result.entries)).toEqual([15_000n, 12_000n])
    expect(result.scannedDownTo).toBeGreaterThan(5_000n)
    expect((await ix.read()).complete).toBe(true)
    void createdEvent
  })

  it('resumes after an abort', async () => {
    const c = chain()
    c.delayMs = 20
    const ix = indexer(c, { initialChunkSize: 1_000n })
    const ctrl = new AbortController()
    const seen: bigint[] = []
    const aborted = await ix.run({
      signal: ctrl.signal,
      onProgress: (s) => {
        if (s.scannedDownTo !== undefined) seen.push(s.scannedDownTo)
        if (s.scannedDownTo !== undefined && s.scannedDownTo < 20_000n) ctrl.abort()
      },
    })
    expect(aborted.status).toBe('aborted')
    expect(aborted.complete).toBe(false)
    const saved = await ix.read()
    expect(saved.scannedDownTo).toBeLessThan(20_000n)
    c.ranges = []
    const resumed = await ix.run()
    expect(resumed.status).toBe('done')
    expect(blocks(resumed.entries)).toEqual([25_000n, 15_000n, 1_500n, 150n])
    // The backward part starts where the aborted one stopped
    const backward = c.ranges.filter(([, to]) => to < 29_990n)
    expect(backward[0]![1]).toBe(saved.scannedDownTo! - 1n)
  })

  it('adds timestamps from logs or block headers', async () => {
    const withLogTs = chain({ logTimestamps: true })
    const a = await indexer(withLogTs).run()
    expect(a.entries[0]!.timestamp).toBe(timestampOf(25_000n))
    expect(withLogTs.calls.eth_getBlockByNumber).toBe(1) // the finalized tag only

    const without = chain()
    const b = await indexer(without, { timestamps: true }).run()
    expect(b.entries.map((e) => e.timestamp)).toEqual(
      [25_000n, 15_000n, 1_500n, 150n].map(timestampOf),
    )
  })
})

describe('floors', () => {
  it('resolves a timestamp floor once', async () => {
    const c = chain()
    const ix = indexer(c, { floor: { timestamp: timestampOf(1_000n) } })
    const result = await ix.run()
    expect(result.floor).toBe(1_000n)
    expect(blocks(result.entries)).toEqual([25_000n, 15_000n, 1_500n])
    const calls = c.calls.eth_getBlockByNumber
    c.head = 30_100n
    await ix.run()
    expect(c.calls.eth_getBlockByNumber! - calls!).toBe(1)
  })

  it('resolves a deployment floor', async () => {
    const c = chain()
    c.code.set(TOKEN.toLowerCase() as Address, 1_234n)
    const result = await indexer(c, { floor: { deployment: TOKEN } }).run()
    expect(result.floor).toBe(1_234n)
    expect(blocks(result.entries)).toEqual([25_000n, 15_000n, 1_500n])
  })

  it('scans further when the floor moves down', async () => {
    const c = chain()
    const dbName = freshDb()
    await indexer(c, { dbName, floor: 10_000n }).run()
    const lower = await indexer(c, { dbName, floor: 1_000n }).run()
    expect(blocks(lower.entries)).toEqual([25_000n, 15_000n, 1_500n])
  })
})

describe('versions', () => {
  it('re-indexes a new version and deletes the old one once it is complete', async () => {
    const c = chain()
    const dbName = freshDb()
    const v1 = indexer(c, { dbName, version: 1 })
    await v1.run()

    const v2 = indexer(c, {
      dbName,
      version: 2,
      map: (log: { args: { value?: bigint } }) => ({ doubled: log.args.value! * 2n }),
    })
    expect((await v2.read()).status).toBe('idle')

    // Interrupted: v1 is kept until v2 is complete
    // (the first eth_getLogs is the tip window, whose failure is skipped)
    c.fail('eth_getLogs', ...Array(2).fill({ code: -32601, message: 'method not found' }))
    const partial = await v2.run()
    expect(partial.status).toBe('error')
    expect((await v1.read()).entries).toHaveLength(4)

    const done = await v2.run()
    expect(done.complete).toBe(true)
    expect(done.entries[0]!.value).toEqual({ doubled: 50_000n })
    expect((await v1.read()).status).toBe('idle')
  })

  it('reset deletes every version', async () => {
    const c = chain()
    const dbName = freshDb()
    const ix = indexer(c, { dbName })
    await ix.run()
    await ix.reset()
    expect((await ix.read()).status).toBe('idle')
  })
})

describe('one scan at a time', () => {
  it('runs one scan when two start together; the other follows it', async () => {
    const c = chain()
    c.delayMs = 5
    const dbName = freshDb()
    const a = indexer(c, { dbName, initialChunkSize: 2_000n })
    const b = indexer(c, { dbName, initialChunkSize: 2_000n })
    const statusesB: string[] = []
    const [ra, rb] = await Promise.all([
      a.run(),
      b.run({ onProgress: (s) => statusesB.push(s.status) }),
    ])
    expect(ra.status).toBe('done')
    expect(rb.status).toBe('done')
    expect(blocks(rb.entries)).toEqual(blocks(ra.entries))
    expect(statusesB[0]).toBe('following')
    // Exactly one scan's worth of requests: no range fetched twice
    const keys = c.ranges.map(([x, y]) => `${x}-${y}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('takes over when the scan it follows is aborted', async () => {
    const c = chain()
    c.delayMs = 5
    const dbName = freshDb()
    const a = indexer(c, { dbName, initialChunkSize: 1_000n })
    const b = indexer(c, { dbName, initialChunkSize: 1_000n })
    const ctrl = new AbortController()
    const pa = a.run({
      signal: ctrl.signal,
      onProgress: (s) => {
        if (s.scannedDownTo !== undefined && s.scannedDownTo < 25_000n) ctrl.abort()
      },
    })
    await new Promise((r) => setTimeout(r, 1))
    const pb = b.run()
    const [ra, rb] = await Promise.all([pa, pb])
    expect(ra.status).toBe('aborted')
    expect(rb.status).toBe('done')
    expect(blocks(rb.entries)).toEqual([25_000n, 15_000n, 1_500n, 150n])
  })

  it('a follower can be aborted without stopping the leader', async () => {
    const c = chain()
    c.delayMs = 5
    const dbName = freshDb()
    const a = indexer(c, { dbName, initialChunkSize: 2_000n })
    const b = indexer(c, { dbName, initialChunkSize: 2_000n })
    const pa = a.run()
    await new Promise((r) => setTimeout(r, 1))
    const ctrl = new AbortController()
    const pb = b.run({ signal: ctrl.signal })
    setTimeout(() => ctrl.abort(), 20)
    expect((await pb).status).toBe('aborted')
    expect((await pa).status).toBe('done')
  })
})
