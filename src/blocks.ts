// Finding a floor: the block a contract was deployed in, by binary search (about 25 requests on
// Mainnet). Find it once and keep it; pass the number as `floor`.
import type { Address, Client } from 'viem'
import { getBlockNumber, getCode } from 'viem/actions'

/**
 * The block a contract was deployed in: the first block where it has code, searching up to
 * `latest`. No code at `latest` gives `latest + 1` (deployed later, or not a contract). This
 * reads old state, so it needs an RPC that serves it (an archive node).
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
