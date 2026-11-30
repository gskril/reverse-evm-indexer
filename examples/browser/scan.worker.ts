// Runs the scan off the main thread: timers in a dedicated worker aren't throttled like a
// background tab's, so a long scan keeps going. The library's lock makes sure only one tab
// scans; the others follow it.
import { http, createPublicClient, getAddress, parseAbiItem } from 'viem'

import { type Snapshot, createReverseIndexer } from '../../src'

const transfer = parseAbiItem('event Transfer(address indexed from, address indexed to, uint256 value)')

export interface Params {
  rpcUrl: string
  token: string
  recipient: string
  /** ISO date: nothing older is scanned. */
  since: string
}

export type ToWorker =
  | { type: 'read'; params: Params }
  | { type: 'start'; params: Params }
  | { type: 'stop' }
  | { type: 'reset'; params: Params }

export interface Transfer {
  from: string
  value: bigint
}

export type FromWorker = { type: 'snapshot'; snapshot: Snapshot<Transfer> } | { type: 'error'; message: string }

const post = (m: FromWorker) => self.postMessage(m)

function indexerFor(p: Params) {
  const token = getAddress(p.token)
  const recipient = getAddress(p.recipient)
  const client = createPublicClient({ transport: http(p.rpcUrl, { retryCount: 0, timeout: 30_000 }) })
  return createReverseIndexer({
    // One stored scan per (chain, token, recipient)
    id: `example:transfers:1:${token}:${recipient}`,
    version: 1,
    client,
    address: token,
    event: transfer,
    args: { to: recipient },
    floor: { timestamp: new Date(p.since) },
    timestamps: true,
    map: (log) => ({ from: log.args.from!, value: log.args.value! }),
  })
}

let running: AbortController | undefined

self.onmessage = async ({ data: m }: MessageEvent<ToWorker>) => {
  try {
    if (m.type === 'stop') return running?.abort()
    if (m.type === 'read') return post({ type: 'snapshot', snapshot: await indexerFor(m.params).read() })
    if (m.type === 'reset') {
      running?.abort()
      const ix = indexerFor(m.params)
      await ix.reset()
      return post({ type: 'snapshot', snapshot: await ix.read() })
    }
    running?.abort()
    const ctrl = new AbortController()
    running = ctrl
    const result = await indexerFor(m.params).run({
      signal: ctrl.signal,
      onProgress: (snapshot) => post({ type: 'snapshot', snapshot }),
    })
    post({ type: 'snapshot', snapshot: result })
  } catch (e) {
    post({ type: 'error', message: e instanceof Error ? e.message : String(e) })
  }
}
