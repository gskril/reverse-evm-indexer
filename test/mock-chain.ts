import {
  type Address,
  type Hex,
  createClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  pad,
  parseAbiItem,
  toHex,
} from 'viem'

export const transferEvent = parseAbiItem(
  'event Transfer(address indexed from, address indexed to, uint256 value)',
)

interface MockLog {
  block: bigint
  logIndex: number
  address: Address
  topics: Hex[]
  data: Hex
}

type Filter = { address?: Address | Address[]; topics?: (Hex | Hex[] | null)[] }

interface RpcFailure {
  code?: number
  status?: number
  message: string
}

interface MockChainOptions {
  head: bigint
  finalityDepth?: bigint | undefined
  maxRange?: bigint
  rangeMessage?: string
  logTimestamps?: boolean
  chainId?: number
  /** Serve MIP-16's eth_queryLogs, with pages of at most this many blocks. */
  queryPage?: bigint
}

const GENESIS = 1_600_000_000n
export const timestampOf = (block: bigint) => GENESIS + block * 12n
const hashOf = (block: bigint) => pad(toHex(block), { size: 32 })

export class MockChain {
  head: bigint
  finalityDepth: bigint | undefined
  maxRange: bigint
  rangeMessage: string
  logTimestamps: boolean
  chainId: number
  queryPage: bigint | undefined
  logs: MockLog[] = []
  code = new Map<Address, bigint>()
  calls: Record<string, number> = {}
  ranges: [bigint, bigint][] = []
  failures: Record<string, RpcFailure[]> = {}
  delayMs = 0
  /** eth_getLogs requests in flight now, the most at once, and how many were aborted. */
  inFlight = 0
  maxInFlight = 0
  aborted = 0

  constructor(o: MockChainOptions) {
    this.head = o.head
    this.finalityDepth = 'finalityDepth' in o ? o.finalityDepth : 10n
    this.maxRange = o.maxRange ?? 10n ** 12n
    this.rangeMessage = o.rangeMessage ?? 'block range is too wide'
    this.logTimestamps = o.logTimestamps ?? false
    this.chainId = o.chainId ?? 1
    this.queryPage = o.queryPage
  }

  get finalized() {
    if (this.finalityDepth === undefined) return undefined
    return this.head > this.finalityDepth ? this.head - this.finalityDepth : 0n
  }

  addTransfer(block: bigint, address: Address, from: Address, to: Address, value: bigint) {
    const logIndex = this.logs.filter((l) => l.block === block).length
    this.logs.push({
      block,
      logIndex,
      address,
      topics: encodeEventTopics({ abi: [transferEvent], args: { from, to } }) as Hex[],
      data: encodeAbiParameters([{ type: 'uint256' }], [value]),
    })
  }

  fail(method: string, ...failures: RpcFailure[]) {
    ;(this.failures[method] ??= []).push(...failures)
  }

  private block(n: bigint) {
    return {
      number: toHex(n),
      hash: hashOf(n),
      parentHash: n > 0n ? hashOf(n - 1n) : pad('0x0', { size: 32 }),
      timestamp: toHex(timestampOf(n)),
      nonce: '0x0000000000000000',
      sha3Uncles: pad('0x0', { size: 32 }),
      logsBloom: pad('0x0', { size: 256 }),
      transactionsRoot: pad('0x0', { size: 32 }),
      stateRoot: pad('0x0', { size: 32 }),
      receiptsRoot: pad('0x0', { size: 32 }),
      miner: pad('0x0', { size: 20 }),
      difficulty: '0x0',
      totalDifficulty: '0x0',
      extraData: '0x',
      size: '0x0',
      gasLimit: '0x0',
      gasUsed: '0x0',
      transactions: [],
      uncles: [],
    }
  }

  private resolveTag(tag: string): bigint | undefined {
    if (tag === 'latest' || tag === 'pending') return this.head
    if (tag === 'finalized' || tag === 'safe') return this.finalized
    if (tag === 'earliest') return 0n
    return BigInt(tag)
  }

