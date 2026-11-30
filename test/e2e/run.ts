// The example app in headless Chromium against a mock RPC. `--real` also scans a day of WETH
// transfers on Mainnet (MEV Blocker).
import { createServer as createHttpServer } from 'node:http'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { type Browser, type Page, chromium } from 'playwright-core'
import { type Address, getAddress } from 'viem'
import { createServer as createViteServer } from 'vite'

import { MockChain } from '../mock-chain'

const TOKEN = getAddress('0x1111111111111111111111111111111111111111')
const ALICE = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
const BOB = getAddress('0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb')

const assert = (ok: unknown, message: string) => {
  if (!ok) throw new Error(`FAILED: ${message}`)
  console.log(`  ✓ ${message}`)
}

const chain = new MockChain({
  head: 200_000n,
  maxRange: 5_000n,
  rangeMessage: 'range 1000000 exceeds limit of {n}',
})
chain.delayMs = 15
const TRANSFER_BLOCKS = [20_500n, 61_000n, 99_999n, 140_000n, 199_000n, 199_995n]
for (const b of TRANSFER_BLOCKS) chain.addTransfer(b, TOKEN, BOB, ALICE, b * 10n ** 15n)
chain.addTransfer(150_000n, TOKEN, ALICE, BOB, 1n) // to someone else
const FLOOR = 20_000n

const rpc = createHttpServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-headers', 'content-type')
  if (req.method === 'OPTIONS') return res.end()
  let body = ''
  for await (const chunk of req) body += chunk
  const calls = JSON.parse(body)
  const one = async (c: { id: number; method: string; params: unknown[] }) => {
    try {
      return { jsonrpc: '2.0', id: c.id, result: await chain.request(c.method, c.params) }
    } catch (e) {
      return { jsonrpc: '2.0', id: c.id, error: e }
    }
  }
  const out = Array.isArray(calls) ? await Promise.all(calls.map(one)) : await one(calls)
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(out))
})
await new Promise<void>((r) => rpc.listen(0, r))
const rpcUrl = `http://127.0.0.1:${(rpc.address() as { port: number }).port}`

const vite = await createViteServer({
  root: join(import.meta.dirname, '../../examples/browser'),
  logLevel: 'warn',
  server: { port: 0, host: '127.0.0.1' },
})
await vite.listen()
const appUrl = vite.resolvedUrls!.local[0]!

function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH
  const dir = join(homedir(), '.cache/ms-playwright')
  const dirs = (existsSync(dir) ? readdirSync(dir) : []).sort((x, y) =>
    x.startsWith('chromium_headless_shell') ? -1 : y.startsWith('chromium_headless_shell') ? 1 : 0,
  )
  for (const d of dirs) {
    const p = join(dir, d, d.startsWith('chromium_headless_shell') ? 'chrome-headless-shell-linux64/chrome-headless-shell' : 'chrome-linux64/chrome')
    if (d.startsWith('chromium') && existsSync(p)) return p
  }
  return undefined
}

const url = (p: Record<string, string>) => `${appUrl}?${new URLSearchParams(p)}`
const mockParams = { rpcUrl, token: TOKEN, recipient: ALICE, fromBlock: String(FLOOR) }

const status = (page: Page) => page.evaluate(() => document.body.dataset.status)
const waitStatus = (page: Page, s: string[], timeout = 60_000) =>
  page.waitForFunction((s) => s.includes(document.body.dataset.status ?? ''), s, { timeout })
const items = (page: Page) => page.$$eval('#list li', (li) => li.map((l) => l.textContent ?? ''))

