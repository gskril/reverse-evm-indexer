// Edge cases from review: lagging RPCs, versions racing, finality, floors, partial writes.
import 'fake-indexeddb/auto'

import { getAddress } from 'viem'
import { describe, expect, it } from 'vitest'

import { type Entry, createReverseIndexer, memoryStorage } from '../src'
import { MockChain, transferEvent } from './mock-chain'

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
    expect((await v1.read()).status).toBe('idle') // deleted when v2 started

    const again = await v1.run()
    expect(again.status).toBe('error')
    expect(again.error).toMatch(/newer version/)
    expect(blocks((await v2.read()).entries)).toEqual(ALL)
  })

  it("a stopWhen match in the tip doesn't count as complete", async () => {
    const c = chain()
    c.addTransfer(29_995n, TOKEN, BOB, ALICE, 1n)
    const r = await indexer(c, { stopWhen: (e: Entry<unknown>) => e.blockNumber === 29_995n }).run()
    expect(r.status).toBe('done')
    expect(r.complete).toBe(false)
    expect(blocks(r.entries)).toEqual([29_995n])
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

  it('needs Web Locks', async () => {
    const locks = Object.getOwnPropertyDescriptor(globalThis.navigator, 'locks')
    Object.defineProperty(globalThis.navigator, 'locks', { value: undefined, configurable: true })
    try {
      const r = await indexer(chain()).run()
      expect(r.status).toBe('error')
      expect(r.error).toMatch(/Web Locks/)
    } finally {
      if (locks) Object.defineProperty(globalThis.navigator, 'locks', locks)
      else delete (globalThis.navigator as { locks?: unknown }).locks
    }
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

describe('sixth review', () => {
  it('a reset during a run waits for it, then deletes everything it saved', async () => {
    const c = chain()
    c.delayMs = 5
    const ix = indexer(c, { storage: memoryStorage() })
    const running = ix.run()
    await new Promise((r) => setTimeout(r, 2))
    await ix.reset()
    expect((await running).status).toBe('done')
    expect((await ix.read()).status).toBe('idle')
    expect(blocks((await ix.run()).entries)).toEqual(ALL)
  })

  it('counts a log the RPC returns twice once', async () => {
    const c = chain()
    c.addTransfer(25_000n, TOKEN, BOB, ALICE, 7n)
    const dup = c.logs.at(-1)!
    c.logs.push({ ...dup })
    const progress: number[] = []
    const r = await indexer(c, { storage: memoryStorage() }).run({
      onProgress: (s) => progress.push(s.entries.length),
    })
    const keys = r.entries.map((e) => `${e.blockNumber}:${e.logIndex}`)
    expect(new Set(keys).size).toBe(keys.length)
    expect(r.entries).toHaveLength(5)
    expect(Math.max(...progress)).toBe(5)
  })
})

describe('seventh review', () => {
  it('shouldRun: false ends a run before it fetches or saves anything', async () => {
    const c = chain()
    const ix = indexer(c)
    const r = await ix.run({ shouldRun: () => false })
    expect(r.status).toBe('aborted')
    expect(c.calls.eth_getLogs ?? 0).toBe(0)
    expect((await ix.read()).status).toBe('idle')
  })

  it('a follower checks shouldRun again when it takes over', async () => {
    const c = chain()
    c.delayMs = 5
    const dbName = freshDb()
    const ctrl = new AbortController()
    const leader = indexer(c, { dbName, initialChunkSize: 2_000n }).run({ signal: ctrl.signal })
    await new Promise((r) => setTimeout(r, 10))
    let on = true
    const follower = indexer(c, { dbName, initialChunkSize: 2_000n }).run({ shouldRun: () => on })
    await new Promise((r) => setTimeout(r, 10))
    on = false
    ctrl.abort()
    await leader
    const calls = c.calls.eth_getLogs
    const r = await follower
    expect(r.status).toBe('aborted')
    expect(c.calls.eth_getLogs).toBe(calls)
  })

  it("an aborted run of a new version doesn't delete the old one", async () => {
    const c = chain()
    const dbName = freshDb()
    await indexer(c, { dbName, version: 1 }).run()
    const ctrl = new AbortController()
    ctrl.abort()
    const r = await indexer(c, { dbName, version: 2 }).run({ signal: ctrl.signal })
    expect(r.status).toBe('aborted')
    expect((await indexer(c, { dbName, version: 1 }).read()).entries).toHaveLength(4)
  })

  it("a follower with a lower floor doesn't take the leader's result as its own", async () => {
    const c = chain()
    c.delayMs = 3
    const dbName = freshDb()
    const [high, low] = await Promise.all([
      indexer(c, { dbName, floor: 10_000n, initialChunkSize: 2_000n }).run(),
      indexer(c, { dbName, floor: 100n, initialChunkSize: 2_000n }).run(),
    ])
    expect(blocks(high.entries)).toEqual([25_000n, 15_000n])
    expect(low.floor).toBe(100n)
    expect(blocks(low.entries)).toEqual(ALL)
    expect(low.complete).toBe(true)
  })

  it('latestBlock covers entries stored past a lagging RPC', async () => {
    const c = chain()
    c.addTransfer(29_980n, TOKEN, BOB, ALICE, 1n)
    const dbName = freshDb()
    await indexer(c, { dbName }).run()
    const behind = chain(29_000n)
    const r = await indexer(c, { dbName, client: behind.client('mock://behind') }).run()
    const newest = r.entries[0]!.blockNumber
    expect(newest).toBe(29_980n)
    expect(r.latestBlock! >= newest).toBe(true)
  })
})

describe('eighth review', () => {
  it('a new version cancelled while it claims the id replaces the old one whole, or not at all', async () => {
    const c = chain()
    const storage = memoryStorage()
    await indexer(c, { storage, version: 1 }).run()
    const ctrl = new AbortController()
    // Cancel during v2's first write (its claim on the id)
    const commit = storage.commit.bind(storage)
    storage.commit = async (...args) => {
      ctrl.abort()
      return commit(...args)
    }
    const r = await indexer(c, { storage, version: 2 }).run({ signal: ctrl.signal })
    expect(r.status).toBe('aborted')
    // The claim landed, and with it the old version's deletion: the upgrade happened whole
    const ids = (await storage.listCheckpoints('edge:transfers')).map((cp) => cp.version)
    expect(ids).toEqual([2])
    expect((await indexer(c, { storage, version: 1 }).read()).entries).toEqual([])
  })

  it('reads the checkpoint and its entries together', async () => {
    const c = chain()
    const storage = memoryStorage()
    const ix = indexer(c, { storage })
    await ix.run()
    // A reset that lands between two separate reads would pair a full checkpoint with no entries
    storage.getEntries = async () => []
    const saved = await ix.read()
    expect(saved.entries).toHaveLength(4)
  })

  it('latestBlock covers entries from a forward scan past the RPC latest block', async () => {
    const c = chain()
    const dbName = freshDb()
    await indexer(c, { dbName }).run() // stored through 29,990
    c.head = 31_000n
    c.addTransfer(30_900n, TOKEN, BOB, ALICE, 1n)
    // A backend behind the load balancer that's behind on eth_blockNumber only
    const request = c.request.bind(c)
    c.request = async (method, params) => (method === 'eth_blockNumber' ? '0x7530' : request(method, params)) // 30,000
    const r = await indexer(c, { dbName }).run()
    expect(r.entries[0]!.blockNumber).toBe(30_900n)
    expect(r.latestBlock! >= 30_900n).toBe(true)
  })

  it("a follower tries its own RPC after the leader's fails", async () => {
    const bad = chain()
    bad.delayMs = 5
    bad.fail('eth_getLogs', { code: -32601, message: 'method not found' })
    const good = chain()
    const dbName = freshDb()
    const [lead, follow] = await Promise.all([
      indexer(bad, { dbName }).run(),
      (async () => {
        await new Promise((r) => setTimeout(r, 1))
        return indexer(good, { dbName, client: good.client('mock://good') }).run()
      })(),
    ])
    expect(lead.status).toBe('error')
    expect(follow.status).toBe('done')
    expect(blocks(follow.entries)).toEqual(ALL)
  })

  it("a follower doesn't relay a leader's progress for another floor", async () => {
    const c = chain()
    c.delayMs = 3
    const dbName = freshDb()
    const seen: bigint[] = []
    await Promise.all([
      indexer(c, { dbName, floor: 100n, initialChunkSize: 2_000n }).run(),
      indexer(c, { dbName, floor: 10_000n, initialChunkSize: 2_000n }).run({
        onProgress: (s) => seen.push(...s.entries.map((e) => e.blockNumber)),
      }),
    ])
    expect(seen.every((b) => b >= 10_000n)).toBe(true)
  })

  it('reset({ when }) keeps everything when the check fails under the lock', async () => {
    const c = chain()
    const ix = indexer(c)
    await ix.run()
    await ix.reset({ when: () => false })
    expect((await ix.read()).entries).toHaveLength(4)
    await ix.reset({ when: () => true })
    expect((await ix.read()).status).toBe('idle')
  })
})

describe('ninth review', () => {
  it('a reset cancelled after it gets the lock deletes nothing', async () => {
    const c = chain()
    const storage = memoryStorage()
    const ix = indexer(c, { storage })
    await ix.run()
    const ctrl = new AbortController()
    const list = storage.listCheckpoints.bind(storage)
    storage.listCheckpoints = async (id) => {
      ctrl.abort()
      return list(id)
    }
    await expect(ix.reset({ signal: ctrl.signal })).rejects.toThrow()
    storage.listCheckpoints = list
    expect((await ix.read()).entries).toHaveLength(4)
  })

  it('read() judges a saved scan against its own floor, and gives latestBlock', async () => {
    const c = chain()
    const dbName = freshDb()
    await indexer(c, { dbName, floor: 10_000n }).run()
    const lower = await indexer(c, { dbName, floor: 100n }).read()
    expect(lower.complete).toBe(false)
    const higher = await indexer(c, { dbName, floor: 20_000n }).read()
    expect(blocks(higher.entries)).toEqual([25_000n])
    expect(higher.latestBlock).toBe(higher.finalizedHead)
  })
})

describe('explicit follower phases', () => {
  const lockOf = (key: string | undefined) => `reverse-evm-indexer:${key}:edge:transfers`

  /** Holds the scan's lock, as another tab would, until `release()`. */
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

  it("a follower that starts scanning doesn't report 'following' afterwards", async () => {
    const c = chain()
    c.delayMs = 5
    const storage = memoryStorage()
    // The follower's first read of what's saved resolves only after it's scanning itself
    const getScan = storage.getScan.bind(storage)
    storage.getScan = async (ns) => {
      await new Promise((r) => setTimeout(r, 50))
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
      onProgress: (s) => {
        if (s.status === 'scanning') ctrl.abort()
      },
    })
    other.release()
    expect((await run).status).toBe('aborted')
    // The lock is free: nothing of the aborted run is still writing
    const free = await navigator.locks.request(lockOf(storage.key), { ifAvailable: true }, (l) => !!l)
    expect(free).toBe(true)
  })
})
