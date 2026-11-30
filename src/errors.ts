// How a failed RPC call is handled. Range errors shrink the chunk, refusals end the scan, and
// anything else (timeouts, 429s, odd errors) is retried.

export type LogErrorKind = 'range' | 'refused' | 'temporary'

export interface ErrorInfo {
  readonly code?: number | undefined
  readonly status?: number | undefined
  /** Every message in the error's `cause` chain, joined with " | ". */
  readonly message: string
}

/** viem nests the transport's error several `cause`s deep: collect codes and messages from all. */
export function errorInfo(e: unknown): ErrorInfo {
  const chain: unknown[] = []
  for (let cur = e, i = 0; cur && i < 10; i++) {
    chain.push(cur)
    cur = (cur as { cause?: unknown }).cause
  }
  const find = (key: 'code' | 'status') =>
    chain
      .map((c) => (c as Record<string, unknown>)[key])
      .find((v): v is number => typeof v === 'number')
  const messages = chain.flatMap((c) => {
    const x = c as Record<string, unknown>
    return [x.details, x.shortMessage, x.message].filter(
      (m): m is string => typeof m === 'string' && m.length > 0,
    )
  })
  return { code: find('code'), status: find('status'), message: messages.join(' | ') || String(e) }
}

const RANGE =
  /block range|max(imum)? (block )?range|range (is )?too (large|wide|big)|ranges? (over|greater)|limited to|exceed(s|ed)? .*(range|blocks|results|limit)|exceeds? (the )?limit|too many (results|logs|blocks)|query returned more than|response size|log response|should work: \[/i
const REFUSED =
  /4444|pruned|history (is )?(not )?available|archive|not supported|method not (found|available)|not allowed|not whitelisted|does not exist|personal token|api key|unauthorized/i

export function classifyLogError(info: ErrorInfo): LogErrorKind {
  if (info.status === 429 || info.code === 429) return 'temporary'
  // Before REFUSED: "ranges over 100 blocks are not supported" is a range limit, not a refusal
  if (RANGE.test(info.message)) return 'range'
  if (REFUSED.test(info.message) || info.code === -32601) return 'refused'
  return 'temporary'
}

const num = (digits: string, k: string | undefined) => {
  const n = BigInt(digits.replace(/[,_]/g, ''))
  return k ? n * 1000n : n
}

/**
 * The largest block range the RPC said it accepts, when its error names one. Messages seen from
 * public RPCs:
 *
 * - "Based on your parameters, this block range should work: [0x1000000, 0x1000009]" (Alchemy, Blast)
 * - "query returned more than 10000 results. Try with this block range [0x…, 0x…]." (Infura)
 * - "range 1000000 exceeds limit of 10000" (MEV Blocker)
 * - "eth_getLogs is limited to 0 - 50 blocks range" (1RPC)
 * - "eth_getLogs is limited to a 10,000 range" (QuickNode)
 * - "'fromBlock'-'toBlock' range too large. Max range: 800" (Cloudflare)
 * - "You can make eth_getLogs requests with up to a 2K block range" (Alchemy)
 * - "ranges over 100 blocks are not supported on free plan" (dRPC)
 * - "block range greater than 2000 max" (Flashbots)
 */
export function rangeHint(message: string): bigint | undefined {
  const hex = /\[\s*(0x[0-9a-f]+)\s*,\s*(0x[0-9a-f]+)\s*\]/i.exec(message)
  if (hex?.[1] && hex[2]) {
    const size = BigInt(hex[2]) - BigInt(hex[1]) + 1n
    return size > 0n ? size : undefined
  }
  const patterns = [
    // "limit of 10000", "limited to a 10,000", "limited to 0 - 50", "Max range: 800"
    /\b(?:limit(?:ed)?(?: of| to| is)?|max(?:imum)?(?: block)?(?: range)?(?: is| of)?)\s*:?\s*(?:a |an |the )?(?:0\s*-\s*)?(\d[\d,_]*)\s*(k)?\b/i,
    // "100 blocks", "2K block range"
    /(\d[\d,_]*)\s*(k)?\s*blocks?\b/i,
    // "2000 max"
    /(\d[\d,_]*)\s*(k)?\s*max\b/i,
  ]
  for (const re of patterns) {
    const m = re.exec(message)
    if (m?.[1]) {
      const n = num(m[1], m[2])
      if (n > 0n) return n
    }
  }
  return undefined
}

/** The RPC's own words when it sent any, else viem's summary. One line, at most 300 characters. */
export function shortMessage(e: unknown): string {
  const x = e as { details?: unknown; shortMessage?: unknown; message?: unknown } | undefined
  const m =
    typeof x?.details === 'string' && x.details
      ? x.details
      : typeof x?.shortMessage === 'string'
        ? x.shortMessage
        : typeof x?.message === 'string'
          ? x.message
          : String(e)
  return (m.split('\n')[0] ?? '').slice(0, 300)
}

export const isAbort = (e: unknown) =>
  e instanceof Error && (e.name === 'AbortError' || e.name === 'TimeoutError')
