import {
  StorageKey,
  WordMap,
  WordInfoMap,
  ContextMap,
  WordContext,
  WordMutationLog,
  ContextTombstoneMap
} from '../constant'

const TOTAL_INDEX = 60000
const BUCKET_SIZE = 400
export const BUCKET_PREFIX = '_b_'
const BUCKET_INDICES = Array.from({ length: TOTAL_INDEX / BUCKET_SIZE }, (_, i) => BUCKET_PREFIX + i)

export const UNINDEXED_SHARD_PREFIX = '_u_'
const MAX_UNINDEXED_SHARDS = 32
const UNINDEXED_SHARD_MAX_BYTES = 6000
const UNINDEXED_SHARD_KEYS = Array.from({ length: MAX_UNINDEXED_SHARDS }, (_, i) => `${UNINDEXED_SHARD_PREFIX}${i}`)

type BucketIndex = (typeof BUCKET_INDICES)[number]

let storageOpChain: Promise<unknown> = Promise.resolve()

/**
 * Single serialized queue for read-modify-write mutations on known words,
 * contexts, tombstones, restores, and sync merges within the service worker.
 */
export function runStorageOperation<T>(task: () => Promise<T>): Promise<T> {
  const next = storageOpChain.catch(() => {}).then(task)
  storageOpChain = next.catch(() => {})
  return next
}

const REMOVED_SENTINEL = '__REFLOW_SYNC_REMOVED__'
const SYNC_OPS_MAX_BYTES = 6000
const BATCH_RECORD_MAX_BYTES = 4800
const CHUNK_MAX_DISTINCT_TS_WORDS = 80
const MAX_RECENT_COMMITTED_TX = 32
export const SYNC_OPS_SHARD_PREFIX = '_o_'
const MAX_SYNC_OPS_OVERFLOW_SHARDS = 3
export const SYNC_OPS_SHARD_KEYS: string[] = [
  StorageKey.known_sync_ops,
  ...Array.from({ length: MAX_SYNC_OPS_OVERFLOW_SHARDS }, (_, i) => `${SYNC_OPS_SHARD_PREFIX}${i + 1}`)
]

type SyncWordOp = {
  w: string
  s: 'k' | 'u'
  t: number
  tx?: string
  p?: 1
}

type SyncBatchRecord = {
  b: 1
  tx: string
  t: number
  k?: string
  u?: string
  ku?: string[]
  uu?: string[]
  p?: 1
}

type SyncLedgerItem = SyncBatchRecord | SyncWordOp

export type SyncCommitRecord = {
  v: 2
  txId: string
  recentTx: string[]
  ts: number
  defaultTs: number
  unindexedHash: string
  seq: number
}

type InferredMutationEntry = {
  state: 'known' | 'unknown'
  timestamp: number
  prev?: { state: 'known' | 'unknown'; timestamp: number }
}

type InferredMutationMap = Record<string, InferredMutationEntry>
type PendingSyncFlipEntry = {
  state: 'known' | 'unknown'
  prevState: 'known' | 'unknown'
  baseCommitTxId: string
  baseCommitSeq: number
  seenAt: number
}
type PendingSyncFlipMap = Record<string, PendingSyncFlipEntry>

/**
 * Tracks sync key values just written by local projection/restore/migration operations so
 * `reconcileSyncKnownChanges` does not misclassify our own projection writeback as a fresh
 * user edit from another device with a forged newer timestamp.
 */
const expectedProjectionSignatures = new Map<string, string>()

function encodeProjectionSignature(value: unknown): string {
  return value === undefined ? REMOVED_SENTINEL : JSON.stringify(value)
}

function recordProjectionWrite(key: string, value: unknown) {
  expectedProjectionSignatures.set(key, encodeProjectionSignature(value))
}

export function recordProjectionWrites(toSet: Record<string, any>, toRemove: string[] = []) {
  for (const [k, v] of Object.entries(toSet)) {
    recordProjectionWrite(k, v)
  }
  for (const k of toRemove) {
    recordProjectionWrite(k, undefined)
  }
}

function consumeMatchingProjectionWrite(key: string, newValue: unknown): boolean {
  const expected = expectedProjectionSignatures.get(key)
  if (expected === undefined) return false
  if (expected === encodeProjectionSignature(newValue)) {
    expectedProjectionSignatures.delete(key)
    return true
  }
  return false
}

export function clearExpectedProjectionSignatures() {
  expectedProjectionSignatures.clear()
}

export function encodeIndexDeltas(indices: number[]): string {
  const sorted = Array.from(new Set(indices.filter(i => Number.isInteger(i) && i >= 0))).sort((a, b) => a - b)
  if (sorted.length === 0) return ''
  const parts: string[] = []
  let cursor = 0
  let i = 0
  while (i < sorted.length) {
    const start = sorted[i]
    let len = 1
    while (i + len < sorted.length && sorted[i + len] === start + len) {
      len++
    }
    const delta = start - cursor
    parts.push(len > 1 ? `${delta}:${len}` : `${delta}`)
    cursor = start + len
    i += len
  }
  return parts.join(',')
}

export function decodeIndexDeltas(encoded?: string): number[] {
  if (!encoded || typeof encoded !== 'string') return []
  const result: number[] = []
  let cursor = 0
  for (const token of encoded.split(',')) {
    if (!token) continue
    const colon = token.indexOf(':')
    if (colon > -1) {
      const delta = Number(token.slice(0, colon))
      const len = Number(token.slice(colon + 1))
      if (!Number.isInteger(delta) || delta < 0 || !Number.isInteger(len) || len <= 0) continue
      const start = cursor + delta
      for (let j = 0; j < len; j++) {
        result.push(start + j)
      }
      cursor = start + len
    } else {
      const delta = Number(token)
      if (!Number.isInteger(delta) || delta < 0) continue
      const idx = cursor + delta
      result.push(idx)
      cursor = idx + 1
    }
  }
  return result
}

function isValidSyncOp(op: any): op is SyncWordOp {
  return Boolean(
    op &&
      typeof op.w === 'string' &&
      op.w &&
      (op.s === 'k' || op.s === 'u') &&
      typeof op.t === 'number' &&
      Number.isFinite(op.t)
  )
}

function isValidSyncBatchRecord(rec: any): rec is SyncBatchRecord {
  return Boolean(
    rec &&
      typeof rec === 'object' &&
      rec.b === 1 &&
      typeof rec.tx === 'string' &&
      rec.tx.length > 0 &&
      typeof rec.t === 'number' &&
      Number.isFinite(rec.t)
  )
}

function isValidSyncLedgerItem(item: any): item is SyncLedgerItem {
  return isValidSyncBatchRecord(item) || isValidSyncOp(item)
}

function isValidSyncCommit(raw: any): raw is SyncCommitRecord {
  return Boolean(
    raw &&
      typeof raw === 'object' &&
      raw.v === 2 &&
      typeof raw.txId === 'string' &&
      raw.txId.length > 0 &&
      typeof raw.ts === 'number' &&
      Number.isFinite(raw.ts) &&
      typeof raw.defaultTs === 'number' &&
      Number.isFinite(raw.defaultTs) &&
      typeof raw.unindexedHash === 'string'
  )
}

function computeUnindexedHash(words: string[]): string {
  const sorted = Array.from(new Set(words.filter(w => typeof w === 'string' && w.length > 0))).sort()
  return deterministicHash128(sorted.join('\0'))
}

function generateTxId(seq: number): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 8)
      : Math.random().toString(36).slice(2, 10)
  return `tx_${seq}_${Date.now().toString(36)}_${rand}`
}

function collectSyncLedgerFromRecord(record: Record<string, any>): SyncLedgerItem[] {
  const items: SyncLedgerItem[] = []
  for (const key of SYNC_OPS_SHARD_KEYS) {
    const arr = record[key]
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (isValidSyncLedgerItem(item)) items.push(item)
      }
    }
  }
  return items
}

function expandSyncLedgerToWordOps(items: SyncLedgerItem[], indexedWords: string[]): SyncWordOp[] {
  const expanded: SyncWordOp[] = []
  for (const item of items) {
    if (isValidSyncBatchRecord(item)) {
      if (item.k) {
        for (const idx of decodeIndexDeltas(item.k)) {
          const w = indexedWords[idx]
          if (w) expanded.push({ w, s: 'k', t: item.t, tx: item.tx, ...(item.p ? { p: 1 } : {}) })
        }
      }
      if (item.u) {
        for (const idx of decodeIndexDeltas(item.u)) {
          const w = indexedWords[idx]
          if (w) expanded.push({ w, s: 'u', t: item.t, tx: item.tx, ...(item.p ? { p: 1 } : {}) })
        }
      }
      if (Array.isArray(item.ku)) {
        for (const w of item.ku) {
          if (typeof w === 'string' && w) {
            expanded.push({ w, s: 'k', t: item.t, tx: item.tx, ...(item.p ? { p: 1 } : {}) })
          }
        }
      }
      if (Array.isArray(item.uu)) {
        for (const w of item.uu) {
          if (typeof w === 'string' && w) {
            expanded.push({ w, s: 'u', t: item.t, tx: item.tx, ...(item.p ? { p: 1 } : {}) })
          }
        }
      }
    } else if (isValidSyncOp(item)) {
      expanded.push(item)
    }
  }
  return expanded
}

/**
 * Encodes all words in a batch into compact RLE-delta `SyncBatchRecord` pieces (splitting pieces
 * automatically if an enormous random scatter exceeds `BATCH_RECORD_MAX_BYTES`), so every batch
 * (whether 1 word, 150 words, or 1,500+ words) preserves its exact verifiable word scope & timestamp
 * across skipped intermediate commits.
 */
