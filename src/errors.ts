export type LogErrorKind = 'range' | 'refused' | 'temporary'

export interface ErrorInfo {
  readonly code?: number | undefined
  readonly status?: number | undefined
  readonly message: string
  readonly timeout?: boolean
}

/** The error and its `cause` chain: viem nests the transport's error. */
export function causes(e: unknown): unknown[] {
  const chain: unknown[] = []
  for (let cur = e, i = 0; cur && i < 10; i++) {
    chain.push(cur)
    cur = (cur as { cause?: unknown }).cause
  }
  return chain
}

/** Codes and messages from the whole `cause` chain. */
export function errorInfo(e: unknown): ErrorInfo {
  const chain = causes(e)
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
  return {
    code: find('code'),
    status: find('status'),
    message: messages.join(' | ') || String(e),
    ...(isTimeout(e) ? { timeout: true } : {}),
  }
}

const RANGE =
  /block range|max(imum)? (block )?range|range (is )?too (large|wide|big)|ranges? (over|greater)|limited to|exceed(s|ed)? .*(range|blocks|results|limit)|exceeds? (the )?limit|too many (results|logs|blocks)|query returned more than|response size|log response|should work: \[/i
const BEHIND = /beyond (the )?(current )?head|header not found|unknown block/i
const REFUSED =
  /4444|pruned|history (is )?(not )?available|archive|not supported|method not (found|available)|not allowed|not whitelisted|does not exist|personal token|api key|unauthorized/i

export function classifyLogError(info: ErrorInfo): LogErrorKind {
  // Before the patterns: a timeout's message has the URL, which may say "archive"
  if (info.timeout || info.status === 429 || info.code === 429) return 'temporary'
  // A node behind the others: "block range extends beyond current head block" isn't a range limit
  if (BEHIND.test(info.message)) return 'temporary'
  // Before REFUSED: "ranges over 100 blocks are not supported" is a range limit, not a refusal
  if (RANGE.test(info.message)) return 'range'
  if (REFUSED.test(info.message) || info.code === -32601) return 'refused'
  return 'temporary'
}

const num = (digits: string, k: string | undefined) => {
  const n = BigInt(digits.replace(/[,_]/g, ''))
  return k ? n * 1000n : n
}

/** The largest block range the RPC's error says it accepts. Examples in test/errors.test.ts. */
export function rangeHint(message: string): bigint | undefined {
  const hex = /\[\s*(0x[0-9a-f]+)\s*,\s*(0x[0-9a-f]+)\s*\]/i.exec(message)
  if (hex?.[1] && hex[2]) {
    const size = BigInt(hex[2]) - BigInt(hex[1]) + 1n
    return size > 0n ? size : undefined
  }
  const patterns = [
    /\b(?:limit(?:ed)?(?: of| to| is)?|max(?:imum)?(?: block)?(?: range)?(?: is| of)?)\s*:?\s*(?:a |an |the )?(?:0\s*-\s*)?(\d[\d,_]*)\s*(k)?\b/i,
    /(\d[\d,_]*)\s*(k)?\s*blocks?\b/i,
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

/** The RPC's own words if any, else viem's summary: one line, at most 300 characters. */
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

const named = (e: unknown, name: string) =>
  causes(e).some((c) => (c as { name?: unknown }).name === name)

export const isAbort = (e: unknown) => named(e, 'AbortError')
/** viem's request timeout. */
export const isTimeout = (e: unknown) => named(e, 'TimeoutError')
