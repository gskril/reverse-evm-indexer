export {
  createReverseIndexer,
  ReverseIndexer,
  type Entry,
  type IndexedLog,
  type ReverseIndexerOptions,
  type RunOptions,
  type ScanStatus,
  type Snapshot,
} from './indexer'
/** For tests: pass as `storage` to keep a scan in memory. */
export { memoryStorage } from './storage'
export { findDeploymentBlock } from './blocks'
export {
  classifyLogError,
  errorInfo,
  rangeHint,
  shortMessage,
  type ErrorInfo,
  type LogErrorKind,
} from './errors'