function buildBatchRecordsForEntries(
  entries: Array<{ word: string; state: 'known' | 'unknown'; ts: number }>,
  dict: WordInfoMap,
  txId: string,
  isProjection: boolean
): SyncBatchRecord[] {
  const byTs = new Map<
    number,
    { knownIdx: number[]; unknownIdx: number[]; knownUnidx: string[]; unknownUnidx: string[] }
  >()
  for (const { word, state, ts } of entries) {
    let group = byTs.get(ts)
    if (!group) {
      group = { knownIdx: [], unknownIdx: [], knownUnidx: [], unknownUnidx: [] }
      byTs.set(ts, group)
    }
    const idx = dict[word]?.i
    if (idx !== undefined) {
      if (state === 'known') group.knownIdx.push(idx)
      else group.unknownIdx.push(idx)
    } else {
      if (state === 'known') group.knownUnidx.push(word)
      else group.unknownUnidx.push(word)
    }
  }

  const records: SyncBatchRecord[] = []
  const emitIndicesChunked = (ts: number, field: 'k' | 'u', rawIndices: number[]) => {
    const sorted = Array.from(new Set(rawIndices)).sort((a, b) => a - b)
    if (sorted.length === 0) return
    const fullEncoded = encodeIndexDeltas(sorted)
    const fullRec: SyncBatchRecord = { b: 1, tx: txId, t: ts, [field]: fullEncoded, ...(isProjection ? { p: 1 } : {}) }
    if (utf8ByteLength(JSON.stringify(fullRec)) <= BATCH_RECORD_MAX_BYTES) {
      records.push(fullRec)
      return
    }
    // Split large scattered index lists into bounded pieces carrying the same txId & timestamp
    let startPos = 0
    while (startPos < sorted.length) {
      let chunkSize = Math.min(800, sorted.length - startPos)
      while (chunkSize > 1) {
        const enc = encodeIndexDeltas(sorted.slice(startPos, startPos + chunkSize))
        const rec: SyncBatchRecord = { b: 1, tx: txId, t: ts, [field]: enc, ...(isProjection ? { p: 1 } : {}) }
        if (utf8ByteLength(JSON.stringify(rec)) <= BATCH_RECORD_MAX_BYTES) {
          records.push(rec)
          break
        }
        chunkSize = Math.max(1, Math.floor(chunkSize / 2))
      }
      if (chunkSize === 1) {
        const enc = encodeIndexDeltas([sorted[startPos]])
        records.push({ b: 1, tx: txId, t: ts, [field]: enc, ...(isProjection ? { p: 1 } : {}) })
      }
      startPos += chunkSize
    }
  }

  const emitUnindexedChunked = (ts: number, field: 'ku' | 'uu', rawWords: string[]) => {
    const sorted = Array.from(new Set(rawWords)).sort()
    if (sorted.length === 0) return
    let current: string[] = []
    for (const w of sorted) {
      const candidate = [...current, w]
      const rec: SyncBatchRecord = { b: 1, tx: txId, t: ts, [field]: candidate, ...(isProjection ? { p: 1 } : {}) }
      if (current.length > 0 && utf8ByteLength(JSON.stringify(rec)) > BATCH_RECORD_MAX_BYTES) {
        records.push({ b: 1, tx: txId, t: ts, [field]: current, ...(isProjection ? { p: 1 } : {}) })
        current = [w]
      } else {
        current = candidate
      }
    }
    if (current.length > 0) {
      records.push({ b: 1, tx: txId, t: ts, [field]: current, ...(isProjection ? { p: 1 } : {}) })
    }
  }

  for (const [ts, group] of byTs.entries()) {
    // Combine into a single compact record if everything for this ts fits cleanly under limit
    const kEnc = encodeIndexDeltas(group.knownIdx)
    const uEnc = encodeIndexDeltas(group.unknownIdx)
    const kuSorted = Array.from(new Set(group.knownUnidx)).sort()
    const uuSorted = Array.from(new Set(group.unknownUnidx)).sort()
    const combined: SyncBatchRecord = {
      b: 1,
      tx: txId,
      t: ts,
      ...(kEnc ? { k: kEnc } : {}),
      ...(uEnc ? { u: uEnc } : {}),
      ...(kuSorted.length > 0 ? { ku: kuSorted } : {}),
      ...(uuSorted.length > 0 ? { uu: uuSorted } : {}),
      ...(isProjection ? { p: 1 } : {})
    }
    if (utf8ByteLength(JSON.stringify(combined)) <= BATCH_RECORD_MAX_BYTES) {
      records.push(combined)
    } else {
      emitIndicesChunked(ts, 'k', group.knownIdx)
      emitIndicesChunked(ts, 'u', group.unknownIdx)
      emitUnindexedChunked(ts, 'ku', group.knownUnidx)
      emitUnindexedChunked(ts, 'uu', group.unknownUnidx)
    }
  }

  return records
}

/**
 * Packs newly emitted `SyncBatchRecord`s FIRST (guaranteed never to be evicted by older batches)
 * followed by prior committed ledger items across bounded 6KB shards.
 */
function packSyncLedgerIntoShards(
  existingCommittedItems: SyncLedgerItem[],
  newBatchRecords: SyncBatchRecord[]
): SyncLedgerItem[][] {
  const maxShards = SYNC_OPS_SHARD_KEYS.length
  const shards: SyncLedgerItem[][] = []
  let current: SyncLedgerItem[] = []
  let currentBytes = 2 // "[]"

  const pushItem = (item: SyncLedgerItem): boolean => {
    const itemBytes = utf8ByteLength(JSON.stringify(item))
    const entryBytes = itemBytes + (current.length > 0 ? 1 : 0)
    if (current.length > 0 && currentBytes + entryBytes > SYNC_OPS_MAX_BYTES) {
      if (shards.length + 1 >= maxShards) {
        return false
      }
      shards.push(current)
      current = [item]
      currentBytes = 2 + itemBytes
      return true
    }
    if (2 + itemBytes > SYNC_OPS_MAX_BYTES) {
      return false
    }
    current.push(item)
    currentBytes += entryBytes
    return true
  }

  for (const rec of newBatchRecords) {
    if (!pushItem(rec)) {
      throw new Error('Per-batch sync operation metadata exceeded single-batch shard capacity.')
    }
  }

  for (const item of existingCommittedItems) {
    if (!pushItem(item)) {
      break
    }
  }

  if (current.length > 0) {
    shards.push(current)
  }
  return shards
}

function indexBitmap2Words(bucketIndex: number, bitmap: string, indexedWords: string[]) {
  const words = [] as string[]
  for (let i = 0; i < bitmap.length; i++) {
    if (bitmap[i] === '1') {
      const word = indexedWords[i + bucketIndex * BUCKET_SIZE]
      if (word) {
        words.push(word)
      }
    }
  }
  return words
}

function getIndexedWords(dict?: WordInfoMap) {
  const indexedWords: string[] = []
  if (!dict) return indexedWords
  for (const word in dict) {
    const index = dict[word]?.i
    if (index !== undefined) {
      indexedWords[index] = word
    }
  }
  return indexedWords
}

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length
  }
  return str.length * 2
}

/**
 * Shards sorted unindexed words into chunks well below Chrome Sync's 8KB per-item limit.
 */
export function shardUnindexedWords(words: string[]): string[][] {
  const sorted = Array.from(new Set(words.filter(w => typeof w === 'string' && w.length > 0))).sort()
  if (sorted.length === 0) return []

  const shards: string[][] = []
  let current: string[] = []
  let currentBytes = 2 // "[]"

  for (const word of sorted) {
    const entryBytes = utf8ByteLength(JSON.stringify(word)) + (current.length > 0 ? 1 : 0)
    if (current.length > 0 && currentBytes + entryBytes > UNINDEXED_SHARD_MAX_BYTES) {
      shards.push(current)
      current = [word]
      currentBytes = 2 + utf8ByteLength(JSON.stringify(word))
    } else {
      current.push(word)
      currentBytes += entryBytes
    }
  }
  if (current.length > 0) {
    shards.push(current)
  }
  if (shards.length > MAX_UNINDEXED_SHARDS) {
    throw new Error(`Unindexed known words exceed maximum supported shard count (${MAX_UNINDEXED_SHARDS}).`)
  }
  return shards
}

function collectUnindexedWordsFromRecord(record: Record<string, any>): string[] {
  const words = new Set<string>()
  const legacySingle = record[StorageKey.unindexed_known]
  if (Array.isArray(legacySingle)) {
    for (const w of legacySingle) {
      if (typeof w === 'string' && w) words.add(w)
    }
  }
  for (const key of UNINDEXED_SHARD_KEYS) {
    const arr = record[key]
    if (Array.isArray(arr)) {
      for (const w of arr) {
        if (typeof w === 'string' && w) words.add(w)
      }
    }
  }
  return Array.from(words)
}

/**
 * Deterministic 128-bit hex hash (zero plaintext leakage, synchronous across all contexts).
 */
