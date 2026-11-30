import type { Address, Client } from 'viem'
import { getBlockNumber, getCode } from 'viem/actions'

/**
 * The first block where `address` has code, by binary search (needs an archive RPC). No code at
 * `latest` gives `latest + 1`.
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
  if (!(await hasCode(latest))) return latest + 1n
  let lo = 0n
  let hi = latest
  while (lo < hi) {
    const mid = (lo + hi) / 2n
    if (await hasCode(mid)) hi = mid
    else lo = mid + 1n
  }
  return lo
}
