import { formatEther } from 'viem'

import type { FromWorker, Params, ToWorker } from './scan.worker'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const form = $<HTMLFormElement>('form')
const status = $('status')
const bar = $<HTMLProgressElement>('bar')
const list = $('list')
const count = $('count')

const DEFAULTS: Params = {
  rpcUrl: 'https://rpc.mevblocker.io',
  token: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', // WETH
  recipient: '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640', // Uniswap v3 USDC/WETH 0.05% pool
  // Filled in from the RPC below: about two days back
  fromBlock: '',
}

// URL query parameters override the defaults (used by the e2e test)
const query = new URLSearchParams(location.search)
for (const key of Object.keys(DEFAULTS) as (keyof Params)[]) {
  const input = form.elements.namedItem(key) as HTMLInputElement
  input.value = query.get(key) ?? localStorage.getItem(`example:${key}`) ?? DEFAULTS[key]
}

// No start block yet: about two days back (12 s blocks), fixed once chosen so later runs resume
const fromBlock = form.elements.namedItem('fromBlock') as HTMLInputElement
if (!fromBlock.value) {
  const rpcUrl = (form.elements.namedItem('rpcUrl') as HTMLInputElement).value
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
  })
  fromBlock.value = String(BigInt((await res.json()).result) - 14_400n)
}

const params = (): Params => {
  const data = new FormData(form)
  const p = Object.fromEntries(
    (Object.keys(DEFAULTS) as (keyof Params)[]).map((k) => [k, String(data.get(k) ?? '')]),
  ) as unknown as Params
  for (const [k, v] of Object.entries(p)) localStorage.setItem(`example:${k}`, v)
  return p
}

const worker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' })
const send = (m: ToWorker) => worker.postMessage(m)

worker.onmessage = ({ data: m }: MessageEvent<FromWorker>) => {
  if (m.type === 'error') {
    status.textContent = m.message
    document.body.dataset.status = 'error'
    return
  }
  const s = m.snapshot
  document.body.dataset.status = s.status
  bar.value = s.progress
  const pct = Math.floor(s.progress * 100)
  status.textContent =
    s.status === 'idle'
      ? 'Nothing saved yet. Press Start.'
      : s.status === 'error'
        ? s.error ?? 'Error'
        : `${s.status} · ${pct}% · blocks ${s.scannedDownTo ?? '–'} to ${s.finalizedHead ?? '–'}` +
          (s.floor !== undefined ? ` · floor ${s.floor}` : '')
  count.textContent = String(s.entries.length)
  // The newest 200: a busy address can have tens of thousands
  list.replaceChildren(
    ...s.entries.slice(0, 200).map((e) => {
      const li = document.createElement('li')
      const when = e.timestamp ? new Date(Number(e.timestamp) * 1000).toISOString().slice(0, 16).replace('T', ' ') : ''
      li.textContent = `${when}  block ${e.blockNumber}  ${formatEther(e.value.value)} from ${e.value.from}`
      return li
    }),
  )
}

form.addEventListener('submit', (e) => {
  e.preventDefault()
  send({ type: 'start', params: params() })
})
$('stop').addEventListener('click', () => send({ type: 'stop' }))
$('reset').addEventListener('click', () => send({ type: 'reset', params: params() }))

// Show what's saved right away; scanning waits for Start (unless ?autostart)
send({ type: 'read', params: params() })
if (query.has('autostart')) send({ type: 'start', params: params() })
