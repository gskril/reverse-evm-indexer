<img src="assets/icon.svg" width="64" height="64" alt="">

# reverse-evm-indexer

Index EVM logs in the browser, newest first, using only an RPC URL the user provides. Built for privacy-focused apps that have no backend indexer.

- **Newest first.** Scans back from the chain tip, so recent activity shows up in the first few requests.
- **Resumable.** Every chunk is saved to IndexedDB along with its checkpoint in one transaction. A scan can stop anywhere (closed tab, refused RPC), and the next run fetches only new blocks before carrying on down.
- **Reorg-free.** Only finalized blocks are saved. The blocks above the finalized block (the tip window) are fetched fresh on every run and never stored.
- **Works with any RPC.** Range errors shrink the chunk tenfold (1M, 100k, 10k…), or straight to the limit the RPC names in its error message. Temporary errors are retried for about a minute. Refusals (pruned node, no archive access) end the run with a readable message.
- **One scan per origin.** A Web Lock lets one tab or worker scan an id. Others follow its progress over a BroadcastChannel and take over if it stops.
- **Versioned.** If you bump `version`, the scan re-indexes from scratch, and the old version's data is deleted once the new scan completes.
- **Pluggable storage.** IndexedDB by default. Implement `ScanStorage` to keep scans in your own store.

Its only dependency is `viem` (a peer dependency).

## Install

```sh
bun add github:gskril/reverse-evm-indexer#<commit-or-tag>
```

