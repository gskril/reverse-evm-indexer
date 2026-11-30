// Edge cases from review: lagging RPCs, versions racing, finality, floors, partial writes.
import 'fake-indexeddb/auto'

import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'

import { type Entry, createReverseIndexer, memoryStorage } from '../src'
import { MockChain, timestampOf, transferEvent } from './mock-chain'

const TOKEN = getAddress('0x1111111111111111111111111111111111111111')
const ALICE = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
const BOB = getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')

let dbCounter = 0
const freshDb = () => `edge-${++dbCounter}`

function chain(head = 30_000n, o: Partial<ConstructorParameters<typeof MockChain>[0]> = {}) {
  const c = new MockChain({ head, ...o })
  for (const b of [150n, 1_500n, 15_000n, 25_000n]) if (b <= head) c.addTransfer(b, TOKEN, BOB, ALICE, b)
  return c
}

function indexer(c: MockChain, o: Record<string, unknown> = {}) {
  return createReverseIndexer({
    id: 'edge:transfers',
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
const ALL = [25_000n, 15_000n, 1_500n, 150n]

describe('a lagging RPC', () => {
  it("doesn't mark blocks it can't serve as scanned", async () => {
    const c = chain()
    const dbName = freshDb()
    // A first run that fails after recording its head (29,990) but before scanning anything
    c.fail('eth_getLogs', { code: -32601, message: 'method not found' })
    const failed = await indexer(c, { dbName }).run()
    expect(failed.status).toBe('error')
    expect(failed.finalizedHead).toBe(29_990n)

    // A node 5,000 blocks behind
    const behind = chain(25_000n)
    const lagging = await indexer(c, { dbName, client: behind.client('mock://behind') }).run()
    expect(lagging.status).toBe('error')
    expect(lagging.error).toMatch(/behind/)
    expect(lagging.scannedDownTo).toBe(29_991n)

    const caughtUp = await indexer(c, { dbName }).run()
    expect(blocks(caughtUp.entries)).toEqual(ALL)
  })
})

describe('versions', () => {
  it('a lower version waits for a higher one, then refuses to run', async () => {
    const c = chain()
    c.delayMs = 3
    const dbName = freshDb()
    const v1 = indexer(c, { dbName, version: 1, initialChunkSize: 2_000n })
    const v2 = indexer(c, { dbName, version: 2, initialChunkSize: 2_000n })
    const p1 = v1.run()
    await new Promise((r) => setTimeout(r, 5))
    const p2 = v2.run()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe('done')
    expect(r2.status).toBe('done')
    expect(r2.complete).toBe(true)
    expect((await v1.read()).status).toBe('idle') // deleted by v2's completion

    const again = await v1.run()
    expect(again.status).toBe('error')
    expect(again.error).toMatch(/newer version/)
    expect(blocks((await v2.read()).entries)).toEqual(ALL)
  })

  it("a stopWhen match in the tip doesn't count as complete or delete older versions", async () => {
    const c = chain()
    c.addTransfer(29_995n, TOKEN, BOB, ALICE, 1n)
    const dbName = freshDb()
    await indexer(c, { dbName, version: 1 }).run()
    const v2 = indexer(c, {
      dbName,
      version: 2,
      stopWhen: (e: Entry<unknown>) => e.blockNumber === 29_995n,
    })
    const r = await v2.run()
    expect(r.status).toBe('done')
    expect(r.complete).toBe(false)
    expect(blocks(r.entries)).toEqual([29_995n])
    expect((await indexer(c, { dbName, version: 1 }).read()).entries).toHaveLength(4)
  })
})

describe('finality', () => {
  it('retries a failed finalized-tag request instead of guessing', async () => {
    const c = chain()
    c.fail('eth_getBlockByNumber', { code: 429, message: 'Too many requests' })
    const r = await indexer(c).run()
    expect(r.finalizedHead).toBe(29_990n)
  })

  it('falls back to the depth when the RPC rejects the tag', async () => {
    const c = chain()
    c.fail('eth_getBlockByNumber', { code: -32602, message: 'invalid block tag "finalized"' })
    const t0 = Date.now()
    const r = await indexer(c).run()
    expect(r.finalizedHead).toBe(30_000n - 96n)
    expect(Date.now() - t0).toBeLessThan(900) // no retries
  })
})

describe('the tip window', () => {
  it('is fetched in chunks the RPC accepts', async () => {
    const c = chain(30_000n, { maxRange: 4n })
    c.addTransfer(29_995n, TOKEN, BOB, ALICE, 1n)
    const r = await indexer(c, { floor: 29_900n }).run()
    expect(r.status).toBe('done')
    expect(blocks(r.entries)).toEqual([29_995n])
  })
})

describe('floors', () => {
  it("doesn't store a floor resolved from a time that hasn't come yet", async () => {
    const c = chain()
    const future = timestampOf(30_500n)
    const ix = indexer(c, { floor: { timestamp: future } })
    const first = await ix.run()
    expect(first.entries).toEqual([])
    c.head = 31_000n
    c.addTransfer(30_200n, TOKEN, BOB, ALICE, 1n)
    c.addTransfer(30_700n, TOKEN, BOB, ALICE, 1n)
    const later = await ix.run()
    expect(later.floor).toBe(30_500n)
    expect(blocks(later.entries)).toEqual([30_700n])
  })

  it('applies a floor above the finalized head to forward scans and the tip', async () => {
    const c = chain()
    const ix = indexer(c, { floor: 30_500n })
    expect((await ix.run()).complete).toBe(true)
    c.head = 31_000n
    c.addTransfer(30_200n, TOKEN, BOB, ALICE, 1n)
    c.addTransfer(30_700n, TOKEN, BOB, ALICE, 1n)
    const r = await ix.run()
    expect(blocks(r.entries)).toEqual([30_700n])
    expect(blocks((await ix.read()).entries)).toEqual([30_700n])
  })

  it('a raised floor hides entries stored below it', async () => {
    const c = chain()
    const dbName = freshDb()
    await indexer(c, { dbName }).run()
    const r = await indexer(c, { dbName, floor: 10_000n }).run()
    expect(blocks(r.entries)).toEqual([25_000n, 15_000n])
  })
})

describe('writes', () => {
  it('a chunk that fails to save writes nothing', async () => {
    const c = chain()
    const ix = indexer(c, {
      initialChunkSize: 30_000n,
      // One value can't be cloned into IndexedDB: the whole chunk must not land
      map: (log: { args: { value?: bigint } }) =>
        log.args.value === 1_500n ? { bad: () => 1 } : { value: log.args.value },
    })
    const r = await ix.run()
    expect(r.status).toBe('error')
    const saved = await ix.read()
    expect(saved.entries).toEqual([])
    expect(saved.scannedDownTo).toBe(29_991n)
  })

  it('without locks, a second concurrent writer is refused rather than corrupting the scan', async () => {
    const c = chain()
    c.delayMs = 3
    const dbName = freshDb()
    const opts = { dbName, locks: null, initialChunkSize: 2_000n }
    const [a, b] = await Promise.all([indexer(c, opts).run(), indexer(c, opts).run()])
    const statuses = [a.status, b.status].sort()
    expect(statuses).toEqual(['done', 'error'])
    expect([a, b].find((r) => r.status === 'error')!.error).toMatch(/changed or deleted elsewhere/)
    const saved = await indexer(c, opts).read()
    expect(blocks(saved.entries)).toEqual(ALL)
    expect(saved.complete).toBe(true)
  })
})

describe('custom storage and per-run clients', () => {
  it('runs on memoryStorage with the client given to run()', async () => {
    const c = chain()
    const storage = memoryStorage()
    const ix = createReverseIndexer({
      id: 'mem',
      address: TOKEN,
      event: transferEvent,
      args: { to: ALICE },
      floor: 100n,
      storage,
      locks: null,
      initialChunkSize: 10_000n,
      map: (log) => ({ value: log.args.value! }),
    })
    await expect(ix.run()).rejects.toThrow(/No client/)
    const r = await ix.run({ client: c.client() })
    expect(blocks(r.entries)).toEqual(ALL)
    expect(blocks((await ix.read()).entries)).toEqual(ALL)
  })
})

describe('second review', () => {
  it('retries an HTTP failure that quotes "finalized" in the request body', async () => {
    const c = chain()
    c.fail('eth_getBlockByNumber', {
      status: 502,
      message: 'HTTP request failed. Request body: {"method":"eth_getBlockByNumber","params":["finalized",false]}',
    })
    const r = await indexer(c).run()
    expect(r.finalizedHead).toBe(29_990n)
  })

  it('a floor raised past the stored range and lowered again leaves no gap', async () => {
    const c = chain()
    const dbName = freshDb()
    await indexer(c, { dbName, floor: 20_000n }).run() // stored: 20,000–29,990
    c.head = 50_000n
    c.addTransfer(35_000n, TOKEN, BOB, ALICE, 1n)
    c.addTransfer(45_000n, TOKEN, BOB, ALICE, 1n)
    const raised = await indexer(c, { dbName, floor: 40_000n }).run()
    expect(blocks(raised.entries)).toEqual([45_000n])
    const lowered = await indexer(c, { dbName, floor: 20_000n }).run()
    expect(blocks(lowered.entries)).toEqual([45_000n, 35_000n, 25_000n])
    expect(lowered.complete).toBe(true)
  })

  it('a floor that resolves into the tip window filters the tip and keeps the scan incomplete', async () => {
    const c = chain()
    c.addTransfer(29_993n, TOKEN, BOB, ALICE, 1n)
    c.addTransfer(29_997n, TOKEN, BOB, ALICE, 1n)
    const dbName = freshDb()
    await indexer(c, { dbName, version: 1 }).run()
    const v2 = indexer(c, { dbName, version: 2, floor: { timestamp: timestampOf(29_995n) } })
    const r = await v2.run()
    expect(blocks(r.entries)).toEqual([29_997n])
    expect(r.complete).toBe(false)
    expect((await indexer(c, { dbName, version: 1 }).read()).status).toBe('saved')
  })

  it("independent stores don't share a lock or results", async () => {
    const a = chain()
    const b = chain()
    a.delayMs = 3
    const make = (c: MockChain) =>
      createReverseIndexer({
        id: 'same-id',
        client: c.client(),
        address: TOKEN,
        event: transferEvent,
        args: { to: ALICE },
        floor: 100n,
        storage: memoryStorage(),
        initialChunkSize: 10_000n,
      })
    const [ra, rb] = await Promise.all([make(a).run(), make(b).run()])
    expect(ra.status).toBe('done')
    expect(rb.status).toBe('done')
    expect(b.calls.eth_getLogs).toBeGreaterThan(0)
  })

  it('storage refuses a write under a lower version once a higher one exists', async () => {
    const storage = memoryStorage()
    const base = { id: 'x', format: 1, rpcKey: 'k', chunkSize: '1' }
    await storage.commit({ ...base, ns: 'x2', version: 2, updatedAt: 1 }, [], undefined)
    await expect(
      storage.commit({ ...base, ns: 'x1', version: 1, updatedAt: 1 }, [], undefined),
    ).rejects.toThrow(/newer version/)
  })
})

describe('third review', () => {
  it("doesn't fall back to the depth for an unrelated 'not supported' error", async () => {
    const c = chain()
    c.fail('eth_getBlockByNumber', { code: -32000, message: 'Requested API key is not supported' })
    const r = await indexer(c, { retries: 2 }).run()
    // A refusal like this ends the run; it never guesses finality from the depth
    expect(r.status).toBe('error')
    expect(r.finalizedHead).toBeUndefined()
  })

  it('a saved stopWhen match is dropped when the range is rebased past it', async () => {
    const c = chain()
    const dbName = freshDb()
    const stopWhen = (e: Entry<unknown>) => e.blockNumber === 25_000n
    expect((await indexer(c, { dbName, stopWhen }).run()).complete).toBe(true)
    c.head = 50_000n
    c.addTransfer(35_000n, TOKEN, BOB, ALICE, 1n)
    await indexer(c, { dbName, stopWhen, floor: 40_000n }).run()
    const lowered = await indexer(c, { dbName, stopWhen, floor: 20_000n }).run()
    expect(blocks(lowered.entries)).toEqual([35_000n, 25_000n])
    expect(lowered.complete).toBe(true)
  })

  it('keeps the stored range when rebasing against a lagging RPC', async () => {
    const c = chain()
    const dbName = freshDb()
    c.addTransfer(29_983n, TOKEN, BOB, ALICE, 1n)
    await indexer(c, { dbName }).run() // stored through 29,990
    const behind = chain(29_985n)
    behind.addTransfer(29_983n, TOKEN, BOB, ALICE, 1n)
    const client = behind.client('mock://behind')
    await indexer(c, { dbName, client, floor: 31_000n }).run()
    const lowered = await indexer(c, { dbName, client }).run()
    const keys = lowered.entries.map((e) => `${e.blockNumber}:${e.logIndex}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('a pending floor is kept on read and blocks completion even after a stop', async () => {
    const c = chain()
    const dbName = freshDb()
    const stopWhen = (e: Entry<unknown>) => e.blockNumber === 1_500n
    await indexer(c, { dbName, version: 1 }).run()
    await indexer(c, { dbName, version: 2, stopWhen }).run()
    const pending = indexer(c, { dbName, version: 2, stopWhen, floor: { timestamp: timestampOf(40_000n) } })
    const r = await pending.run()
    expect(r.complete).toBe(false)
    expect(r.entries).toEqual([])
    const saved = await pending.read()
    expect(saved.entries).toEqual([])
    expect(saved.complete).toBe(false)
  })
})

describe('fourth review', () => {
  it('retries a temporary "finalized block not available" error', async () => {
    const c = chain()
    c.fail('eth_getBlockByNumber', {
      code: -32000,
      message: 'Finalized block temporarily not available: rate limit exceeded',
    })
    const r = await indexer(c).run()
    expect(r.finalizedHead).toBe(29_990n)
  })

  it("a lagging RPC doesn't lower a pending floor", async () => {
    const c = chain()
    c.addTransfer(29_950n, TOKEN, BOB, ALICE, 1n)
    const dbName = freshDb()
    const floor = { timestamp: timestampOf(30_001n) }
    await indexer(c, { dbName }).run()
    const pending = await indexer(c, { dbName, floor }).run()
    expect(pending.floor).toBe(30_001n)
    const behind = chain(29_900n)
    const lagging = await indexer(c, { dbName, floor, client: behind.client('mock://behind') }).run()
    expect(lagging.floor).toBe(30_001n)
    expect(lagging.entries).toEqual([])
    expect((await indexer(c, { dbName, floor }).read()).entries).toEqual([])
  })
})

describe('fifth review', () => {
  it('retries a finalized-tag error that says it is temporary', async () => {
    const c = chain()
    c.fail('eth_getBlockByNumber', {
      code: -32000,
      message: 'Finalized block tag temporarily not supported while the node is syncing',
    })
    const r = await indexer(c, { retries: 2 }).run()
    expect(r.status).toBe('done')
    expect(r.finalizedHead).toBe(29_990n)
  })
})
