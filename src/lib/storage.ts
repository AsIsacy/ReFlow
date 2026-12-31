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

type SyncWordOp = {
  w: string
  s: 'k' | 'u'
  t: number
  p?: 1
}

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

function trimSyncOpsToBudget(ops: SyncWordOp[]): SyncWordOp[] {
  // Keep latest entry per word, ordered newest-first, capped below Chrome Sync's 8KB item quota
  const byWord = new Map<string, SyncWordOp>()
  for (const op of ops) {
    if (!op || typeof op.w !== 'string' || !op.w || (op.s !== 'k' && op.s !== 'u') || typeof op.t !== 'number') {
      continue
    }
    const prev = byWord.get(op.w)
    if (!prev || op.t > prev.t || (op.t === prev.t && op.s === 'u')) {
      byWord.set(op.w, op)
    }
  }
  const sorted = Array.from(byWord.values()).sort((a, b) => b.t - a.t)
  const kept: SyncWordOp[] = []
  let bytes = 2 // "[]"
  for (const op of sorted) {
    const entryBytes = utf8ByteLength(JSON.stringify(op)) + (kept.length > 0 ? 1 : 0)
    if (bytes + entryBytes > SYNC_OPS_MAX_BYTES) break
    kept.push(op)
    bytes += entryBytes
  }
  return kept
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
function deterministicHash128(input: string): string {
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

  const dict = loadedDict ?? ((await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined)
  const record = (await chrome.storage.sync.get([
    ...BUCKET_INDICES,
    ...UNINDEXED_SHARD_KEYS,
    StorageKey.unindexed_known
  ])) as Record<string, any>

  const words: string[] = []
  if (dict && Object.keys(dict).length > 0) {
    const indexedWords = getIndexedWords(dict)
    for (const [bucket, bitmap] of Object.entries(record)) {
      if (!bucket.startsWith(BUCKET_PREFIX) || typeof bitmap !== 'string') continue
      const bucketIndex = Number(bucket.replace(BUCKET_PREFIX, ''))
      words.push(...indexBitmap2Words(bucketIndex, bitmap, indexedWords))
    }
  }

  words.push(...collectUnindexedWordsFromRecord(record))

  return Object.fromEntries(words.map(word => [word, 'o'])) as WordMap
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

/**
 * Surgical bit-level patcher: ONLY flips bits for words explicitly present in `wordChanges`.
 * Unrelated words sharing the same 400-bit bucket are preserved untouched from latest remote sync.
 * Unindexed words are stored across size-bounded `_u_*` shards to respect Chrome Sync's 8KB item quota.
 */
export async function patchKnownWordsInSync(
  wordChanges: Record<string, 'known' | 'unknown'>,
  dict: WordInfoMap,
  updateTime?: number,
  options: { isProjection?: boolean; wordTimestamps?: Record<string, number> } = {}
): Promise<boolean> {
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

  const toSyncWrite: Record<string, any> = {}
  const toSyncRemove: string[] = []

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
        toSyncWrite[bucket] = nextBitmap
      }
    }
  }

  if (unindexedOps.size > 0) {
    const existingRecord = (await chrome.storage.sync.get([
      ...UNINDEXED_SHARD_KEYS,
      StorageKey.unindexed_known
    ])) as Record<string, any>
    const existingWords = collectUnindexedWordsFromRecord(existingRecord)
    const nextSet = new Set(existingWords)
    for (const [word, state] of unindexedOps.entries()) {
      if (state === 'known') {
        nextSet.add(word)
      } else {
        nextSet.delete(word)
      }
    }

    const nextShards = shardUnindexedWords(Array.from(nextSet))
    for (let i = 0; i < MAX_UNINDEXED_SHARDS; i++) {
      const key = `${UNINDEXED_SHARD_PREFIX}${i}`
      const prevShard = existingRecord[key]
      const nextShard = nextShards[i]
      if (nextShard) {
        if (JSON.stringify(prevShard) !== JSON.stringify(nextShard)) {
          toSyncWrite[key] = nextShard
        }
      } else if (prevShard !== undefined) {
        toSyncRemove.push(key)
      }
    }
    if (existingRecord[StorageKey.unindexed_known] !== undefined) {
      toSyncRemove.push(StorageKey.unindexed_known)
    }
  }

  const hasWrites = Object.keys(toSyncWrite).length > 0
  const hasRemovals = toSyncRemove.length > 0
  if (!hasWrites && !hasRemovals) return false

  // Propagate per-word timestamps & source via `known_sync_ops` so other Chrome devices never
  // infer a word's version from the shared global `knwon_update_timestamp`.
  const existingOpsRaw = await getSyncValue(StorageKey.known_sync_ops)
  const existingOps: SyncWordOp[] = Array.isArray(existingOpsRaw) ? existingOpsRaw : []
  const newOps: SyncWordOp[] = []
  for (const { word, state } of normalizedChangeEntries) {
    const wordTs = options.wordTimestamps?.[word] ?? updateTime
    if (wordTs !== undefined && Number.isFinite(wordTs)) {
      newOps.push({
        w: word,
        s: state === 'known' ? 'k' : 'u',
        t: wordTs,
        ...(options.isProjection ? { p: 1 } : {})
      })
    }
  }
  if (newOps.length > 0) {
    toSyncWrite[StorageKey.known_sync_ops] = trimSyncOpsToBudget([...existingOps, ...newOps])
  }

  if (options.isProjection) {
    for (const [k, v] of Object.entries(toSyncWrite)) {
      recordProjectionWrite(k, v)
    }
    for (const k of toSyncRemove) {
      recordProjectionWrite(k, undefined)
    }
  }

  if (updateTime !== undefined && Number.isFinite(updateTime)) {
    const currentTs = (await getSyncValue(StorageKey.knwon_update_timestamp)) ?? 0
    if (!options.isProjection || updateTime > currentTs) {
      toSyncWrite[StorageKey.knwon_update_timestamp] = updateTime
    }
  }

  if (Object.keys(toSyncWrite).length > 0) {
    await chrome.storage.sync.set(toSyncWrite)
  }
  if (hasRemovals) {
    await chrome.storage.sync.remove(toSyncRemove)
  }
  return true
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
  const existing = ((await getLocalValue(StorageKey.known_mutations)) as WordMutationLog | undefined) ?? {}
  const updated: WordMutationLog = { ...existing }
  for (const word of words) {
    if (!word) continue
    const prev = updated[word]
    if (!prev || timestamp >= prev.timestamp) {
      updated[word] = { state, timestamp }
    }
  }
  await chrome.storage.local.set({ [StorageKey.known_mutations]: updated })
  return updated
}