export function deterministicHash128(input: string): string {
  const seeds = [0x811c9dc5, 0x01000193, 0x9e3779b9, 0x85ebca6b]
  const primes = [0x01000193, 0x27d4eb2d, 0x165667b1, 0xc2b2ae35]
  return seeds
    .map((seed, lane) => {
      let h = seed >>> 0
      const prime = primes[lane]
      for (let i = 0; i < input.length; i++) {
        h ^= input.charCodeAt(i) + (lane + 1) * 31
        h = Math.imul(h, prime) >>> 0
        h = ((h << 13) | (h >>> 19)) >>> 0
      }
      h ^= input.length >>> 0
      h = Math.imul(h, 0x85ebca6b) >>> 0
      h ^= h >>> 16
      return (h >>> 0).toString(16).padStart(8, '0')
    })
    .join('')
}

/**
 * Converts legacy plaintext-bearing IDs (`legacy:word:timestamp:text`) into opaque hashed IDs
 * so exported backups & tombstones never leak deleted sentence text.
 */
export function normalizeContextId(id: string): string {
  if (id.startsWith('legacy:')) {
    const first = id.indexOf(':')
    const second = id.indexOf(':', first + 1)
    const third = id.indexOf(':', second + 1)
    if (second > first && third > second) {
      const word = id.slice(first + 1, second)
      const timestamp = id.slice(second + 1, third)
      const text = id.slice(third + 1)
      return `legacy_h_${word}_${timestamp}_${deterministicHash128(`${word}\0${timestamp}\0${text}`)}`
    }
    return `legacy_h_${deterministicHash128(id)}`
  }
  return id
}

export function getContextStableId(context: WordContext): string {
  if (context.id && typeof context.id === 'string') {
    return normalizeContextId(context.id)
  }
  const word = context.word ?? ''
  const timestamp = context.timestamp ?? 0
  const hash = deterministicHash128(`${word}\0${timestamp}\0${context.text ?? ''}`)
  return `legacy_h_${word}_${timestamp}_${hash}`
}

export function getAllContextIds(context: WordContext): string[] {
  const ids = new Set<string>([getContextStableId(context)])
  if (Array.isArray(context.aliases)) {
    for (const alias of context.aliases) {
      if (typeof alias === 'string' && alias) {
        ids.add(normalizeContextId(alias))
      }
    }
  }
  return Array.from(ids)
}