  async request(method: string, params: unknown[] = [], signal?: AbortSignal): Promise<unknown> {
    this.calls[method] = (this.calls[method] ?? 0) + 1
    const failure = this.failures[method]?.shift()
    if (failure) throw failure
    switch (method) {
      case 'eth_chainId':
        return toHex(this.chainId)
      case 'eth_blockNumber':
        return toHex(this.head)
      case 'eth_getBlockByNumber': {
        const n = this.resolveTag(params[0] as string)
        if (n === undefined) throw { code: -32602, message: `invalid block tag ${params[0]}` }
        if (n > this.head) return null
        return this.block(n)
      }
      case 'eth_getBlockByHash':
        return this.block(BigInt(params[0] as string))
      case 'eth_getCode': {
        const [address, tag] = params as [Address, string]
        const n = this.resolveTag(tag) ?? this.head
        const deployed = this.code.get(address.toLowerCase() as Address)
        return deployed !== undefined && n >= deployed ? '0x6080' : '0x'
      }
      case 'eth_getLogs': {
        const [f] = params as [{ fromBlock: Hex; toBlock: Hex } & Filter]
        const from = BigInt(f.fromBlock)
        const to = BigInt(f.toBlock)
        this.ranges.push([from, to])
        this.maxInFlight = Math.max(this.maxInFlight, ++this.inFlight)
        try {
          if (this.delayMs)
            await new Promise((resolve, reject) => {
              const timer = setTimeout(resolve, this.delayMs)
              signal?.addEventListener('abort', () => {
                clearTimeout(timer)
                this.aborted++
                reject(signal.reason)
              })
            })
        } finally {
          this.inFlight--
        }
        if (to - from + 1n > this.maxRange)
          throw { code: -32602, message: this.rangeMessage.replace('{n}', String(this.maxRange)) }
        return this.match(from, to, f)
      }
      case 'eth_queryLogs': {
        if (this.queryPage === undefined) throw { code: -32601, message: 'Method not found' }
        const [q] = params as [
          { order: 'asc' | 'desc'; fromBlock: Hex; toBlock: Hex; filter?: Filter; fields: { blocks?: string[] } },
        ]
        const desc = q.order === 'desc'
        const [lo, hi] = desc ? [BigInt(q.toBlock), BigInt(q.fromBlock)] : [BigInt(q.fromBlock), BigInt(q.toBlock)]
        const cursor = desc ? (hi - this.queryPage + 1n > lo ? hi - this.queryPage + 1n : lo) : lo + this.queryPage - 1n < hi ? lo + this.queryPage - 1n : hi
        this.ranges.push(desc ? [cursor, hi] : [lo, cursor])
        // Only the fields the indexer asks for: no `removed` or `blockTimestamp`
        const logs = this.match(desc ? cursor : lo, desc ? hi : cursor, q.filter ?? {}).map(
          ({ removed: _r, blockTimestamp: _t, ...l }: Record<string, unknown>) => l as { blockNumber: Hex },
        )
        if (desc) logs.reverse()
        const numbers = [...new Set(logs.map((l) => l.blockNumber))]
        return {
          data: { logs, ...(q.fields.blocks ? { blocks: numbers.map((n) => ({ number: n, timestamp: toHex(timestampOf(BigInt(n))) })) } : {}) },
          cursorBlock: { number: toHex(cursor), hash: hashOf(cursor) },
        }
      }
      default:
        throw { code: -32601, message: `method ${method} not found` }
    }
  }

  private match(from: bigint, to: bigint, f: Filter) {
    const addresses = f.address
      ? (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase())
      : undefined
    return this.logs
      .filter((l) => l.block >= from && l.block <= to && l.block <= this.head)
      .filter((l) => !addresses || addresses.includes(l.address.toLowerCase()))
      .filter((l) =>
        (f.topics ?? []).every((t, i) => {
          if (t === null || t === undefined) return true
          const want = (Array.isArray(t) ? t : [t]).map((x) => x.toLowerCase())
          return l.topics[i] !== undefined && want.includes(l.topics[i]!.toLowerCase())
        }),
      )
      .sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1))
      .map((l) => ({
        address: l.address,
        topics: l.topics,
        data: l.data,
        blockNumber: toHex(l.block),
        blockHash: hashOf(l.block),
        logIndex: toHex(l.logIndex),
        transactionHash: pad(toHex(l.block * 1000n + BigInt(l.logIndex)), { size: 32 }),
        transactionIndex: '0x0',
        removed: false,
        ...(this.logTimestamps ? { blockTimestamp: toHex(timestampOf(l.block)) } : {}),
      }))
  }

  client(url = 'mock://rpc') {
    const transport = custom(
      {
        request: ({ method, params }: { method: string; params?: unknown[] }, o?: { signal?: AbortSignal }) =>
          this.request(method, params, o?.signal),
      },
      { retryCount: 0 },
    )
    const client = createClient({ transport })
    ;(client.transport as { url?: string }).url = url
    return client
  }
}