/**
 * Reconciles Chrome Sync bitmap/unindexed diffs coming from ANOTHER Chrome profile into
 * local `known_mutations`. Local projection writebacks (cloud merges, migrations, restores)
 * are recognized via `expectedProjectionSignatures` and ignored so they never forge fresh timestamps.
 */
export async function reconcileSyncKnownChanges(
  changes: { [key: string]: chrome.storage.StorageChange },
  loadedDict?: WordInfoMap,
  fallbackTimestamp: number = Date.now()
): Promise<WordMutationLog | null> {
  if (changes[StorageKey.known_sync_ops]) {
    consumeMatchingProjectionWrite(StorageKey.known_sync_ops, changes[StorageKey.known_sync_ops].newValue)
  }

  const bucketEntries = Object.entries(changes).filter(([key, change]) => {
    if (!key.startsWith(BUCKET_PREFIX)) return false
    return !consumeMatchingProjectionWrite(key, change.newValue)
  })
  const unindexedEntries = Object.entries(changes).filter(([key, change]) => {
    if (key !== StorageKey.unindexed_known && !key.startsWith(UNINDEXED_SHARD_PREFIX)) return false
    return !consumeMatchingProjectionWrite(key, change.newValue)
  })

  if (bucketEntries.length === 0 && unindexedEntries.length === 0 && !changes[StorageKey.known_sync_ops]) {
    return null
  }

  // Read per-word sync op log first so receiving devices apply each word's exact timestamp
  // instead of inferring it from the shared global `knwon_update_timestamp`.
  const syncOpsRaw =
    changes[StorageKey.known_sync_ops]?.newValue ?? (await getSyncValue(StorageKey.known_sync_ops))
  const opByWord = new Map<string, SyncWordOp>()
  if (Array.isArray(syncOpsRaw)) {
    for (const op of syncOpsRaw as SyncWordOp[]) {
      if (!op || typeof op.w !== 'string' || (op.s !== 'k' && op.s !== 'u') || typeof op.t !== 'number') continue
      const prev = opByWord.get(op.w)
      if (!prev || op.t > prev.t || (op.t === prev.t && op.s === 'u')) {
        opByWord.set(op.w, op)
      }
    }
  }

  const fallbackSyncTs =
    typeof changes[StorageKey.knwon_update_timestamp]?.newValue === 'number'
      ? changes[StorageKey.knwon_update_timestamp].newValue
      : ((await getSyncValue(StorageKey.knwon_update_timestamp)) ?? fallbackTimestamp)

  const existing = ((await getLocalValue(StorageKey.known_mutations)) as WordMutationLog | undefined) ?? {}
  const updated: WordMutationLog = { ...existing }
  let mutated = false

  const applyFlip = (word: string, state: 'known' | 'unknown') => {
    const exactOp = opByWord.get(word)
    // Prefer the exact per-word timestamp carried in known_sync_ops; only fall back to
    // shared timestamp when communicating with an older client that does not emit known_sync_ops.
    const wordTs = exactOp && (exactOp.s === (state === 'known' ? 'k' : 'u')) ? exactOp.t : fallbackSyncTs
    const prev = updated[word]
    if (!prev || wordTs > prev.timestamp || (wordTs === prev.timestamp && state === 'unknown' && prev.state !== 'unknown')) {
      updated[word] = { state, timestamp: wordTs }
      mutated = true
    }
  }

  if (bucketEntries.length > 0) {
    const dict = loadedDict ?? ((await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined)
    if (dict && Object.keys(dict).length > 0) {
      const indexedWords = getIndexedWords(dict)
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
          applyFlip(word, newBits[i] === '1' ? 'known' : 'unknown')
        }
      }
    }
  }

  if (unindexedEntries.length > 0) {
    // Reconcile against the FULL live set of unindexed words across all shards + legacy single key
    // so shard reshuffling or migrating single-key -> _u_* never produces false deletions.
    const liveRecord = (await chrome.storage.sync.get([
      ...UNINDEXED_SHARD_KEYS,
      StorageKey.unindexed_known
    ])) as Record<string, any>
    const liveUnindexedSet = new Set(collectUnindexedWordsFromRecord(liveRecord))

    const candidateOld = new Set<string>()
    const candidateNew = new Set<string>()
    for (const [, change] of unindexedEntries) {
      if (Array.isArray(change.oldValue)) {
        for (const w of change.oldValue) {
          if (typeof w === 'string' && w) candidateOld.add(w)
        }
      }
      if (Array.isArray(change.newValue)) {
        for (const w of change.newValue) {
          if (typeof w === 'string' && w) candidateNew.add(w)
        }
      }
    }

    for (const w of candidateNew) {
      if (liveUnindexedSet.has(w) && !candidateOld.has(w)) {
        applyFlip(w, 'known')
      }
    }
    for (const w of candidateOld) {
      if (!liveUnindexedSet.has(w)) {
        applyFlip(w, 'unknown')
      }
    }
  }

  // Also absorb any exact per-word ops that arrived in known_sync_ops directly
  if (changes[StorageKey.known_sync_ops]) {
    for (const op of opByWord.values()) {
      const state: 'known' | 'unknown' = op.s === 'k' ? 'known' : 'unknown'
      const prev = updated[op.w]
      if (!prev || op.t > prev.timestamp || (op.t === prev.timestamp && state === 'unknown' && prev.state !== 'unknown')) {
        updated[op.w] = { state, timestamp: op.t }
        mutated = true
      }
    }
  }

  if (mutated) {
    await chrome.storage.local.set({ [StorageKey.known_mutations]: updated })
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
  const KnownSynced = await getAllKnownSync()
  const syncUpdateTime = (await getSyncValue(StorageKey.knwon_update_timestamp)) ?? 0
  const localMutations = ((await getLocalValue(StorageKey.known_mutations)) as WordMutationLog | undefined) ?? {}

  if (!gDriveKnowns && !remoteMutations) {
    return [KnownSynced, syncUpdateTime, localMutations] as const
  }

  const dict = (await getLocalValue(StorageKey.dict)) as WordInfoMap | undefined
  const { known: mergedOriginKnowns, mutations: mergedMutations } = mergeKnownMaps(
    KnownSynced,
    gDriveKnowns,
    localMutations,
    remoteMutations ?? {},
    dict
  )

  if (JSON.stringify(mergedMutations) !== JSON.stringify(localMutations)) {
    await chrome.storage.local.set({ [StorageKey.known_mutations]: mergedMutations })
  }

  const diffWords: string[] = []
  const allWords = new Set([...Object.keys(KnownSynced), ...Object.keys(mergedOriginKnowns)])
  for (const word of allWords) {
    if (word in KnownSynced !== word in mergedOriginKnowns) {
      diffWords.push(word)
    }
  }

  if (diffWords.length > 0) {
    // Pass exact per-word mutation timestamps so receiving Chrome devices never infer versions
    // from the shared global timestamp.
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
