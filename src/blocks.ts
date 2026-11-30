// Finding a floor block: the first block at or after a time, or the block a contract was
// deployed in. Both are binary searches, about 25 requests on Mainnet.
import type { Address, Client } from 'viem'
import { getBlock, getBlockNumber, getCode } from 'viem/actions'

/** The first block whose timestamp is at or after `timestamp` (seconds, or a Date). */
export async function findBlockByTimestamp(
  client: Client,
  timestamp: bigint | number | Date,
  opts: { latest?: bigint } = {},
): Promise<bigint> {
  const target =
    timestamp instanceof Date ? BigInt(Math.floor(timestamp.getTime() / 1000)) : BigInt(timestamp)
  const latest = opts.latest ?? (await getBlockNumber(client, { cacheTime: 0 }))
  const time = async (n: bigint) => (await getBlock(client, { blockNumber: n })).timestamp
  if ((await time(latest)) < target) return latest
  let lo = 0n
  let hi = latest
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if ((await time(mid)) < target) lo = mid + 1n
    else hi = mid
  }
  return lo
}

/**
 * The block a contract was deployed in: the first block where it has code. This reads old
 * state, so it needs an RPC that serves it (an archive node); most RPCs that serve old logs do.
 */
export async function findDeploymentBlock(
  client: Client,
  address: Address,
  opts: { latest?: bigint } = {},
): Promise<bigint> {
  const latest = opts.latest ?? (await getBlockNumber(client, { cacheTime: 0 }))
  const hasCode = async (n: bigint) => {
    const code = await getCode(client, { address, blockNumber: n })
    return code !== undefined && code !== '0x'
  }
  if (!(await hasCode(latest))) throw new Error(`No contract at ${address}`)
  let lo = 0n
  let hi = latest
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if (await hasCode(mid)) hi = mid
    else lo = mid + 1n
  }
  return lo
}
