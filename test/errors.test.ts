import { describe, expect, it } from 'vitest'

import { classifyLogError, rangeHint } from '../src/errors'

// Messages seen from public RPCs (eth_getLogs over 1M blocks), November 2026
const samples: [string, bigint | undefined][] = [
  [
    'You can make eth_getLogs requests with up to a 10 block range. Based on your parameters, this block range should work: [0x1000000, 0x1000009]',
    10n,
  ],
  [
    'query returned more than 10000 results. Try with this block range [0x10, 0x2f].',
    32n,
  ],
  ['range 1000000 exceeds limit of 10000', 10_000n],
  ['eth_getLogs is limited to 0 - 50 blocks range', 50n],
  ['eth_getLogs is limited to a 10,000 range', 10_000n],
  ["Invalid eth_getLogs request. 'fromBlock'-'toBlock' range too large. Max range: 800", 800n],
  ['You can make eth_getLogs requests with up to a 2K block range and no limit on the response size', 2_000n],
  ['ranges over 100 blocks are not supported on free plan', 100n],
  ['block range greater than 2000 max', 2_000n],
  ['exceed maximum block range: 50000', 50_000n],
  ['block range is too wide', undefined],
  ['query returned more than 10000 results', undefined],
]

describe('rangeHint', () => {
  it.each(samples)('%s', (message, expected) => {
    expect(rangeHint(message)).toBe(expected)
  })
})

describe('classifyLogError', () => {
  it('treats every range message as a range error', () => {
    for (const [message] of samples) expect(classifyLogError({ message })).toBe('range')
  })

  it.each([
    'Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode',
    'method not available',
    'missing trie node: state is pruned',
    'unauthorized: invalid api key',
  ])('refused: %s', (message) => {
    expect(classifyLogError({ message })).toBe('refused')
  })

  it('treats 429s and unknown errors as temporary', () => {
    expect(classifyLogError({ message: 'Rate limit exceeded', code: 429 })).toBe('temporary')
    expect(classifyLogError({ message: 'block range extends beyond current head block' })).toBe('temporary')
    expect(classifyLogError({ message: 'Rate limited', status: 429 })).toBe('temporary')
    expect(classifyLogError({ message: 'upstream timeout' })).toBe('temporary')
    expect(classifyLogError({ message: 'method x not found', code: -32601 })).toBe('refused')
  })
})