The package ships TypeScript source (`src/index.ts`) with no build step. Bundlers like Vite and esbuild compile it directly, and `tsc` with `"moduleResolution": "bundler"` type-checks it. Pin a commit or tag.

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
  floor: { deployment: registrar },       // or a block, { timestamp }, or an async function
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
})
```

### Options

| Option | |
|---|---|
| `id` | Names the scan in storage, e.g. `app:thing:<chainId>:<address>`. |
| `version` | A positive integer, default `1`. Bump it whenever stored entries would come out differently (new `map`, filter or event). |
| `client` | Any viem `Client`. Use `retryCount: 0`: the indexer does its own retries. Optional if you pass one to each `run()`. The learned chunk size is keyed by the transport's URL. |
| `address`, `event`, `args`, `strict` | Passed to `eth_getLogs`, as in viem's `getLogs`. Leave out `event` to get every log from `address`. |
| `floor` | The lowest block scanned. A block number, `{ timestamp }` (seconds or a `Date`), `{ deployment: address }`, or `({ client, finalized, latest }) => Promise<bigint>`. Non-numeric floors are resolved once against the latest block and stored. If one resolves above the finalized block (a future time, or a contract deployed in the tip window), it's stored as pending: it still filters entries, it's resolved again next run, and the scan isn't `complete` until it settles. The floor also limits forward scans and the tip window. Lowering it later continues the scan down to the new floor. Raising it hides stored entries below it. If it's raised past everything stored, a new range starts at the floor, and lowering it again re-fetches the blocks in between. |
| `map` | Turns a log into the stored value; return `undefined` to skip the log. The value must survive `structuredClone` (bigints are fine). Defaults to the log itself. |
| `stopWhen` | `(entry) => boolean`. Means nothing older than the matching entry is needed, e.g. the event that created the contract you're watching. A match in a saved range ends the scan for good (`complete: true`). A match in the unsaved tip window only skips this run's backward scan. |
| `timestamps` | Read block timestamps for logs that don't include them (one header request per block). |
| `initialChunkSize` | Default `1_000_000n`. |
| `fallbackDepth` | Default `96n`. How far behind the tip to treat as final, used only when the RPC's error explicitly says it doesn't know the `finalized` tag (any other failure is retried, then ends the run). This is an assumption, not a guarantee: on chains without real finality, pick a depth you trust. |
| `retries` | Default `8` attempts for temporary errors (1 s, 2 s, 4 s, then 8 s apart). |
| `storage` | Default `indexedDBStorage({ name: dbName })`. See [Storage and versions](#storage-and-versions). |
| `dbName`, `locks` | Default to `reverse-evm-indexer` and `navigator.locks`. Pass `locks: null` to turn off cross-tab exclusion. |

### Snapshots

`read()`, `run()` and `onProgress` all return a `Snapshot`:

```ts
{
  status: 'idle' | 'saved' | 'scanning' | 'following' | 'done' | 'error' | 'aborted',
  error?: string,               // readable, e.g. "Your RPC doesn't serve historical logs: …"
  entries: Entry<T>[],          // newest first, including the unsaved tip window
  floor?, latestBlock?, finalizedHead?, scannedDownTo?: bigint,
  complete: boolean,            // the saved scan reached the floor, or stopWhen matched a saved entry
  progress: number,             // 0–1 of the blocks from the floor to the finalized head
}
// Entry<T> = { blockNumber, logIndex, transactionHash, blockHash?, timestamp?, value: T }
```

### Helpers

`findBlockByTimestamp(client, date)`, `findDeploymentBlock(client, address)`, `indexedDBStorage`, `memoryStorage`, `classifyLogError`, `errorInfo`, `rangeHint` and `shortMessage` are exported too.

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
  - It queues for the lock. When the leader finishes, the follower resolves with the leader's result. If the leader's tab closes or its run is aborted, the lock frees up and the follower carries on from the last saved chunk.
- React StrictMode's double effects, two tabs, or a tab plus a worker all end up with one scan.
- Each run records how it ended, so a follower doesn't normally repeat a scan that just finished. If the leader's last message is lost, the follower runs once more: it fetches only the tip and any newly finalized blocks.
- Browsers without Web Locks (Safari before 15.4) just scan. Every commit checks that the stored checkpoint is the one the scan last saw, so if two scans of one id run at once, the second one stops with an error instead of overwriting the first.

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
- **Your `version` changes:** the new namespace starts empty and scans from scratch. The old version's data stays until the new scan completes, then both its checkpoint and its entries are deleted in one transaction. Only one complete copy is ever kept. A tab still running the old version afterwards gets an error ("A newer version of this scan has replaced this one") instead of writing.
- **The library's storage format changes:** it does the same thing.
- **The database layout itself changes:** opening the database drops every store and recreates it. Tabs still open on the old layout lose their connection, so they can't write over the new data.
- `reset()` deletes every version of an id. It waits for a running scan to finish.
- The learned chunk size is stored per RPC, keyed by a hash of the URL rather than the URL itself, since URLs often contain API keys.

### Your own storage

Pass `storage` to keep scans somewhere else, e.g. behind an app's own IndexedDB layer. A `ScanStorage` has five methods: `getCheckpoint`, `listCheckpoints`, `getEntries`, `commit` and `deleteNamespaces`. Two rules matter:

- `commit(checkpoint, entries, expected)` must write the entries and the checkpoint in one transaction.
- Inside that transaction, it must reject with `ConflictError` if the stored checkpoint's `updatedAt` isn't `expected`, or if a checkpoint of the same id is newer (`isNewerScan`).
- Give the storage a `key` that names the underlying store. Scans coordinate (one lock, one channel) only with scans whose storage has the same key. The defaults use `indexeddb:<name>` and a random key per `memoryStorage()`.

`memoryStorage()` in `src/storage.ts` is a short reference implementation. Entry values are whatever `map` returns, so an adapter can validate them on read.

## Example

```sh
bun install
bun run example        # Vite dev server: scan WETH into the Uniswap USDC/WETH pool via MEV Blocker
```

Open two tabs to see one follow the other. Reload mid-scan to see it resume.

## Tests

```sh
bun run test           # unit tests: mock chain + fake-indexeddb
bun run e2e            # the example in headless Chromium against a mock RPC
bun run e2e -- --real  # …plus a real Mainnet scan through MEV Blocker
```

The e2e test needs Chromium. It uses Playwright's cached browser (`~/.cache/ms-playwright`), or `CHROMIUM_PATH` if set.

## Known limitations

- **Aborting is between requests.** `run({ signal })` stops before the next RPC call, not during one, so an in-flight `eth_getLogs` keeps the lock until it returns or times out. For an instant stop, run the scan in a worker and terminate it. Each chunk is committed atomically, so stopping anywhere is safe.
- **`reset()` waits for a running scan of the id**, including one in another tab. An app that must delete right away can delete through its storage directly: the running scan's next commit finds its checkpoint gone and stops.
- **Chunk sizes only shrink.** After a dense range forces a small chunk, that size is kept for that RPC until its URL changes.

## Compared to evm-indexer-t3

[evm-indexer-t3](https://github.com/gskril/evm-indexer-t3) is a server: it indexes forward from a start block into SQLite or Postgres, handles reorgs with an undo log, and swaps builds with zero downtime. This library is its client-side counterpart: no server, the user's own RPC, newest results first, useful while still partial. The two share only the idea of adaptive `eth_getLogs` ranges.
