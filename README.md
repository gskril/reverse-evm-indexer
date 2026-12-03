<img src="assets/icon.svg" width="64" height="64" alt="">

# reverse-evm-indexer

Index EVM logs in the browser, newest first, using only an RPC URL the user provides. Built for privacy-focused apps that have no backend indexer.

- **Newest first.** Scans back from the chain tip, so recent activity shows up in the first few requests.
- **Resumable.** Every chunk is saved to IndexedDB along with its checkpoint in one transaction. A scan can stop anywhere (closed tab, refused RPC), and the next run fetches only new blocks before carrying on down.
- **Reorg-free.** Only finalized blocks are saved. The blocks above the finalized block (the tip window) are fetched fresh on every run and never stored. A reorg during a run can briefly show an orphaned tip entry; the next run replaces it.
- **Works with any RPC.** Range errors and `eth_getLogs` timeouts shrink the chunk tenfold (1M, 100k, 10k…), or straight to the limit the RPC names in its error message. Temporary errors are retried for about a minute. Refusals (pruned node, no archive access) end the run with a readable message.
- **Several ranges at once.** Up to 8 `eth_getLogs` requests are in flight, saved strictly in order. 429s and other temporary errors halve the number; it grows back one at a time as requests succeed, and is remembered per RPC.
- **Uses `eth_queryLogs` on Monad where it exists.** While [MIP-16](https://github.com/monad-xyz/MIPs/blob/main/MIPs/MIP-16.md) is a draft, it's only tried on Monad mainnet and testnet. RPCs that serve it (e.g. `rpc2.monad.xyz`) size each page themselves and return block timestamps with the logs. A Monad RPC that refuses (or fails) the first request, a single try, gets `eth_getLogs` from then on. An RPC that has served it and fails later gets `eth_getLogs` for the rest of that pass.
- **One scan per origin.** A Web Lock lets one tab or worker scan an id. Others follow its progress over a BroadcastChannel and take over if it stops.
- **Versioned.** If you bump `version`, the old version's data is deleted and the scan re-indexes from scratch.

Its only dependency is `viem` 2.57.9 or later (a peer dependency).

## Install

```sh
npm install reverse-evm-indexer viem
```

Every push to `main` and every PR also publishes a preview build through [pkg.pr.new](https://pkg.pr.new): `npm install https://pkg.pr.new/gskril/reverse-evm-indexer@<commit>` (or `@main`, or `@<PR number>`).

## Usage

```ts
import { createReverseIndexer } from 'reverse-evm-indexer'
import { createPublicClient, http, parseAbiItem } from 'viem'

const indexer = createReverseIndexer({
  id: `my-app:registrations:${chainId}`,  // names the stored scan; include the chain id
  version: 1,                             // a positive integer; bump when `map` or the filter changes
  client: createPublicClient({ transport: http(userRpcUrl, { retryCount: 0 }) }),
  address: registrar,
  event: parseAbiItem('event NameRegistered(string label, bytes32 indexed labelhash, address indexed owner, uint256 expires)'),
  args: { owner: user },
  floor: 16_925_608n,                     // the lowest block scanned (see findDeploymentBlock)
  map: (log) => ({ label: log.args.label!, expires: log.args.expires! }),
  timestamps: true,
})

// What's saved, without touching the RPC
const saved = await indexer.read()

// Scan (or follow another tab's scan). Never rejects for RPC errors: check `status`.
const result = await indexer.run({
  client,                                 // optional: overrides the indexer's client for this run
  signal: controller.signal,
  onProgress: (snapshot) => render(snapshot),
  shouldRun: () => isStillEnabled(),      // optional: asked under the lock before scanning
})
```

### Options

| Option | |
|---|---|
| `id` | Names the scan in storage, e.g. `app:thing:<chainId>:<address>`. |
| `version` | A positive integer, default `1`. Bump it whenever stored entries would come out differently (new `map`, filter or event). |
| `client` | Any viem `Client`. Use `retryCount: 0`: the indexer does its own retries. Optional if you pass one to each `run()`. The learned chunk size is keyed by the transport's URL. |
| `address`, `event`, `args`, `strict` | Passed to `eth_getLogs`, as in viem's `getLogs`. Leave out `event` to get every log from `address`. |
| `floor` | The lowest block scanned, a number. For a contract's deployment block, call `findDeploymentBlock(client, address)` once and keep the result (it needs an archive RPC). The floor also limits forward scans and the tip window. Lowering it later continues the scan down to the new floor. Raising it hides stored entries below it. If it's raised past everything stored, a new range starts at the floor, and lowering it again re-fetches the blocks in between. |
| `map` | Turns a log into the stored value; return `undefined` to skip the log. The value must survive `structuredClone` (bigints are fine). Defaults to the log itself. |
| `stopWhen` | `(entry) => boolean`. Means nothing older than the matching entry is needed, e.g. the event that created the contract you're watching. A match in a saved range ends the scan for good (`complete: true`). A match in the unsaved tip window only skips this run's backward scan. |
| `timestamps` | Read block timestamps for logs that don't include them (`eth_queryLogs` always includes them): one header request per block, 8 at a time, remembered by block hash. If a header can't be read, that range fails and the next run tries again, so saved entries always have their timestamp. |
| `initialChunkSize` | Default `1_000_000n`. |
| `concurrency` | Default `4`. How many `eth_getLogs` requests to send at once with an RPC the scan hasn't learned about yet. |
| `maxConcurrency` | Default `8`. The most requests in flight. `1` scans one range at a time. |
| `fallbackDepth` | Default `96n`. How far behind the tip to treat as final, used only when the RPC's error explicitly says it doesn't know the `finalized` tag (any other failure is retried, then ends the run). This is an assumption, not a guarantee: on chains without real finality, pick a depth you trust. |
| `retries` | Default `8` attempts for temporary errors (1 s, 2 s, 4 s, then 8 s apart). |
| `storage` | For tests: `memoryStorage()`. Default IndexedDB (see [Storage and versions](#storage-and-versions)). |
| `dbName`, `locks` | Default to `reverse-evm-indexer` and `navigator.locks`. Web Locks are required (every current browser has them; Safari since 15.4); without them `run()` ends with an error. |

### Snapshots

`read()`, `run()` and `onProgress` all return a `Snapshot`:

```ts
{
  status: 'idle' | 'saved' | 'scanning' | 'following' | 'done' | 'error' | 'aborted',
  error?: string,               // set exactly when status is 'error', e.g. "Your RPC doesn't serve historical logs: …"
  entries: Entry<T>[],          // newest first, including the unsaved tip window
  floor: bigint,
  latestBlock?, finalizedHead?, scannedDownTo?: bigint,
  complete: boolean,            // the saved scan reached the floor, or stopWhen matched a saved entry
  progress: number,             // 0–1 of the blocks from the floor to the finalized head
}
// Entry<T> = { blockNumber, logIndex, transactionHash, blockHash?, timestamp?, value: T }
```

### Helpers

`findDeploymentBlock(client, address)`, `memoryStorage` (for tests), `classifyLogError`, `errorInfo` and `shortMessage` are exported too.

## Where to run it

**Short version:** run it in a dedicated Web Worker if scans can take more than a few seconds. Otherwise the main thread is fine. Either way, call `run()` as often as you like: the lock makes duplicate scans impossible.

| | |
|---|---|
| **Dedicated Worker (recommended)** | A scan is mostly waiting on the network, so it doesn't need a thread for CPU. The point of a worker is timers. Chrome throttles timers in hidden tabs, so the retry backoff and the IndexedDB work would crawl in a background tab; dedicated workers aren't throttled the same way. IndexedDB, Web Locks and BroadcastChannel all work inside workers. See `examples/browser/scan.worker.ts`. |
| **Main thread** | Fine for short scans or when the tab stays visible. Nothing else changes. |
| **SharedWorker** | Would give one scanner per origin, but Chrome on Android doesn't support it. The lock gets the same result everywhere. |
| **Service Worker** | Don't use one. The browser stops a service worker after about 30 s without events, so a long scan dies partway through. |

How duplicate scans are prevented:

- `run()` asks for the Web Lock `reverse-evm-indexer:<storage key>:<id>` with `ifAvailable`. Whoever gets it scans. The lock covers every version of an id, so an old tab and a freshly deployed one never write at the same time.
- Everyone else becomes a follower:
  - It shows the saved scan right away.
  - It relays the leader's snapshots (status `following`) from a BroadcastChannel.
  - It queues for the lock. When the leader finishes, the follower resolves with the leader's result. If the leader's tab closes, its run is aborted or it fails (perhaps its RPC's fault), the lock frees up and the follower carries on from the last saved chunk with its own RPC.
  - The leader's last message can arrive after the lock frees. Then the follower runs once itself: a quick refresh that fetches only the tip window and any newly finalized blocks. A leader scanning to a different floor is ignored (no progress relayed); the follower runs itself after it.
- `run({ shouldRun })` is asked each time a run gets the lock, before it fetches anything, including a follower taking over. Return false to end it, e.g. when the user turned the feature off in another tab.
- React StrictMode's double effects, two tabs, or a tab plus a worker all end up with one scan.
- Every commit also checks that the stored checkpoint is the one the scan last saw, so a write that slipped past the lock stops with an error instead of overwriting.

Typical wiring (see the example):

```ts
// scan.worker.ts
self.onmessage = async ({ data }) => {
  const result = await indexerFor(data.params).run({
    onProgress: (snapshot) => self.postMessage(snapshot),
  })
  self.postMessage(result)
}
```

Snapshots are structured-cloneable, so they can be posted straight from the worker to the page.

## Storage and versions

- One IndexedDB database (`reverse-evm-indexer` by default) holds every scan:
  - a `checkpoints` store, keyed by namespace;
  - an `entries` store, keyed by `[namespace, block, logIndex]`.
- The namespace is `id + version + the library's storage format`.
- **Your `version` changes:** the first run of the new version saves its own checkpoint, then deletes the old version's checkpoint and entries, and scans from scratch. Only one copy is ever kept. A tab still running the old version gets an error ("A newer version of this scan has replaced this one") instead of writing.
- **The library's storage format changes:** it does the same thing.
- **The database layout itself changes:** opening the database drops every store and recreates it. Tabs still open on the old layout lose their connection, so they can't write over the new data.
- `reset()` deletes every version of an id, holding the lock, so it waits for a running scan to finish. `reset({ when })` asks `when` once it holds the lock and keeps everything if it returns false: use it when the reason to delete might go away while waiting (the user turned the feature back on in another tab).
- The learned chunk size and number of requests in flight are stored for the RPC last used, keyed by a hash of the URL rather than the URL itself, since URLs often contain API keys. Switching RPC starts again from `initialChunkSize` and `concurrency`.
- Each run checks the RPC's chain ID against the client's `chain` (if set) and the chain the scan was saved from, and stops with an error on a mismatch.

## Example

```sh
bun install          # Bun 1.4 or later (lockfile format)
bun run example        # Vite dev server: scan WETH into the Uniswap USDC/WETH pool via MEV Blocker
```

Open two tabs to see one follow the other. Reload mid-scan to see it resume.

## Tests

```sh
bun run test           # unit tests: mock chain + fake-indexeddb
bun run e2e            # the example in headless Chromium against a mock RPC
bun run e2e -- --real  # …plus a real Mainnet scan through MEV Blocker
bun run build          # bundle to dist/ (runs on publish)
```

The e2e test needs Chromium. It uses Playwright's cached browser (`~/.cache/ms-playwright`), or `CHROMIUM_PATH` if set.

## Known limitations

- **Aborting cancels the request in flight only over HTTP.** viem's WebSocket transport ignores the signal: the run still ends at once, but the request completes in the background.
- **`reset()` waits for a running scan of the id**, including one in another tab. Pass a `signal` to give up waiting.
- **A cut in requests in flight applies to new ranges.** Ranges already sent still retry their own temporary errors. A burst of errors from requests sent together counts as one cut.
- **`stopWhen` can fetch a few ranges too many.** Ranges already in flight below the match are cancelled, not saved.
- **Chunk sizes only shrink.** After a dense range forces a small chunk, that size is kept for that RPC until its URL changes.