let browser: Browser | undefined
try {
  const executablePath = chromiumPath()
  browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}) })
  const context = await browser.newContext()
  const expectedBlocks = TRANSFER_BLOCKS.filter((b) => b >= FLOOR)

  console.log('two tabs start at once')
  const a = await context.newPage()
  a.on('pageerror', (e) => console.error('page A error:', e))
  await a.goto(url({ ...mockParams, autostart: '1' }))
  await waitStatus(a, ['scanning'])
  const b = await context.newPage()
  await b.goto(url({ ...mockParams, autostart: '1' }))
  await waitStatus(b, ['following', 'done'])
  assert((await status(b)) === 'following', 'the second tab follows the first')
  await waitStatus(a, ['done'])
  await waitStatus(b, ['done'])
  const listA = await items(a)
  assert(listA.length === expectedBlocks.length, `found ${expectedBlocks.length} transfers`)
  assert(listA[0]!.includes(`block ${expectedBlocks.at(-1)}`), 'newest first, including the tip window')
  assert(JSON.stringify(await items(b)) === JSON.stringify(listA), 'both tabs show the same result')
  const saved = chain.ranges.filter(([, y]) => y <= chain.finalized!)
  const keys = saved.map(([x, y]) => `${x}-${y}`)
  assert(new Set(keys).size === keys.length, `no saved range fetched twice (${chain.ranges.length} eth_getLogs)`)
  assert(chain.ranges.some(([x, y]) => y - x + 1n === 5_000n), "shrank to the RPC's 5,000-block hint")

  console.log('reload')
  await b.close()
  chain.head += 1_000n
  chain.ranges = []
  await a.goto(url(mockParams))
  await waitStatus(a, ['saved'])
  assert((await items(a)).length === expectedBlocks.length - 1, 'shows the saved scan before fetching (tip excluded)')
  assert(chain.ranges.length === 0, 'reading the saved scan makes no requests')
  await a.click('button[type=submit]')
  await waitStatus(a, ['done'])
  assert(
    chain.ranges.every(([x]) => x > 199_990n),
    `resumed with only new blocks (${chain.ranges.length} eth_getLogs)`,
  )

  console.log('stop and start again')
  await a.click('#reset')
  await waitStatus(a, ['idle'])
  chain.delayMs = 40
  chain.ranges = []
  await a.click('button[type=submit]')
  await a.waitForFunction(() => Number(document.getElementById('count')?.textContent) >= 2)
  await a.click('#stop')
  await waitStatus(a, ['aborted'])
  const before = chain.ranges.length
  await a.click('button[type=submit]')
  await waitStatus(a, ['done'])
  assert((await items(a)).length === expectedBlocks.length, 'finishes the scan')
  const resumed = chain.ranges.slice(before).filter(([, y]) => y <= chain.finalized!)
  const fetched = new Set(chain.ranges.slice(0, before).map(([x, y]) => `${x}-${y}`))
  const again = resumed.filter(([x, y]) => fetched.has(`${x}-${y}`))
  // The chunk in flight when it stopped wasn't saved
  assert(again.length <= 1, `resumes without fetching saved ranges again (${again.length} refetched)`)

  console.log('the scanning tab closes')
  await a.click('#reset')
  await waitStatus(a, ['idle'])
  await a.click('button[type=submit]')
  await waitStatus(a, ['scanning'])
  const c = await context.newPage()
  await c.goto(url({ ...mockParams, autostart: '1' }))
  await waitStatus(c, ['following'])
  await a.close()
  await waitStatus(c, ['scanning'])
  assert(true, 'the following tab takes over')
  await waitStatus(c, ['done'])
  assert((await items(c)).length === expectedBlocks.length, 'and finishes the scan')
  await c.close()

  if (process.argv.includes('--real')) {
    console.log('real RPC: WETH into the Uniswap v3 USDC/WETH pool, the last day (MEV Blocker)')
    const page = await context.newPage()
    page.on('pageerror', (e) => console.error('page error:', e))
    const real = {
      rpcUrl: 'https://rpc.mevblocker.io',
      token: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2' as Address,
      recipient: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640' as Address,
      fromBlock: String(BigInt(await (await fetch('https://rpc.mevblocker.io', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      })).json().then((j: { result: string }) => j.result)) - 7_200n),
      autostart: '1',
    }
    const t0 = Date.now()
    await page.goto(url(real))
    await waitStatus(page, ['done', 'error'], 300_000)
    const text = await page.textContent('#status')
    assert((await status(page)) === 'done', `real scan finished in ${((Date.now() - t0) / 1000).toFixed(1)}s: ${text}`)
    console.log(`    ${await page.textContent('#count')} transfers`)
    for (const line of (await items(page)).slice(0, 3)) console.log(`    ${line}`)
  }
  console.log('\nall e2e checks passed')
} finally {
  await browser?.close()
  await vite.close()
  rpc.close()
}