export function ensureContextId(context: WordContext): WordContext {
  if (context.id) {
    const normalizedId = normalizeContextId(context.id)
    const normalizedAliases = Array.isArray(context.aliases)
      ? Array.from(new Set(context.aliases.map(normalizeContextId).filter(a => a && a !== normalizedId)))
      : undefined
    return {
      ...context,
      id: normalizedId,
      ...(normalizedAliases && normalizedAliases.length > 0 ? { aliases: normalizedAliases } : {}),
      updatedAt: context.updatedAt ?? context.timestamp
    }
  }
  const generated =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `ctx_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  return { ...context, id: generated, updatedAt: context.updatedAt ?? context.timestamp }
}

export function sanitizeTombstones(tombstones?: ContextTombstoneMap): ContextTombstoneMap {
  const clean: ContextTombstoneMap = {}
  if (!tombstones) return clean
  for (const [rawId, ts] of Object.entries(tombstones)) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) continue
    const id = normalizeContextId(rawId)
    if (!clean[id] || ts > clean[id]) {
      clean[id] = ts
    }
  }
  return clean
}

export function sanitizeContextsForExport(contexts: ContextMap): ContextMap {
  const clean: ContextMap = {}
  for (const [word, list] of Object.entries(contexts)) {
    if (!Array.isArray(list) || list.length === 0) continue
    clean[word] = list.map(item => {
      const id = getContextStableId(item)
      const aliases = Array.isArray(item.aliases)
        ? Array.from(new Set(item.aliases.map(normalizeContextId).filter(a => a && a !== id)))
        : undefined
      const copy: WordContext = {
        ...item,
        id,
        updatedAt: item.updatedAt ?? item.timestamp
      }
      if (aliases && aliases.length > 0) {
        copy.aliases = aliases
      } else {
        delete copy.aliases
      }
      return copy
    })
  }
  return clean
}

export async function getAllKnownSync(loadedDict?: WordInfoMap) {
  if (!(await getSyncValue(DATA_MIGRATED))) {
    return await _getLegacyAllKnowns()
  }

  const localState = await chrome.storage.local.get([
    StorageKey.dict,
    StorageKey.pending_sync_flips,
    StorageKey.last_committed_unindexed
  ])
  const dict = loadedDict ?? (localState[StorageKey.dict] as WordInfoMap | undefined)
  const record = (await chrome.storage.sync.get([
    ...BUCKET_INDICES,
    ...UNINDEXED_SHARD_KEYS,
    StorageKey.unindexed_known,
    StorageKey.known_sync_commit
  ])) as Record<string, any>

  const knownMap: WordMap = {}
  if (dict && Object.keys(dict).length > 0) {
    const indexedWords = getIndexedWords(dict)
    for (const [bucket, bitmap] of Object.entries(record)) {
      if (!bucket.startsWith(BUCKET_PREFIX) || typeof bitmap !== 'string') continue
      const bucketIndex = Number(bucket.replace(BUCKET_PREFIX, ''))
      for (const word of indexBitmap2Words(bucketIndex, bitmap, indexedWords)) {
        knownMap[word] = 'o'
      }
    }
  }

  // Use last committed unindexed snapshot whenever live unindexed shards are mid-flight (torn)
  const liveUnindexed = collectUnindexedWordsFromRecord(record)
  const commit = isValidSyncCommit(record[StorageKey.known_sync_commit])
    ? record[StorageKey.known_sync_commit]
    : undefined
  const lastCommittedUnindexed = Array.isArray(localState[StorageKey.last_committed_unindexed])
    ? (localState[StorageKey.last_committed_unindexed] as string[])
    : undefined
  const effectiveUnindexed =
    commit && lastCommittedUnindexed && computeUnindexedHash(liveUnindexed) !== commit.unindexedHash
      ? lastCommittedUnindexed
      : liveUnindexed

  for (const word of effectiveUnindexed) {
    knownMap[word] = 'o'
  }

  // Mask uncommitted Phase 1 bitmap flips back to their last committed state (`prevState`)
  // so UI, exports, and cloud merges never observe or commit unfinished remote Phase 1 writes.
  const pendingFlips = (localState[StorageKey.pending_sync_flips] as PendingSyncFlipMap | undefined) ?? {}
  for (const [word, entry] of Object.entries(pendingFlips)) {
    if (!entry || (entry.prevState !== 'known' && entry.prevState !== 'unknown')) continue
    if (entry.prevState === 'known') {
      knownMap[word] = 'o'
    } else {
      delete knownMap[word]
    }
  }

  return knownMap
}

function valueAsArray(value: string[] | string) {
  if (Array.isArray(value)) {
    return value
  } else if (typeof value === 'string') {
    return value.split(' ')
  } else {
    return []
  }
}

export type KnownSyncPatchPlan = {
  phase1Write: Record<string, any>
  phase1Remove: string[]
  phase2Commit: Record<string, any>
  finalUnindexedWords: string[]
  hasChanges: boolean
}

/**
 * Computes a two-phase sync patch plan for a single batch of known-word changes:
 * - Phase 1 (`phase1Write` + `phase1Remove`): bitmaps, unindexed shards, and staged per-word
 *   exception ops tagged with an uncommitted `txId` (ignored by receivers until Phase 2 commits).
 * - Phase 2 (`phase2Commit`): `known_sync_commit` (with `txId`, `recentTx`, `defaultTs`,
 *   `unindexedHash`) + `knwon_update_timestamp` (written ONLY after Phase 1 set+remove succeed).
 */
export async function planKnownWordsSyncPatch(
  wordChanges: Record<string, 'known' | 'unknown'>,
  dict: WordInfoMap,
  updateTime?: number,
  options: { isProjection?: boolean; wordTimestamps?: Record<string, number> } = {}
): Promise<KnownSyncPatchPlan> {
  const bucketOps = new Map<BucketIndex, Array<{ itemIndex: number; bit: '0' | '1' }>>()
  const unindexedOps = new Map<string, 'known' | 'unknown'>()
  const normalizedChangeEntries: Array<{ word: string; state: 'known' | 'unknown' }> = []

  for (const [rawWord, state] of Object.entries(wordChanges)) {
    const origin = dict[rawWord]?.o ?? rawWord
    if (!origin) continue
    normalizedChangeEntries.push({ word: origin, state })
    const index = dict[origin]?.i
    if (index !== undefined) {
      const bucket = `${BUCKET_PREFIX}${Math.floor(index / BUCKET_SIZE)}` as BucketIndex
      const itemIndex = index % BUCKET_SIZE
      let ops = bucketOps.get(bucket)
      if (!ops) {
        ops = []
        bucketOps.set(bucket, ops)
      }
      ops.push({ itemIndex, bit: state === 'known' ? '1' : '0' })
    } else {
      unindexedOps.set(origin, state)
    }
  }

  const phase1Write: Record<string, any> = {}
  const phase1Remove: string[] = []

  if (bucketOps.size > 0) {
    const targetBuckets = Array.from(bucketOps.keys())
    const remoteRecords = (await chrome.storage.sync.get(targetBuckets)) as Record<string, string | undefined>

    for (const [bucket, ops] of bucketOps.entries()) {
      const remoteBitmap =
        typeof remoteRecords[bucket] === 'string' && remoteRecords[bucket]!.length === BUCKET_SIZE
          ? remoteRecords[bucket]!
          : '0'.repeat(BUCKET_SIZE)
      const chars = remoteBitmap.split('')
      for (const { itemIndex, bit } of ops) {
        chars[itemIndex] = bit
      }
      const nextBitmap = chars.join('')
      if (nextBitmap !== remoteBitmap) {
        phase1Write[bucket] = nextBitmap
      }
    }
  }

  const existingUnindexedRecord = (await chrome.storage.sync.get([
    ...UNINDEXED_SHARD_KEYS,
    StorageKey.unindexed_known
  ])) as Record<string, any>
  const existingUnindexedWords = collectUnindexedWordsFromRecord(existingUnindexedRecord)
  let finalUnindexedWords = [...existingUnindexedWords].sort()

  if (unindexedOps.size > 0) {
    const nextSet = new Set(existingUnindexedWords)
    for (const [word, state] of unindexedOps.entries()) {
      if (state === 'known') {
        nextSet.add(word)
      } else {
        nextSet.delete(word)
      }
    }
    finalUnindexedWords = Array.from(nextSet).sort()
    const nextShards = shardUnindexedWords(finalUnindexedWords)
    for (let i = 0; i < MAX_UNINDEXED_SHARDS; i++) {
      const key = `${UNINDEXED_SHARD_PREFIX}${i}`
      const prevShard = existingUnindexedRecord[key]
      const nextShard = nextShards[i]
      if (nextShard) {
        if (JSON.stringify(prevShard) !== JSON.stringify(nextShard)) {
          phase1Write[key] = nextShard
        }
      } else if (prevShard !== undefined) {
        phase1Remove.push(key)
      }
    }
    if (existingUnindexedRecord[StorageKey.unindexed_known] !== undefined) {
      phase1Remove.push(StorageKey.unindexed_known)
    }
  }

  const hasWrites = Object.keys(phase1Write).length > 0
  const hasRemovals = phase1Remove.length > 0
  if (!hasWrites && !hasRemovals) {
    return { phase1Write: {}, phase1Remove: [], phase2Commit: {}, finalUnindexedWords, hasChanges: false }
  }

  const opsRecord = (await chrome.storage.sync.get([
    ...SYNC_OPS_SHARD_KEYS,
    StorageKey.known_sync_commit,
    StorageKey.knwon_update_timestamp
  ])) as Record<string, any>

  const prevCommit = isValidSyncCommit(opsRecord[StorageKey.known_sync_commit])
    ? opsRecord[StorageKey.known_sync_commit]
    : undefined
  const prevCommittedTxSet = new Set<string>(
    prevCommit ? [prevCommit.txId, ...(Array.isArray(prevCommit.recentTx) ? prevCommit.recentTx : [])] : []
  )
  // Drop any stale uncommitted items left over from a previously aborted Phase 1
  const existingCommittedItems = collectSyncLedgerFromRecord(opsRecord).filter(
    item => !item.tx || prevCommittedTxSet.has(item.tx)
  )

  const nextSeq = (prevCommit?.seq ?? 0) + 1
  const txId = generateTxId(nextSeq)
  const currentTs =
    typeof opsRecord[StorageKey.knwon_update_timestamp] === 'number'
      ? opsRecord[StorageKey.knwon_update_timestamp]
      : 0

  // Resolve timestamps for each entry and determine batch defaultTs
  const resolvedEntries = normalizedChangeEntries.map(({ word, state }) => ({
    word,
    state,
    ts: options.wordTimestamps?.[word] ?? updateTime
  }))
  const definedTimestamps = resolvedEntries
    .map(e => e.ts)
    .filter((t): t is number => typeof t === 'number' && Number.isFinite(t))
  const uniqueTimestamps = new Set(definedTimestamps)
  const defaultTs =
    uniqueTimestamps.size === 1
      ? definedTimestamps[0]
      : typeof updateTime === 'number' && Number.isFinite(updateTime)
        ? updateTime
        : definedTimestamps.length > 0
          ? Math.max(...definedTimestamps)
          : currentTs

  const nextGlobalTs =
    typeof updateTime === 'number' && Number.isFinite(updateTime)
      ? !options.isProjection || updateTime > currentTs
        ? updateTime
        : currentTs
      : currentTs

  // Encode EVERY word in this batch into compact RLE-delta SyncBatchRecord(s) carrying exact
  // word scope & timestamp, so offline devices skipping intermediate commits always recover exact versions.
  const stampedEntries = resolvedEntries
    .filter((e): e is { word: string; state: 'known' | 'unknown'; ts: number } => typeof e.ts === 'number' && Number.isFinite(e.ts))
  const newBatchRecords = buildBatchRecordsForEntries(stampedEntries, dict, txId, Boolean(options.isProjection))

  const packedShards = packSyncLedgerIntoShards(existingCommittedItems, newBatchRecords)
  for (let i = 0; i < SYNC_OPS_SHARD_KEYS.length; i++) {
    const key = SYNC_OPS_SHARD_KEYS[i]
    const nextShard = packedShards[i]
    const prevShard = opsRecord[key]
    if (nextShard && nextShard.length > 0) {
      if (JSON.stringify(prevShard) !== JSON.stringify(nextShard)) {
        phase1Write[key] = nextShard
      }
    } else if (prevShard !== undefined) {
      phase1Remove.push(key)
    }
  }

  const recentTx = [
    txId,
    ...(prevCommit ? [prevCommit.txId, ...(Array.isArray(prevCommit.recentTx) ? prevCommit.recentTx : [])] : [])
  ]
  const dedupedRecentTx = Array.from(new Set(recentTx)).slice(0, MAX_RECENT_COMMITTED_TX)

  const commitRecord: SyncCommitRecord = {
    v: 2,
    txId,
    recentTx: dedupedRecentTx,
    ts: nextGlobalTs,
    defaultTs,
    unindexedHash: computeUnindexedHash(finalUnindexedWords),
    seq: nextSeq
  }

  const phase2Commit: Record<string, any> = {
    [StorageKey.known_sync_commit]: commitRecord
  }
  if (typeof updateTime === 'number' && Number.isFinite(updateTime)) {
    if (!options.isProjection || updateTime > currentTs) {
      phase2Commit[StorageKey.knwon_update_timestamp] = updateTime
    }
  }

  return { phase1Write, phase1Remove, phase2Commit, finalUnindexedWords, hasChanges: true }
}

/**
 * Surgical bit-level patcher with two-phase commit (`phase1Write` + `phase1Remove`, then
 * `phase2Commit` carrying `known_sync_commit`) and automatic chunking for arbitrarily large
 * batches with many distinct per-word timestamps (e.g. 1,500+ words in a cloud merge).
 */
export async function patchKnownWordsInSync(
  wordChanges: Record<string, 'known' | 'unknown'>,
  dict: WordInfoMap,
  updateTime?: number,
  options: { isProjection?: boolean; wordTimestamps?: Record<string, number> } = {}
): Promise<boolean> {
  const entries = Object.entries(wordChanges)
  if (entries.length === 0) return false

  // Determine whether many distinct timestamps require chunking so batch ledger records stay bounded
  const distinctTimestamps = new Set<number>()
  for (const [rawWord] of entries) {
    const origin = dict[rawWord]?.o ?? rawWord
    const ts = options.wordTimestamps?.[origin] ?? updateTime
    if (typeof ts === 'number' && Number.isFinite(ts)) distinctTimestamps.add(ts)
  }

  const needsChunking = entries.length > CHUNK_MAX_DISTINCT_TS_WORDS && distinctTimestamps.size > 16

  const chunks: Array<Record<string, 'known' | 'unknown'>> = []
  if (needsChunking) {
    for (let i = 0; i < entries.length; i += CHUNK_MAX_DISTINCT_TS_WORDS) {
      chunks.push(Object.fromEntries(entries.slice(i, i + CHUNK_MAX_DISTINCT_TS_WORDS)))
    }
  } else {
    chunks.push(wordChanges)
  }

  let anyChanged = false
  for (const chunk of chunks) {
    const plan = await planKnownWordsSyncPatch(chunk, dict, updateTime, options)
    if (!plan.hasChanges) continue
    anyChanged = true

    if (options.isProjection) {
      recordProjectionWrites(plan.phase1Write, plan.phase1Remove)
      recordProjectionWrites(plan.phase2Commit)
    }

    if (Object.keys(plan.phase1Write).length > 0) {
      await chrome.storage.sync.set(plan.phase1Write)
    }
    if (plan.phase1Remove.length > 0) {
      await chrome.storage.sync.remove(plan.phase1Remove)
    }
    await chrome.storage.sync.set(plan.phase2Commit)
    const commitRec = plan.phase2Commit[StorageKey.known_sync_commit] as SyncCommitRecord | undefined
    await chrome.storage.local.set({
      [StorageKey.last_committed_unindexed]: plan.finalUnindexedWords,
      ...(commitRec?.txId ? { [StorageKey.last_applied_commit_tx]: commitRec.txId } : {})
    })
  }

  return anyChanged
}

export async function syncUpKnowns(
  words: string[],
  knownsInMemory: WordMap,
  updateTime: number = Date.now(),
  options: { isProjection?: boolean; wordTimestamps?: Record<string, number> } = {}
) {
  const dict = (await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined
  if (!dict || Object.keys(dict).length === 0) {
    throw new Error('Dictionary is not ready yet; aborting known words sync.')
  }
  await migrateToBitmap(dict)

  const changes: Record<string, 'known' | 'unknown'> = {}
  for (const word of words) {
    if (!word) continue
    changes[word] = word in knownsInMemory ? 'known' : 'unknown'
  }
  await patchKnownWordsInSync(changes, dict, updateTime, options)
}

export async function recordKnownMutations(
  words: string[],
  state: 'known' | 'unknown',
  timestamp: number = Date.now()
): Promise<WordMutationLog> {
  const locals = await chrome.storage.local.get([
    StorageKey.known_mutations,
    StorageKey.inferred_known_mutations,
    StorageKey.pending_sync_flips
  ])
  const existing = (locals[StorageKey.known_mutations] as WordMutationLog | undefined) ?? {}
  const inferred = { ...((locals[StorageKey.inferred_known_mutations] as InferredMutationMap | undefined) ?? {}) }
  const pending = { ...((locals[StorageKey.pending_sync_flips] as PendingSyncFlipMap | undefined) ?? {}) }
  const updated: WordMutationLog = { ...existing }
  let inferredChanged = false
  let pendingChanged = false
  for (const word of words) {
    if (!word) continue
    const prev = updated[word]
    if (!prev || timestamp >= prev.timestamp) {
      updated[word] = { state, timestamp }
    }
    if (word in inferred) {
      delete inferred[word]
      inferredChanged = true
    }
    if (word in pending) {
      delete pending[word]
      pendingChanged = true
    }
  }
  const toLocalSet: Record<string, any> = { [StorageKey.known_mutations]: updated }
  if (inferredChanged) {
    toLocalSet[StorageKey.inferred_known_mutations] = inferred
  }
  if (pendingChanged) {
    toLocalSet[StorageKey.pending_sync_flips] = pending
  }
  await chrome.storage.local.set(toLocalSet)
  return updated
}

/**
 * Reconciles Chrome Sync bitmap/unindexed diffs coming from ANOTHER Chrome profile into
 * local `known_mutations`.
 * - Local projection writebacks are recognized via `expectedProjectionSignatures` and ignored.
 * - Uncommitted staged ops (`op.tx` absent from `known_sync_commit.recentTx`) are strictly ignored,
 *   so failed restores or aborted Phase 1 writes never pollute receiving devices.
 * - Unindexed shards (`_u_*`, `unindexed_known`) are ONLY diffed against `last_committed_unindexed`
 *   when the complete unindexed set matches `known_sync_commit.unindexedHash`, preventing torn shard
 *   moves (in any event arrival order) from generating false additions or deletions.
 * - Mixed-version compatibility: if `knwon_update_timestamp` advances strictly past `known_sync_commit.ts`
 *   without a matching commit update, legacy v1.2.4 bitmap edits are applied immediately with inferred
 *   provenance (so they are never starved or resurrected by cloud merge, yet can still be corrected if
 *   a split modern commit arrives immediately afterward).
 * - Modern Phase 1 bitmap flips arriving before Phase 2 are persisted in `local.pending_sync_flips`
 *   and resolved atomically when `known_sync_commit` arrives.
 */
export async function reconcileSyncKnownChanges(
  changes: { [key: string]: chrome.storage.StorageChange },
  loadedDict?: WordInfoMap,
  fallbackTimestamp: number = Date.now()
): Promise<WordMutationLog | null> {
  let hasRemoteSyncOpsChange = false
  for (const key of SYNC_OPS_SHARD_KEYS) {
    if (changes[key]) {
      const matched = consumeMatchingProjectionWrite(key, changes[key].newValue)
      if (!matched) hasRemoteSyncOpsChange = true
    }
  }
  let hasRemoteCommitChange = false
  if (changes[StorageKey.known_sync_commit]) {
    const matched = consumeMatchingProjectionWrite(
      StorageKey.known_sync_commit,
      changes[StorageKey.known_sync_commit].newValue
    )
    if (!matched) hasRemoteCommitChange = true
  }
  let hasRemoteGlobalTsChange = false
  if (changes[StorageKey.knwon_update_timestamp]) {
    const matched = consumeMatchingProjectionWrite(
      StorageKey.knwon_update_timestamp,
      changes[StorageKey.knwon_update_timestamp].newValue
    )
    if (!matched) hasRemoteGlobalTsChange = true
  }

  const bucketEntries = Object.entries(changes).filter(([key, change]) => {
    if (!key.startsWith(BUCKET_PREFIX)) return false
    return !consumeMatchingProjectionWrite(key, change.newValue)
  })
  const unindexedEntries = Object.entries(changes).filter(([key, change]) => {
    if (key !== StorageKey.unindexed_known && !key.startsWith(UNINDEXED_SHARD_PREFIX)) return false
    return !consumeMatchingProjectionWrite(key, change.newValue)
  })

  if (
    bucketEntries.length === 0 &&
    unindexedEntries.length === 0 &&
    !hasRemoteSyncOpsChange &&
    !hasRemoteCommitChange &&
    !hasRemoteGlobalTsChange
  ) {
    return null
  }

  const liveSyncMetaAndOps = (await chrome.storage.sync.get([
    ...SYNC_OPS_SHARD_KEYS,
    StorageKey.known_sync_commit,
    StorageKey.knwon_update_timestamp
  ])) as Record<string, any>

  const effectiveOpsRecord: Record<string, any> = {}
  for (const key of SYNC_OPS_SHARD_KEYS) {
    effectiveOpsRecord[key] = key in changes ? changes[key].newValue : liveSyncMetaAndOps[key]
  }

  const rawCommit =
    StorageKey.known_sync_commit in changes
      ? changes[StorageKey.known_sync_commit].newValue
      : liveSyncMetaAndOps[StorageKey.known_sync_commit]
  const effectiveCommit = isValidSyncCommit(rawCommit) ? rawCommit : undefined

  const committedTxSet = new Set<string>(
    effectiveCommit
      ? [effectiveCommit.txId, ...(Array.isArray(effectiveCommit.recentTx) ? effectiveCommit.recentTx : [])]
      : []
  )

  const dict = loadedDict ?? ((await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined)
  const indexedWords = getIndexedWords(dict)

  const allLiveLedgerItems = collectSyncLedgerFromRecord(effectiveOpsRecord)
  let hasUncommittedStagedOps = false
  const committedLedgerItems: SyncLedgerItem[] = []
  for (const item of allLiveLedgerItems) {
    if (item.tx && !committedTxSet.has(item.tx)) {
      hasUncommittedStagedOps = true
      continue
    }
    if (!item.tx && !effectiveCommit && !Array.isArray(effectiveOpsRecord[StorageKey.known_sync_ops])) {
      continue
    }
    committedLedgerItems.push(item)
  }

  // Ledger items are stored newest-first; expand in reverse (oldest -> newest) so newer committed
  // batches supersede older committed batches for the same word while preserving skipped batches' exact timestamps!
  const committedOpByWord = new Map<string, SyncWordOp>()
  for (let i = committedLedgerItems.length - 1; i >= 0; i--) {
    for (const op of expandSyncLedgerToWordOps([committedLedgerItems[i]], indexedWords)) {
      const prev = committedOpByWord.get(op.w)
      if (!prev || op.t > prev.t || (op.t === prev.t && op.s === 'u')) {
        committedOpByWord.set(op.w, op)
      }
    }
  }

  const liveGlobalTs =
    typeof changes[StorageKey.knwon_update_timestamp]?.newValue === 'number'
      ? changes[StorageKey.knwon_update_timestamp].newValue
      : typeof liveSyncMetaAndOps[StorageKey.knwon_update_timestamp] === 'number'
        ? liveSyncMetaAndOps[StorageKey.knwon_update_timestamp]
        : fallbackTimestamp

  // Distinguish legacy v1.2.4 writes (global timestamp jumped past commit.ts without updating commit)
  // from in-flight modern Phase 1 writes (global timestamp stayed <= commit.ts while commit has not updated yet)
  const commitTs = effectiveCommit?.ts ?? 0
  const globalAdvancedBeyondCommit =
    typeof liveGlobalTs === 'number' &&
    liveGlobalTs > commitTs &&
    !(hasRemoteCommitChange && effectiveCommit && effectiveCommit.ts >= liveGlobalTs)

  const localRecord = await chrome.storage.local.get([
    StorageKey.known_mutations,
    StorageKey.inferred_known_mutations,
    StorageKey.pending_sync_flips,
    StorageKey.last_committed_unindexed,
    StorageKey.last_applied_commit_tx
  ])
  const existing = (localRecord[StorageKey.known_mutations] as WordMutationLog | undefined) ?? {}
  const inferred: InferredMutationMap = {
    ...((localRecord[StorageKey.inferred_known_mutations] as InferredMutationMap | undefined) ?? {})
  }
  const pending: PendingSyncFlipMap = {
    ...((localRecord[StorageKey.pending_sync_flips] as PendingSyncFlipMap | undefined) ?? {})
  }
  let lastCommittedUnindexed: string[] | undefined = Array.isArray(localRecord[StorageKey.last_committed_unindexed])
    ? [...localRecord[StorageKey.last_committed_unindexed]]
    : undefined
  let lastAppliedCommitTx: string =
    typeof localRecord[StorageKey.last_applied_commit_tx] === 'string'
      ? localRecord[StorageKey.last_applied_commit_tx]
      : ''

  const updated: WordMutationLog = { ...existing }
  let mutated = false
  let inferredMutated = false
  let pendingMutated = false
  let lastCommittedUnindexedMutated = false
  let lastAppliedCommitTxMutated = false

  const isInferredCurrent = (word: string): InferredMutationEntry | undefined => {
    const inf = inferred[word]
    const cur = updated[word]
    if (inf && cur && inf.state === cur.state && inf.timestamp === cur.timestamp) {
      return inf
    }
    return undefined
  }

  const applyExactOp = (word: string, state: 'known' | 'unknown', exactTs: number, sourceTxId?: string) => {
    const inf = isInferredCurrent(word)
    if (inf) {
      const baseline = inf.prev
      if (
        !baseline ||
        exactTs > baseline.timestamp ||
        (exactTs === baseline.timestamp && state === 'unknown' && baseline.state !== 'unknown')
      ) {
        updated[word] = { state, timestamp: exactTs }
      } else {
        updated[word] = baseline
      }
      delete inferred[word]
      mutated = true
      inferredMutated = true
    } else {
      const prev = updated[word]
      if (
        !prev ||
        exactTs > prev.timestamp ||
        (exactTs === prev.timestamp && state === 'unknown' && prev.state !== 'unknown')
      ) {
        updated[word] = { state, timestamp: exactTs }
        mutated = true
      }
      if (word in inferred) {
        delete inferred[word]
        inferredMutated = true
      }
    }
    if (word in pending) {
      // NEVER clear a pending Phase 1 flip using an op from a commit <= baseCommitSeq!
      const commitIsNewer = Boolean(
        effectiveCommit &&
          effectiveCommit.txId !== pending[word].baseCommitTxId &&
          effectiveCommit.seq > pending[word].baseCommitSeq
      )
      if (!sourceTxId || commitIsNewer) {
        delete pending[word]
        pendingMutated = true
      }
    }
  }

  const applyInferredFlip = (word: string, state: 'known' | 'unknown', ts: number) => {
    const prev = updated[word]
    if (
      !prev ||
      ts > prev.timestamp ||
      (ts === prev.timestamp && state === 'unknown' && prev.state !== 'unknown')
    ) {
      const priorNonInferred = isInferredCurrent(word)?.prev ?? (prev ? { ...prev } : undefined)
      updated[word] = { state, timestamp: ts }
      inferred[word] = {
        state,
        timestamp: ts,
        ...(priorNonInferred ? { prev: priorNonInferred } : {})
      }
      mutated = true
      inferredMutated = true
    }
    if (word in pending) {
      delete pending[word]
      pendingMutated = true
    }
  }

  const applyBitmapFlip = (word: string, state: 'known' | 'unknown') => {
    const exactOp = committedOpByWord.get(word)
    const exactMatchesState = Boolean(exactOp && exactOp.s === (state === 'known' ? 'k' : 'u'))

    // Case 1: Committed modern batch arrived together with this bitmap flip
    if (hasRemoteCommitChange && effectiveCommit && !globalAdvancedBeyondCommit) {
      const ts = exactMatchesState ? exactOp!.t : effectiveCommit.defaultTs
      applyExactOp(word, state, ts)
      return
    }

    // Case 2: Global timestamp advanced strictly past known_sync_commit.ts without commit updating
    // -> Legacy v1.2.4 client edit (or split Phase 2 before commit key arrived). Apply immediately with inferred provenance.
    if (globalAdvancedBeyondCommit) {
      applyInferredFlip(word, state, liveGlobalTs)
      return
    }

    // Case 3: Modern profile in-flight Phase 1 (bitmap arrived before Phase 2 commit, or failed restore before rollback)
    if (effectiveCommit || hasUncommittedStagedOps) {
      const existingPending = pending[word]
      if (existingPending && existingPending.state !== state) {
        // Opposite flip (e.g. failed Phase 1 rolled back) cancels pending flip cleanly
        delete pending[word]
      } else {
        pending[word] = {
          state,
          prevState: state === 'known' ? 'unknown' : 'known',
          baseCommitTxId: effectiveCommit?.txId ?? '',
          baseCommitSeq: effectiveCommit?.seq ?? 0,
          seenAt: Date.now()
        }
      }
      pendingMutated = true
      return
    }

    // Case 4: Pure legacy profile with no known_sync_commit & no staged ops
    applyInferredFlip(word, state, liveGlobalTs)
  }

  if (bucketEntries.length > 0 && dict && Object.keys(dict).length > 0) {
    for (const [bucket, change] of bucketEntries) {
      const bucketIndex = Number(bucket.replace(BUCKET_PREFIX, ''))
      const oldBits =
        typeof change.oldValue === 'string' && change.oldValue.length === BUCKET_SIZE
          ? change.oldValue
          : '0'.repeat(BUCKET_SIZE)
      const newBits =
        typeof change.newValue === 'string' && change.newValue.length === BUCKET_SIZE
          ? change.newValue
          : '0'.repeat(BUCKET_SIZE)

      for (let i = 0; i < BUCKET_SIZE; i++) {
        if (oldBits[i] === newBits[i]) continue
        const word = indexedWords[i + bucketIndex * BUCKET_SIZE]
        if (!word) continue
        applyBitmapFlip(word, newBits[i] === '1' ? 'known' : 'unknown')
      }
    }
  }

  // Handle split legacy v1.2.4 notification: `_b_*` arrived in Event 1 (creating pending flips),
  // and `knwon_update_timestamp` arrived alone in Event 2 advancing past `commit.ts`!
  if (hasRemoteGlobalTsChange && globalAdvancedBeyondCommit) {
    for (const [word, entry] of Object.entries({ ...pending })) {
      applyInferredFlip(word, entry.state, liveGlobalTs)
    }
  }

  // Unindexed words (`_u_*`, `unindexed_known`) are ONLY written by modern clients that publish
  // `known_sync_commit.unindexedHash`. Never apply torn intermediate shard states!
  if (unindexedEntries.length > 0 || (hasRemoteCommitChange && effectiveCommit)) {
    const allUnindexedKeys = [...UNINDEXED_SHARD_KEYS, StorageKey.unindexed_known]
    const liveUnindexedRecord = (await chrome.storage.sync.get(allUnindexedKeys)) as Record<string, any>

    const prevFullSet = new Set<string>()
    const nextFullSet = new Set<string>()
    const addArray = (target: Set<string>, val: unknown) => {
      if (!Array.isArray(val)) return
      for (const w of val) {
        if (typeof w === 'string' && w) target.add(w)
      }
    }

    for (const key of allUnindexedKeys) {
      if (key in changes) {
        addArray(prevFullSet, changes[key].oldValue)
        addArray(nextFullSet, changes[key].newValue)
      } else {
        addArray(prevFullSet, liveUnindexedRecord[key])
        addArray(nextFullSet, liveUnindexedRecord[key])
      }
    }

    if (lastCommittedUnindexed === undefined && unindexedEntries.length > 0) {
      lastCommittedUnindexed = Array.from(prevFullSet).sort()
      lastCommittedUnindexedMutated = true
    }

    const liveUnindexedWords = Array.from(nextFullSet).sort()
    const liveUnindexedHash = computeUnindexedHash(liveUnindexedWords)

    if (effectiveCommit && effectiveCommit.unindexedHash === liveUnindexedHash) {
      const baselineSet = new Set(lastCommittedUnindexed ?? Array.from(prevFullSet))
      for (const w of liveUnindexedWords) {
        if (!baselineSet.has(w)) {
          const exactOp = committedOpByWord.get(w)
          const ts = exactOp && exactOp.s === 'k' ? exactOp.t : effectiveCommit.defaultTs
          applyExactOp(w, 'known', ts)
        }
      }
      for (const w of baselineSet) {
        if (!nextFullSet.has(w)) {
          const exactOp = committedOpByWord.get(w)
          const ts = exactOp && exactOp.s === 'u' ? exactOp.t : effectiveCommit.defaultTs
          applyExactOp(w, 'unknown', ts)
        }
      }
      if (JSON.stringify(lastCommittedUnindexed) !== JSON.stringify(liveUnindexedWords)) {
        lastCommittedUnindexed = liveUnindexedWords
        lastCommittedUnindexedMutated = true
      }
    }
  }

  // When a GENUINELY NEW Phase 2 commit arrives, resolve pending flips belonging to older base commits
  // and apply all committed ledger ops. Never settle pending flips against the same old baseCommitTxId!
  if (hasRemoteCommitChange && effectiveCommit) {
    for (const [word, entry] of Object.entries({ ...pending })) {
      const isNewerCommit =
        effectiveCommit.txId !== entry.baseCommitTxId && effectiveCommit.seq > entry.baseCommitSeq
      if (!isNewerCommit) continue
      const exactOp = committedOpByWord.get(word)
      const ts =
        exactOp && exactOp.s === (entry.state === 'known' ? 'k' : 'u') ? exactOp.t : effectiveCommit.defaultTs
      applyExactOp(word, entry.state, ts)
    }
    for (const op of committedOpByWord.values()) {
      const state: 'known' | 'unknown' = op.s === 'k' ? 'known' : 'unknown'
      applyExactOp(op.w, state, op.t, op.tx)
    }
    // Correct any bootstrap inferred entries stamped with this commit's global ts
    for (const [word, inf] of Object.entries({ ...inferred })) {
      if (inf.timestamp === effectiveCommit.ts && !committedOpByWord.has(word)) {
        applyExactOp(word, inf.state, effectiveCommit.defaultTs, effectiveCommit.txId)
      }
    }
    if (lastAppliedCommitTx !== effectiveCommit.txId) {
      lastAppliedCommitTx = effectiveCommit.txId
      lastAppliedCommitTxMutated = true
    }
  } else if (hasRemoteSyncOpsChange && effectiveCommit) {
    for (const op of committedOpByWord.values()) {
      const state: 'known' | 'unknown' = op.s === 'k' ? 'known' : 'unknown'
      applyExactOp(op.w, state, op.t, op.tx)
    }
  } else if (hasRemoteSyncOpsChange && !effectiveCommit) {
    for (const op of committedOpByWord.values()) {
      if (op.tx) continue
      const state: 'known' | 'unknown' = op.s === 'k' ? 'known' : 'unknown'
      applyExactOp(op.w, state, op.t)
    }
  }

  if (
    mutated ||
    inferredMutated ||
    pendingMutated ||
    lastCommittedUnindexedMutated ||
    lastAppliedCommitTxMutated
  ) {
    const toLocalSet: Record<string, any> = {}
    if (mutated) toLocalSet[StorageKey.known_mutations] = updated
    if (inferredMutated) toLocalSet[StorageKey.inferred_known_mutations] = inferred
    if (pendingMutated) toLocalSet[StorageKey.pending_sync_flips] = pending
    if (lastCommittedUnindexedMutated) toLocalSet[StorageKey.last_committed_unindexed] = lastCommittedUnindexed
    if (lastAppliedCommitTxMutated) toLocalSet[StorageKey.last_applied_commit_tx] = lastAppliedCommitTx
    await chrome.storage.local.set(toLocalSet)
  }
  return updated
}

export function mergeKnownMaps(
  localKnowns: WordMap,
  remoteKnowns: WordMap | undefined,
  localMutations: WordMutationLog = {},
  remoteMutations: WordMutationLog = {},
  dict?: WordInfoMap
): { known: WordMap; mutations: WordMutationLog } {
  const normalizeWord = (word: string) => (dict && word in dict ? dict[word].o : word)

  const mergedMutations: WordMutationLog = {}
  const applyLog = (log: WordMutationLog) => {
    for (const [rawWord, entry] of Object.entries(log)) {
      const word = normalizeWord(rawWord)
      if (!word || !entry || (entry.state !== 'known' && entry.state !== 'unknown')) continue
      const ts = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : 0
      const prev = mergedMutations[word]
      if (!prev || ts > prev.timestamp || (ts === prev.timestamp && entry.state === 'unknown')) {
        mergedMutations[word] = { state: entry.state, timestamp: ts }
      }
    }
  }
  applyLog(localMutations)
  applyLog(remoteMutations)

  const combined: WordMap = {}
  const addKnowns = (source?: WordMap) => {
    if (!source) return
    for (const rawWord in source) {
      const word = normalizeWord(rawWord)
      if (word) {
        combined[word] = 'o'
      }
    }
  }
  addKnowns(localKnowns)
  addKnowns(remoteKnowns)

  for (const [word, entry] of Object.entries(mergedMutations)) {
    if (entry.state === 'unknown') {
      delete combined[word]
    } else if (entry.state === 'known') {
      combined[word] = 'o'
    }
  }

  return { known: combined, mutations: mergedMutations }
}

export async function mergeKnowns(
  gDriveKnowns?: WordMap,
  gDriveUpdateTime: number = 0,
  remoteMutations?: WordMutationLog
) {
  const dict = (await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined
  // Check if a GENUINELY NEW Phase 2 commit OR a legacy global timestamp advance arrived in sync
  // while pending flips exist, without EVER replaying an already-applied old commit!
  const localMeta = await chrome.storage.local.get([
    StorageKey.pending_sync_flips,
    StorageKey.last_applied_commit_tx
  ])
  const pendingBefore = (localMeta[StorageKey.pending_sync_flips] as PendingSyncFlipMap | undefined) ?? {}
  const lastAppliedCommitTx =
    typeof localMeta[StorageKey.last_applied_commit_tx] === 'string'
      ? localMeta[StorageKey.last_applied_commit_tx]
      : ''

  if (Object.keys(pendingBefore).length > 0) {
    const liveSyncCheck = await chrome.storage.sync.get([
      StorageKey.known_sync_commit,
      StorageKey.knwon_update_timestamp
    ])
    const liveCommit = isValidSyncCommit(liveSyncCheck[StorageKey.known_sync_commit])
      ? liveSyncCheck[StorageKey.known_sync_commit]
      : undefined
    const liveGlobalTs =
      typeof liveSyncCheck[StorageKey.knwon_update_timestamp] === 'number'
        ? liveSyncCheck[StorageKey.knwon_update_timestamp]
        : 0

    const hasNewerUnappliedCommit = Boolean(
      liveCommit &&
        liveCommit.txId !== lastAppliedCommitTx &&
        Object.values(pendingBefore).some(
          entry => liveCommit.txId !== entry.baseCommitTxId && liveCommit.seq > entry.baseCommitSeq
        )
    )
    if (hasNewerUnappliedCommit && liveCommit) {
      await reconcileSyncKnownChanges(
        { [StorageKey.known_sync_commit]: { oldValue: undefined, newValue: liveCommit } },
        dict
      )
    } else if (liveGlobalTs > (liveCommit?.ts ?? 0)) {
      await reconcileSyncKnownChanges(
        { [StorageKey.knwon_update_timestamp]: { oldValue: liveCommit?.ts ?? 0, newValue: liveGlobalTs } },
        dict,
        liveGlobalTs
      )
    }
  }

  // `getAllKnownSync` returns the committed snapshot (reverts uncommitted Phase 1 flips to `prevState`)
  const KnownSynced = await getAllKnownSync(dict)
  const syncUpdateTime = (await getSyncValue(StorageKey.knwon_update_timestamp)) ?? 0
  const localMutations = ((await getLocalValue(StorageKey.known_mutations)) as WordMutationLog | undefined) ?? {}
  const remainingPending =
    ((await getLocalValue(StorageKey.pending_sync_flips)) as PendingSyncFlipMap | undefined) ?? {}

  if (!gDriveKnowns && !remoteMutations) {
    return [KnownSynced, syncUpdateTime, localMutations] as const
  }

  const { known: mergedOriginKnowns, mutations: mergedMutations } = mergeKnownMaps(
    KnownSynced,
    gDriveKnowns,
    localMutations,
    remoteMutations ?? {},
    dict
  )

  // Keep any word still mid-flight in `pending_sync_flips` at its LAST COMMITTED state (`prevState`)
  // and skip writing its sync bit until Phase 2 either commits or rolls back.
  for (const [pendingWord, pendingEntry] of Object.entries(remainingPending)) {
    if (pendingEntry.prevState === 'known') {
      mergedOriginKnowns[pendingWord] = 'o'
    } else {
      delete mergedOriginKnowns[pendingWord]
    }
    if (pendingWord in localMutations) {
      mergedMutations[pendingWord] = localMutations[pendingWord]
    } else {
      delete mergedMutations[pendingWord]
    }
  }

  if (JSON.stringify(mergedMutations) !== JSON.stringify(localMutations)) {
    await chrome.storage.local.set({ [StorageKey.known_mutations]: mergedMutations })
  }

  const diffWords: string[] = []
  const allWords = new Set([...Object.keys(KnownSynced), ...Object.keys(mergedOriginKnowns)])
  for (const word of allWords) {
    if (word in remainingPending) continue
    if (word in KnownSynced !== word in mergedOriginKnowns) {
      diffWords.push(word)
    }
  }

  if (diffWords.length > 0) {
    const wordTimestamps: Record<string, number> = {}
    let maxDiffMutationTs = 0
    for (const w of diffWords) {
      const ts = mergedMutations[w]?.timestamp ?? gDriveUpdateTime
      wordTimestamps[w] = ts
      if (ts > maxDiffMutationTs) maxDiffMutationTs = ts
    }
    const projectionTs = Math.max(syncUpdateTime, maxDiffMutationTs || gDriveUpdateTime)
    await syncUpKnowns(diffWords, mergedOriginKnowns, projectionTs, { isProjection: true, wordTimestamps })
    return [mergedOriginKnowns, projectionTs, mergedMutations] as const
  }

  return [mergedOriginKnowns, syncUpdateTime, mergedMutations] as const
}

/**
 * Union-Find structure to connect context records sharing any primary ID or alias ID,
 * ensuring edited folded records replace older alias snapshots cleanly instead of duplicating.
 */
class DisjointSet {
  private parent = new Map<string, string>()

  find(x: string): string {
    const p = this.parent.get(x)
    if (p === undefined) {
      this.parent.set(x, x)
      return x
    }
    if (p === x) return x
    const root = this.find(p)
    this.parent.set(x, root)
    return root
  }

  union(a: string, b: string) {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra !== rb) {
      this.parent.set(rb, ra)
    }
  }
}

export function mergeContextMaps(
  localContexts: ContextMap,
  remoteContexts?: ContextMap,
  localTombstones: ContextTombstoneMap = {},
  remoteTombstones: ContextTombstoneMap = {}
): { contexts: ContextMap; tombstones: ContextTombstoneMap } {
  const mergedTombstones = sanitizeTombstones(localTombstones)
  for (const [id, ts] of Object.entries(sanitizeTombstones(remoteTombstones))) {
    if (!mergedTombstones[id] || ts > mergedTombstones[id]) {
      mergedTombstones[id] = ts
    }
  }

  const merged: ContextMap = {}
  const allWords = new Set([...Object.keys(localContexts), ...Object.keys(remoteContexts ?? {})])

  for (const word of allWords) {
    const allItems: WordContext[] = []
    const pushNormalized = (list?: WordContext[]) => {
      if (!Array.isArray(list)) return
      for (const raw of list) {
        const id = getContextStableId(raw)
        const aliases = getAllContextIds(raw).filter(a => a !== id)
        allItems.push({
          ...raw,
          id,
          ...(aliases.length > 0 ? { aliases } : {}),
          updatedAt: raw.updatedAt ?? raw.timestamp ?? 0
        })
      }
    }

    pushNormalized(localContexts[word])
    pushNormalized(remoteContexts?.[word])

    if (allItems.length === 0) continue

    // Step 1: Connect all records sharing any primary ID or alias ID into equivalence classes
    const uf = new DisjointSet()
    for (const item of allItems) {
      const ids = getAllContextIds(item)
      const anchor = ids[0]
      uf.find(anchor)
      for (let i = 1; i < ids.length; i++) {
        uf.union(anchor, ids[i])
      }
    }

    // Step 2: Pick the latest version within each connected component & union all its IDs
    const components = new Map<string, { winner: WordContext; allIds: Set<string> }>()
    for (const item of allItems) {
      const ids = getAllContextIds(item)
      const root = uf.find(ids[0])
      const comp = components.get(root)
      if (!comp) {
        components.set(root, { winner: item, allIds: new Set(ids) })
      } else {
        for (const id of ids) comp.allIds.add(id)
        const prevTime = comp.winner.updatedAt ?? comp.winner.timestamp ?? 0
        const itemTime = item.updatedAt ?? item.timestamp ?? 0
        if (itemTime > prevTime) {
          comp.winner = item
        }
      }
    }

    // Step 3: Fold distinct components that have identical text, preserving all merged alias IDs
    const byText = new Map<string, { winner: WordContext; allIds: Set<string> }>()
    for (const comp of components.values()) {
      const prev = byText.get(comp.winner.text)
      if (!prev) {
        byText.set(comp.winner.text, comp)
      } else {
        const prevTime = prev.winner.updatedAt ?? prev.winner.timestamp ?? 0
        const currTime = comp.winner.updatedAt ?? comp.winner.timestamp ?? 0
        const winner = currTime > prevTime ? comp.winner : prev.winner
        const combinedIds = new Set([...prev.allIds, ...comp.allIds])
        byText.set(winner.text, { winner, allIds: combinedIds })
      }
    }

    // Step 4: Drop tombstoned items (checking every ID in the equivalence class)
    const surviving: WordContext[] = []
    for (const { winner, allIds } of byText.values()) {
      const itemTime = winner.updatedAt ?? winner.timestamp ?? 0
      let maxDeletedAt = -1
      for (const id of allIds) {
        const ts = mergedTombstones[id]
        if (ts !== undefined && ts > maxDeletedAt) {
          maxDeletedAt = ts
        }
      }

      if (maxDeletedAt >= itemTime) {
        for (const id of allIds) {
          if (!mergedTombstones[id] || maxDeletedAt > mergedTombstones[id]) {
            mergedTombstones[id] = maxDeletedAt
          }
        }
        continue
      }

      const primaryId = getContextStableId(winner)
      const aliases = Array.from(allIds).filter(id => id !== primaryId)
      surviving.push({
        ...winner,
        id: primaryId,
        ...(aliases.length > 0 ? { aliases } : {})
      })
    }

    if (surviving.length > 0) {
      merged[word] = surviving.sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
    }
  }

  return { contexts: sanitizeContextsForExport(merged), tombstones: mergedTombstones }
}

export async function mergeContexts(
  remoteContext?: ContextMap,
  _remoteUpdateTime: number = 0,
  remoteTombstones?: ContextTombstoneMap
) {
  const localUpdateTime: number = (await getLocalValue(StorageKey.context_update_timestamp)) ?? 0
  const contextLocal: ContextMap = (await getLocalValue(StorageKey.context)) ?? {}
  const localTombstones: ContextTombstoneMap = (await getLocalValue(StorageKey.context_tombstones)) ?? {}

  const { contexts: mergedContexts, tombstones: mergedTombstones } = mergeContextMaps(
    contextLocal,
    remoteContext,
    localTombstones,
    remoteTombstones ?? {}
  )

  const changed =
    JSON.stringify(mergedContexts) !== JSON.stringify(contextLocal) ||
    JSON.stringify(mergedTombstones) !== JSON.stringify(localTombstones)

  const nextUpdateTime = changed ? Date.now() : localUpdateTime

  if (changed) {
    await chrome.storage.local.set({
      [StorageKey.context]: mergedContexts,
      [StorageKey.context_tombstones]: mergedTombstones,
      [StorageKey.context_update_timestamp]: nextUpdateTime
    })
  }

  return [mergedContexts, nextUpdateTime, mergedTombstones] as const
}

// clean up unused context words
export function cleanupContexts(contexts: ContextMap, known: WordMap) {
  const cleanContexts = Object.fromEntries(
    Object.entries(contexts).filter(([word]) => {
      return !(word in known)
    })
  )
  return cleanContexts
}

export async function getLocalValue(key: StorageKey) {
  return (await chrome.storage.local.get(key))[key]
}

export async function getSyncValue(key: StorageKey | LegacySyncIndexKey | BucketIndex) {
  return (await chrome.storage.sync.get(key))[key]
}

/**
 * group storage.sync items by word prefix, to avoid hitting the 512 items and 8kb limit per item.
 */
const _LEGACY_STORAGE_KEY_INDICES =
  'prot prop pres inte disc cont cons conc uns unr uni unf und unc una tri tra sup sub str sto ste sta spi spe sho sha scr sch sca sal ret res rep ref red rec rea pro pri pre pol per pen par mon mis min met mar man int ins inf ind inc imp hea har gra for ext exp dis des dep dem def dec cra cou cor con com col chi che cha cat car can cal bra bar bac ant zy zw zu zo zl zi ze za yu yt yo yl yi ye ya xy xm xe xa wy wu wr wo wi wh we wa vy vu vr vo vi ve va ux uv ut us ur up un um ul uk ui ug ud ub ua tz ty tw tu ts tr to ti th te tc ta sy sw sv su st sq sp so sn sm sl sk si sh sg sf se sc sa ry ru ro ri rh re ra qu qo qi qa py pu pt ps pr po pn pl pi ph pf pe pa oz oy ox ow ov ou ot os or op oo on om ol ok oj oi oh og of oe od oc ob oa ny nu nt no ni ng ne na my mu mo mn mi mf me ma ly lw lu lo ll li le la ky kw kv ku kr ko kn kl ki kh ke ka jy ju jo ji je ja iz ix iv it is ir ip io in im il ik ij ig if id ic ib ia hy hu hr ho hi he ha gy gu gr go gn gl gi gh ge ga fu fr fo fl fj fi fe fa ey ex ew ev eu et es er eq ep eo en em el ek ej ei eg ef ee ed ec eb ea dz dy dw du dr do dj di dh de da cz cy cu ct cr co cn cl ci ch ce ca by bu br bo bl bi bh be bd ba az ay ax aw av au at as ar aq ap ao an am al ak aj ai ah ag af ae ad ac ab aa a'.split(
    ' '
  )

type LegacySyncIndexKey = (typeof _LEGACY_STORAGE_KEY_INDICES)[number]
const DATA_MIGRATED = 'migrated_to_bitmap'
let migratingPromise: Promise<void> | null = null

export async function migrateToBitmap(loadedDict?: WordInfoMap): Promise<void> {
  if (await getSyncValue(DATA_MIGRATED)) return
  if (migratingPromise) {
    return migratingPromise
  }

  migratingPromise = (async () => {
    const dict = loadedDict ?? ((await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined)
    if (!dict || Object.keys(dict).length === 0) {
      throw new Error('Cannot migrate legacy known words before dictionary is loaded.')
    }

    const legacyWordMap = await _getLegacyAllKnowns()
    const allChanges: Record<string, 'known'> = {}
    const expectedWords = new Set<string>()

    for (const rawWord of Object.keys(legacyWordMap)) {
      const origin = dict[rawWord]?.o ?? rawWord
      if (!origin) continue
      allChanges[origin] = 'known'
      expectedWords.add(origin)
    }

    if (expectedWords.size > 0) {
      await patchKnownWordsInSync(allChanges, dict, undefined, { isProjection: true })

      // Verify EVERY migrated word (both bitmap-indexed and sharded unindexed) is readable through the new path
      const record = (await chrome.storage.sync.get([
        ...BUCKET_INDICES,
        ...UNINDEXED_SHARD_KEYS,
        StorageKey.unindexed_known
      ])) as Record<string, any>
      const indexedWords = getIndexedWords(dict)
      const persisted = new Set<string>()

      for (const [bucket, bitmap] of Object.entries(record)) {
        if (!bucket.startsWith(BUCKET_PREFIX) || typeof bitmap !== 'string') continue
        for (const w of indexBitmap2Words(Number(bucket.replace(BUCKET_PREFIX, '')), bitmap, indexedWords)) {
          persisted.add(w)
        }
      }
      for (const w of collectUnindexedWordsFromRecord(record)) {
        persisted.add(w)
      }

      for (const word of expectedWords) {
        if (!persisted.has(word)) {
          throw new Error(`Bitmap migration verification failed for word "${word}".`)
        }
      }
    }

    await chrome.storage.sync.set({ [DATA_MIGRATED]: true })
    await chrome.storage.sync.remove(_LEGACY_STORAGE_KEY_INDICES)
  })()

  try {
    await migratingPromise
  } finally {
    migratingPromise = null
  }
}

async function _getLegacyAllKnowns() {
  const record = (await chrome.storage.sync.get(_LEGACY_STORAGE_KEY_INDICES)) as Record<
    LegacySyncIndexKey,
    string[] | string
  >
  const wordEntries = Object.values(record)
    .map(valueAsArray)
    .flat()
    .filter(w => !!w)
    .map(word => [word, 'o'])
  return Object.fromEntries(wordEntries) as WordMap
}
