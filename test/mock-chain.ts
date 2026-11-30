// An in-memory chain behind a viem custom transport: blocks, logs, contract code, an RPC range
// limit, and injected failures. Also served over HTTP for the browser e2e test.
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
export const createdEvent = parseAbiItem('event Created(address indexed by)')

export interface MockLog {
  block: bigint
  logIndex: number
  address: Address
  topics: Hex[]
  data: Hex
}

export interface RpcFailure {
  code?: number
  /** An HTTP status, as from a failed fetch. */
  status?: number
  message: string
}

export interface MockChainOptions {
  head: bigint
  /** How far finalized trails the head. `undefined` means no finalized tag. */
  finalityDepth?: bigint | undefined
  /** Largest eth_getLogs range served. */
  maxRange?: bigint
  /** The error for a range over maxRange. `{n}` is replaced with maxRange. */
  rangeMessage?: string
  /** Put blockTimestamp in each log, as some nodes do. */
  logTimestamps?: boolean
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
  logs: MockLog[] = []
  code = new Map<Address, bigint>()
  /** Calls by method. */
  calls: Record<string, number> = {}
  /** eth_getLogs ranges, in call order. */
  ranges: [bigint, bigint][] = []
  /** Failures queued per method, used in order. */
  failures: Record<string, RpcFailure[]> = {}
  /** Delay each eth_getLogs by this many ms. */
  delayMs = 0

  constructor(o: MockChainOptions) {
    this.head = o.head
    this.finalityDepth = 'finalityDepth' in o ? o.finalityDepth : 10n
    this.maxRange = o.maxRange ?? 10n ** 12n
    this.rangeMessage = o.rangeMessage ?? 'block range is too wide'
    this.logTimestamps = o.logTimestamps ?? false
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

  addCreated(block: bigint, address: Address, by: Address) {
    const logIndex = this.logs.filter((l) => l.block === block).length
    this.logs.push({
      block,
      logIndex,
      address,
      topics: encodeEventTopics({ abi: [createdEvent], args: { by } }) as Hex[],
      data: '0x',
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

  /** Returns a JSON-RPC result, or throws `{ code, message }`. */
  async request(method: string, params: unknown[] = []): Promise<unknown> {
    this.calls[method] = (this.calls[method] ?? 0) + 1
    const failure = this.failures[method]?.shift()
    if (failure) throw failure
    switch (method) {
      case 'eth_chainId':
        return '0x1'
      case 'eth_blockNumber':
        return toHex(this.head)
      case 'eth_getBlockByNumber': {
        const n = this.resolveTag(params[0] as string)
        if (n === undefined) throw { code: -32602, message: `invalid block tag ${params[0]}` }
        if (n > this.head) return null
        return this.block(n)
      }
      case 'eth_getCode': {
        const [address, tag] = params as [Address, string]
        const n = this.resolveTag(tag) ?? this.head
        const deployed = this.code.get(address.toLowerCase() as Address)
        return deployed !== undefined && n >= deployed ? '0x6080' : '0x'
      }
      case 'eth_getLogs': {
        const [f] = params as [
          { fromBlock: Hex; toBlock: Hex; address?: Address | Address[]; topics?: (Hex | Hex[] | null)[] },
        ]
        const from = BigInt(f.fromBlock)
        const to = BigInt(f.toBlock)
        this.ranges.push([from, to])
        if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs))
        if (to - from + 1n > this.maxRange)
          throw { code: -32602, message: this.rangeMessage.replace('{n}', String(this.maxRange)) }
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
      default:
        throw { code: -32601, message: `method ${method} not found` }
    }
  }

  client(url = 'mock://rpc') {
    const transport = custom(
      {
        request: ({ method, params }: { method: string; params?: unknown[] }) =>
          this.request(method, params),
      },
      { retryCount: 0 },
    )
    const client = createClient({ transport })
    // custom transports have no URL; give one so the chunk size is keyed like an http client's
    ;(client.transport as { url?: string }).url = url
    return client
  }
}
