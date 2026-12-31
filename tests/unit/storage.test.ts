import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearExpectedProjectionSignatures,
  getAllContextIds,
  getAllKnownSync,
  getContextStableId,
  mergeContextMaps,
  mergeKnownMaps,
  mergeKnowns,
  migrateToBitmap,
  reconcileSyncKnownChanges,
  shardUnindexedWords,
  syncUpKnowns,
  UNINDEXED_SHARD_PREFIX
} from '../../src/lib/storage'
import {
  applyOpenAICredentialsUpdate,
  applySettingsPatchInBackground,
  computeLegacyCredentialsSnapshotHash,
  DEFAULT_OPENAI_API_PROXY,
  getOpenAICredentialsState,
  isValidOpenAIApiProxy,
  migrateLegacyCredentialsFromSync,
  purgeLegacyCredentialsFromSync,
  sanitizeSettingsForSync,
  unwrapSettingsV2
} from '../../src/lib/settings'
import {
  getBackupData,
  getMergedData,
  isGoogleDriveSyncEnabled,
  restoreBackupInBackground,
  SYNC_ALARM_NAME,
  syncWithDrive,
  triggerGoogleDriveSyncJob,
  validateBackupData
} from '../../src/lib/backup/sync'
import { StorageKey, WordInfoMap } from '../../src/constant'

function createMockChromeStorage(
  initialLocal: Record<string, any> = {},
  initialSync: Record<string, any> = {},
  options: { failSyncSet?: boolean } = {}
) {
  const localStore: Record<string, any> = { ...initialLocal }
  const syncStore: Record<string, any> = { ...initialSync }

  const makeArea = (store: Record<string, any>, failSet = false) => ({
    get: vi.fn(async (keys?: string | string[] | Record<string, any>) => {
      if (!keys) return { ...store }
      if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {}
      if (Array.isArray(keys)) {
        const res: Record<string, any> = {}
        for (const k of keys) {
          if (k in store) res[k] = store[k]
        }
        return res
      }
      const res: Record<string, any> = {}
      for (const [k, def] of Object.entries(keys)) {
        res[k] = k in store ? store[k] : def
      }
      return res
    }),
    set: vi.fn(async (items: Record<string, any>) => {
      if (failSet) throw new Error('Simulated storage quota failure')
      for (const [k, v] of Object.entries(items)) {
        const byteSize = new TextEncoder().encode(JSON.stringify(v)).length
        if (byteSize > 8192 && store === syncStore) {
          throw new Error(`QUOTA_BYTES_PER_ITEM exceeded for key ${k}: ${byteSize} bytes`)
        }
      }
      Object.assign(store, items)
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        delete store[k]
      }
    })
  })

  const alarms = {
    create: vi.fn(),
    clear: vi.fn()
  }

  vi.stubGlobal('chrome', {
    storage: {
      local: makeArea(localStore, false),
      sync: makeArea(syncStore, options.failSyncSet)
    },
    alarms
  })

  return { localStore, syncStore, alarms }
}

afterEach(() => {
  clearExpectedProjectionSignatures()
  vi.unstubAllGlobals()
})

describe('surgical bitmap patching, projection isolation & cross-device sync reconciliation', () => {
  const dict: WordInfoMap = {
    apple: { o: 'apple', l: 'p', i: 0 },
    apples: { o: 'apple', l: 'p' },
    banana: { o: 'banana', l: 'p', i: 1 },
    cherry: { o: 'cherry', l: '4', i: 2 },
    date: { o: 'date', l: '4', i: 3 }
  }

  it('deleting apple only clears bit 0 and preserves unrelated same-bucket word banana', async () => {
    const initialBucket = '11' + '0'.repeat(398)
    const { syncStore } = createMockChromeStorage(
      { [StorageKey.dict]: dict },
      { migrated_to_bitmap: true, _b_0: initialBucket }
    )

    await syncUpKnowns(['apple'], {}, 2000)

    expect(syncStore._b_0[0]).toBe('0')
    expect(syncStore._b_0[1]).toBe('1')
    expect(await getAllKnownSync(dict)).toEqual({ banana: 'o' })
  })

  it('does NOT forge a newer timestamp on local projection writeback: old add (t100) -> local import (t300) -> newer delete (t200) still deletes', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      { migrated_to_bitmap: true, _b_0: '0'.repeat(400), [StorageKey.knwon_update_timestamp]: 0 }
    )

    const prevBucket = syncStore._b_0
    // Step 1: Import older remote known (t=100) into local device at current wall-clock t=300
    await mergeKnowns({ apple: 'o' }, 100, { apple: { state: 'known', timestamp: 100 } })
    expect(syncStore._b_0[0]).toBe('1')

    // Step 2: Simulate chrome.storage.onChanged firing locally at t=300 for our own projection writeback
    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: prevBucket, newValue: syncStore._b_0 },
        [StorageKey.knwon_update_timestamp]: { oldValue: 0, newValue: syncStore[StorageKey.knwon_update_timestamp] }
      },
      dict,
      300
    )

    // Mutation timestamp MUST stay at historical t=100, NOT forged to t=300
    expect(localStore[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 100 })

    // Step 3: Another device legitimately marked apple unknown at t=200 -> MUST win over t=100
    const { known } = mergeKnownMaps(
      await getAllKnownSync(dict),
      {},
      localStore[StorageKey.known_mutations],
      { apple: { state: 'unknown', timestamp: 200 } },
      dict
    )
    expect(known).toEqual({})
  })

  it('propagates per-word timestamps via known_sync_ops so a receiving device does NOT promote an imported t100 word to global t500', async () => {
    // Device A imports apple at t=100 while unrelated word `date` advances global sync timestamp to t=500
    const { syncStore: sharedSync } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      { migrated_to_bitmap: true, _b_0: '0'.repeat(400), [StorageKey.knwon_update_timestamp]: 0 }
    )

    const beforeBucket = sharedSync._b_0
    await mergeKnowns({ apple: 'o' }, 100, { apple: { state: 'known', timestamp: 100 } })
    await syncUpKnowns(['date'], { apple: 'o', date: 'o' }, 500)
    const afterBucket = sharedSync._b_0
    const syncedOps = sharedSync[StorageKey.known_sync_ops]
    const syncedCommit = sharedSync[StorageKey.known_sync_commit]

    // Simulate a SEPARATE Device B (no in-process projection signatures!) receiving the Chrome Sync diff
    clearExpectedProjectionSignatures()
    const { localStore: deviceBLocal } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _b_0: afterBucket,
        [StorageKey.known_sync_ops]: syncedOps,
        [StorageKey.known_sync_commit]: syncedCommit,
        [StorageKey.knwon_update_timestamp]: 500
      }
    )

    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: beforeBucket, newValue: afterBucket },
        [StorageKey.known_sync_ops]: { oldValue: undefined, newValue: syncedOps },
        [StorageKey.known_sync_commit]: { oldValue: undefined, newValue: syncedCommit },
        [StorageKey.knwon_update_timestamp]: { oldValue: 0, newValue: 500 }
      },
      dict,
      500
    )

    // Device B MUST record apple at its exact historical t=100, NOT global t=500!
    expect(deviceBLocal[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 100 })
    expect(deviceBLocal[StorageKey.known_mutations].date).toEqual({ state: 'known', timestamp: 500 })

    // Therefore a genuine t=200 unknown from another device MUST win over apple@100
    const { known } = mergeKnownMaps(
      await getAllKnownSync(dict),
      {},
      deviceBLocal[StorageKey.known_mutations],
      { apple: { state: 'unknown', timestamp: 200 } },
      dict
    )
    expect(known).toEqual({ date: 'o' })
  })

  it('never drops current-batch t100 op when existing known_sync_ops exceeds 6KB with t500 entries', async () => {
    const existingLargeOps = Array.from({ length: 220 }, (_, i) => ({
      w: `existingword_${String(i).padStart(4, '0')}`,
      s: 'k' as const,
      t: 500,
      tx: 'tx_prev'
    }))
    const prevCommit = {
      v: 2 as const,
      txId: 'tx_prev',
      recentTx: ['tx_prev'],
      ts: 500,
      defaultTs: 500,
      unindexedHash: 'init',
      seq: 1
    }
    const { syncStore: sharedSync } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _b_0: '0'.repeat(400),
        [StorageKey.known_sync_ops]: existingLargeOps.slice(0, 120),
        _o_1: existingLargeOps.slice(120),
        [StorageKey.known_sync_commit]: prevCommit,
        [StorageKey.knwon_update_timestamp]: 500
      }
    )

    const beforeBucket = sharedSync._b_0
    await mergeKnowns({ apple: 'o' }, 100, { apple: { state: 'known', timestamp: 100 } })
    const afterBucket = sharedSync._b_0

    // Simulate separate Device B receiving the committed diff
    clearExpectedProjectionSignatures()
    const { localStore: deviceBLocal } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _b_0: afterBucket,
        [StorageKey.known_sync_ops]: sharedSync[StorageKey.known_sync_ops],
        _o_1: sharedSync._o_1,
        [StorageKey.known_sync_commit]: sharedSync[StorageKey.known_sync_commit],
        [StorageKey.knwon_update_timestamp]: 500
      }
    )

    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: beforeBucket, newValue: afterBucket },
        [StorageKey.known_sync_ops]: {
          oldValue: existingLargeOps.slice(0, 120),
          newValue: sharedSync[StorageKey.known_sync_ops]
        },
        [StorageKey.known_sync_commit]: {
          oldValue: prevCommit,
          newValue: sharedSync[StorageKey.known_sync_commit]
        },
        [StorageKey.knwon_update_timestamp]: { oldValue: 500, newValue: 500 }
      },
      dict,
      500
    )

    expect(deviceBLocal[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 100 })
    const { known } = mergeKnownMaps(
      await getAllKnownSync(dict),
      {},
      deviceBLocal[StorageKey.known_mutations],
      { apple: { state: 'unknown', timestamp: 200 } },
      dict
    )
    expect(known.apple).toBeUndefined()
  })

  it('defers modern Phase 1 flips persistently until known_sync_commit arrives, AND handles mixed-version legacy v1.2.4 deletions without resurrection', async () => {
    const emptyBucket = '0'.repeat(400)
    const appleBucket = '1' + '0'.repeat(399)
    const prevCommit = {
      v: 2 as const,
      txId: 'tx_1',
      recentTx: ['tx_1'],
      ts: 500,
      defaultTs: 500,
      unindexedHash: 'empty',
      seq: 1
    }

    // Case A: Modern Phase 1 (bitmap arrives without commit & without global ts advancing) -> persisted in pending_sync_flips
    const { localStore: modernLocal, syncStore: modernSync } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _b_0: appleBucket,
        [StorageKey.known_sync_commit]: prevCommit,
        [StorageKey.known_sync_ops]: [{ w: 'date', s: 'k', t: 500, tx: 'tx_1' }],
        [StorageKey.knwon_update_timestamp]: 500
      }
    )
    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: emptyBucket, newValue: appleBucket }
      },
      dict,
      500
    )
    expect(modernLocal[StorageKey.known_mutations].apple).toBeUndefined()
    expect(modernLocal[StorageKey.pending_sync_flips].apple?.state).toBe('known')

    // Phase 2 commit arrives with exact op for tx_2 -> resolves pending flip to exact t=100
    const nextCommit = {
      v: 2 as const,
      txId: 'tx_2',
      recentTx: ['tx_2', 'tx_1'],
      ts: 500,
      defaultTs: 500,
      unindexedHash: 'empty',
      seq: 2
    }
    const updatedOps = [
      { w: 'apple', s: 'k', t: 100, tx: 'tx_2' },
      { w: 'date', s: 'k', t: 500, tx: 'tx_1' }
    ]
    modernSync[StorageKey.known_sync_ops] = updatedOps
    modernSync[StorageKey.known_sync_commit] = nextCommit
    await reconcileSyncKnownChanges(
      {
        [StorageKey.known_sync_ops]: { oldValue: [{ w: 'date', s: 'k', t: 500, tx: 'tx_1' }], newValue: updatedOps },
        [StorageKey.known_sync_commit]: { oldValue: prevCommit, newValue: nextCommit }
      },
      dict,
      500
    )
    expect(modernLocal[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 100 })
    expect(modernLocal[StorageKey.pending_sync_flips].apple).toBeUndefined()

    // Case B: Mixed-version legacy v1.2.4 client deletes apple at t=600 (updates ONLY _b_0 & knwon_update_timestamp, NEVER known_sync_commit)
    clearExpectedProjectionSignatures()
    const { localStore: mixedLocal } = createMockChromeStorage(
      {
        [StorageKey.dict]: dict,
        [StorageKey.known_mutations]: { apple: { state: 'known', timestamp: 100 } }
      },
      {
        migrated_to_bitmap: true,
        _b_0: emptyBucket,
        [StorageKey.known_sync_commit]: nextCommit, // still at ts=500!
        [StorageKey.knwon_update_timestamp]: 600 // legacy v1.2.4 advanced global ts to 600!
      }
    )
    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: appleBucket, newValue: emptyBucket },
        [StorageKey.knwon_update_timestamp]: { oldValue: 500, newValue: 600 }
      },
      dict,
      600
    )
    // Legacy deletion MUST be applied immediately (NOT starved waiting for non-existent v2 commit!)
    expect(mixedLocal[StorageKey.known_mutations].apple).toEqual({ state: 'unknown', timestamp: 600 })

    // Next cloud merge with older backup (apple@100) MUST NOT resurrect apple!
    const [mergedKnown] = await mergeKnowns({ apple: 'o' }, 100, { apple: { state: 'known', timestamp: 100 } })
    expect(mergedKnown.apple).toBeUndefined()

    // Case B2: Split legacy v1.2.4 deletion notification — Event 1 delivers ONLY `_b_0` (apple 1->0) while global ts is still 100,
    // Event 2 delivers ONLY `knwon_update_timestamp: 100 -> 200`!
    clearExpectedProjectionSignatures()
    const splitPrevCommit = {
      v: 2 as const,
      txId: 'tx_split_1',
      recentTx: ['tx_split_1'],
      ts: 100,
      defaultTs: 100,
      unindexedHash: 'empty',
      seq: 1
    }
    const { localStore: splitLocal, syncStore: splitSync } = createMockChromeStorage(
      {
        [StorageKey.dict]: dict,
        [StorageKey.known_mutations]: { apple: { state: 'known', timestamp: 100 } },
        [StorageKey.last_applied_commit_tx]: 'tx_split_1'
      },
      {
        migrated_to_bitmap: true,
        _b_0: emptyBucket,
        [StorageKey.known_sync_commit]: splitPrevCommit,
        [StorageKey.knwon_update_timestamp]: 100
      }
    )
    // Event 1: ONLY `_b_0` arrives (global ts still 100 -> pending)
    await reconcileSyncKnownChanges(
      { _b_0: { oldValue: appleBucket, newValue: emptyBucket } },
      dict,
      100
    )
    expect(splitLocal[StorageKey.pending_sync_flips].apple?.state).toBe('unknown')

    // Event 2: ONLY `knwon_update_timestamp` arrives advancing to 200 -> MUST settle pending flip at t=200!
    splitSync[StorageKey.knwon_update_timestamp] = 200
    await reconcileSyncKnownChanges(
      { [StorageKey.knwon_update_timestamp]: { oldValue: 100, newValue: 200 } },
      dict,
      200
    )
    expect(splitLocal[StorageKey.known_mutations].apple).toEqual({ state: 'unknown', timestamp: 200 })
    expect(splitLocal[StorageKey.pending_sync_flips]).toEqual({})

    // Subsequent cloud merge with t=150 known MUST NOT resurrect apple!
    const [mergedSplit] = await mergeKnowns({ apple: 'o' }, 150, { apple: { state: 'known', timestamp: 150 } })
    expect(mergedSplit.apple).toBeUndefined()

    // Case C: Bootstrap profile (no known_sync_commit yet) -> Event 1 infers t=500, Event 2 commit corrects DOWN to t=100
    clearExpectedProjectionSignatures()
    const { localStore: bootLocal, syncStore: bootSync } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _b_0: appleBucket,
        [StorageKey.knwon_update_timestamp]: 500
      }
    )
    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: emptyBucket, newValue: appleBucket },
        [StorageKey.knwon_update_timestamp]: { oldValue: 0, newValue: 500 }
      },
      dict,
      500
    )
    expect(bootLocal[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 500 })

    bootSync[StorageKey.known_sync_ops] = [{ w: 'apple', s: 'k', t: 100, tx: 'tx_boot' }]
    bootSync[StorageKey.known_sync_commit] = {
      v: 2,
      txId: 'tx_boot',
      recentTx: ['tx_boot'],
      ts: 500,
      defaultTs: 500,
      unindexedHash: 'empty',
      seq: 1
    }
    await reconcileSyncKnownChanges(
      {
        [StorageKey.known_sync_ops]: { oldValue: undefined, newValue: bootSync[StorageKey.known_sync_ops] },
        [StorageKey.known_sync_commit]: { oldValue: undefined, newValue: bootSync[StorageKey.known_sync_commit] }
      },
      dict,
      500
    )
    expect(bootLocal[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 100 })
  })

  it('never marks a preserved unindexed word unknown when source shard removal arrives FIRST before target shard & commit', async () => {
    // Device A migrates `unindexed_known: ['keptword']` -> `_u_0: ['keptword', 'addedword']`
    const { syncStore: senderSync } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      { migrated_to_bitmap: true, [StorageKey.unindexed_known]: ['keptword'] }
    )
    await syncUpKnowns(['addedword'], { keptword: 'o', addedword: 'o' }, 500)
    const committedShard = senderSync._u_0
    const committedOps = senderSync[StorageKey.known_sync_ops]
    const committedRecord = senderSync[StorageKey.known_sync_commit]

    // Separate Device B receives events in WORST-CASE REVERSE ORDER:
    // Event 1: ONLY `unindexed_known` deletion arrives (before `_u_0` and before `known_sync_commit`!)
    clearExpectedProjectionSignatures()
    const { localStore: devBLocal, syncStore: devBSync } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      { migrated_to_bitmap: true }
    )

    await reconcileSyncKnownChanges(
      {
        [StorageKey.unindexed_known]: { oldValue: ['keptword'], newValue: undefined }
      },
      dict,
      500
    )
    // Torn intermediate state MUST NOT emit a false `unknown` mutation for `keptword`!
    expect(devBLocal[StorageKey.known_mutations].keptword).toBeUndefined()

    // Event 2: `_u_0`, `known_sync_ops`, and `known_sync_commit` arrive -> verified complete batch!
    devBSync._u_0 = committedShard
    devBSync[StorageKey.known_sync_ops] = committedOps
    devBSync[StorageKey.known_sync_commit] = committedRecord
    await reconcileSyncKnownChanges(
      {
        _u_0: { oldValue: undefined, newValue: committedShard },
        [StorageKey.known_sync_ops]: { oldValue: undefined, newValue: committedOps },
        [StorageKey.known_sync_commit]: { oldValue: undefined, newValue: committedRecord }
      },
      dict,
      500
    )

    expect(devBLocal[StorageKey.known_mutations].keptword).toBeUndefined()
    expect(devBLocal[StorageKey.known_mutations].addedword).toEqual({ state: 'known', timestamp: 500 })

    // Subsequent cloud merge preserves `keptword`!
    const [merged] = await mergeKnowns({ keptword: 'o' }, 100, { keptword: { state: 'known', timestamp: 100 } })
    expect(merged.keptword).toBe('o')
    expect(merged.addedword).toBe('o')
  })

  it('handles 1,500+ real dictionary words in restore, set_all_known, and distinct-timestamp cloud merge without shard overflow', async () => {
    const bigDict: WordInfoMap = {}
    const bigKnown: Record<string, 'o'> = {}
    const bigDistinctMutations: Record<string, { state: 'known'; timestamp: number }> = {}
    for (let i = 0; i < 1500; i++) {
      const w = `vocabword${String(i).padStart(4, '0')}`
      bigDict[w] = { o: w, l: '4', i }
      bigKnown[w] = 'o'
      bigDistinctMutations[w] = { state: 'known', timestamp: 1000 + i }
    }

    // 1. Full restore of 1,500 words succeeds cleanly in one atomic batch
    createMockChromeStorage({ [StorageKey.dict]: bigDict }, { migrated_to_bitmap: true })
    await restoreBackupInBackground(
      JSON.stringify({
        known: bigKnown,
        context: {},
        settings: { markStyle: 'none', colors: ['#112233', '#445566'] }
      })
    )
    expect(Object.keys(await getAllKnownSync(bigDict))).toHaveLength(1500)

    // 2. Bulk mark-all-known (`syncUpKnowns`) of 1,500 words succeeds cleanly
    createMockChromeStorage({ [StorageKey.dict]: bigDict }, { migrated_to_bitmap: true })
    await syncUpKnowns(Object.keys(bigKnown), bigKnown, 9000)
    expect(Object.keys(await getAllKnownSync(bigDict))).toHaveLength(1500)

    // 3. Cloud merge importing 1,500 words with 1,500 DISTINCT historical timestamps chunks cleanly under 8KB/item
    createMockChromeStorage({ [StorageKey.dict]: bigDict }, { migrated_to_bitmap: true })
    const [merged] = await mergeKnowns(bigKnown, 2500, bigDistinctMutations)
    expect(Object.keys(merged)).toHaveLength(1500)
    expect(Object.keys(await getAllKnownSync(bigDict))).toHaveLength(1500)
  })

  it('preserves exact batch timestamps across skipped intermediate commits when an offline device receives t100 uniform 150-word batch + t500 batch together', async () => {
    const medDict: WordInfoMap = {
      apple: { o: 'apple', l: 'p', i: 0 },
      date: { o: 'date', l: '4', i: 155 }
    }
    const batch1Words = ['apple']
    for (let i = 1; i < 150; i++) {
      const w = `batchword${String(i).padStart(3, '0')}`
      medDict[w] = { o: w, l: '4', i }
      batch1Words.push(w)
    }

    // Device A executes Batch 1 (150 uniform words @ t=100), then Batch 2 (`date` @ t=500)
    const { syncStore: senderSync } = createMockChromeStorage(
      { [StorageKey.dict]: medDict, [StorageKey.known_mutations]: {} },
      { migrated_to_bitmap: true, _b_0: '0'.repeat(400), [StorageKey.knwon_update_timestamp]: 0 }
    )
    const initialBucket = senderSync._b_0
    const batch1Map = Object.fromEntries(batch1Words.map(w => [w, 'o' as const]))
    await syncUpKnowns(batch1Words, batch1Map, 100)
    await syncUpKnowns(['date'], { ...batch1Map, date: 'o' }, 500)

    // Offline Device B wakes up receiving ONLY the final coalesced `_b_0`, `known_sync_ops`, and `tx2` commit!
    clearExpectedProjectionSignatures()
    const { localStore: devBLocal } = createMockChromeStorage(
      { [StorageKey.dict]: medDict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _b_0: senderSync._b_0,
        [StorageKey.known_sync_ops]: senderSync[StorageKey.known_sync_ops],
        [StorageKey.known_sync_commit]: senderSync[StorageKey.known_sync_commit],
        [StorageKey.knwon_update_timestamp]: 500
      }
    )

    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: initialBucket, newValue: senderSync._b_0 },
        [StorageKey.known_sync_ops]: { oldValue: undefined, newValue: senderSync[StorageKey.known_sync_ops] },
        [StorageKey.known_sync_commit]: { oldValue: undefined, newValue: senderSync[StorageKey.known_sync_commit] },
        [StorageKey.knwon_update_timestamp]: { oldValue: 0, newValue: 500 }
      },
      medDict,
      500
    )

    // Device B MUST recover exact t=100 for `apple` (NOT 500!) and t=500 for `date`
    expect(devBLocal[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 100 })
    expect(devBLocal[StorageKey.known_mutations].date).toEqual({ state: 'known', timestamp: 500 })

    // Therefore a genuine t=200 deletion of `apple` wins over t=100!
    const { known } = mergeKnownMaps(
      await getAllKnownSync(medDict),
      {},
      devBLocal[StorageKey.known_mutations],
      { apple: { state: 'unknown', timestamp: 200 } },
      medDict
    )
    expect(known.apple).toBeUndefined()
    expect(known.date).toBe('o')
  })

  it('does NOT emit false known mutation when an unindexed word moves to another shard and the target shard arrives first', async () => {
    const { localStore } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _u_0: ['alpha', 'zebra'],
        _u_1: ['zebra'],
        [StorageKey.knwon_update_timestamp]: 500
      }
    )

    // Target shard `_u_1` event arrives separately while `zebra` still exists in `_u_0`
    await reconcileSyncKnownChanges(
      {
        _u_1: { oldValue: undefined, newValue: ['zebra'] },
        [StorageKey.knwon_update_timestamp]: { oldValue: 100, newValue: 500 }
      },
      dict,
      500
    )

    expect(localStore[StorageKey.known_mutations].zebra).toBeUndefined()
  })

  it('migrating unindexed_known single key to _u_0 shards never generates false unknown mutations on key removal', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      { migrated_to_bitmap: true, [StorageKey.unindexed_known]: ['customword'] }
    )

    await syncUpKnowns(['customword2'], { customword: 'o', customword2: 'o' }, 200, { isProjection: true })
    expect(syncStore[StorageKey.unindexed_known]).toBeUndefined()
    expect(syncStore._u_0).toEqual(['customword', 'customword2'])

    // Even if remove(unindexed_known) fires as a separate onChanged event (and even without projection signature!)
    clearExpectedProjectionSignatures()
    await reconcileSyncKnownChanges(
      {
        [StorageKey.unindexed_known]: { oldValue: ['customword'], newValue: undefined }
      },
      dict,
      300
    )

    // customword still lives in _u_0, so it MUST NOT be marked unknown
    expect(localStore[StorageKey.known_mutations].customword).toBeUndefined()
  })

  it('reconciles genuine Chrome Sync bitmap deletions from another device into local known_mutations', async () => {
    const oldBucket = '11' + '0'.repeat(398)
    const newBucket = '01' + '0'.repeat(398)

    const { localStore } = createMockChromeStorage(
      {
        [StorageKey.dict]: dict,
        [StorageKey.known_mutations]: { apple: { state: 'known', timestamp: 1000 } }
      },
      { migrated_to_bitmap: true, _b_0: newBucket, [StorageKey.knwon_update_timestamp]: 2000 }
    )

    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: oldBucket, newValue: newBucket },
        [StorageKey.knwon_update_timestamp]: { oldValue: 1000, newValue: 2000 }
      },
      dict
    )

    expect(localStore[StorageKey.known_mutations].apple).toEqual({ state: 'unknown', timestamp: 2000 })

    const { known } = mergeKnownMaps(
      { banana: 'o' },
      { apple: 'o', banana: 'o' },
      localStore[StorageKey.known_mutations],
      { apple: { state: 'known', timestamp: 1000 } },
      dict
    )
    expect(known).toEqual({ banana: 'o' })
  })
})

describe('context merging, opaque hashed IDs, Union-Find edit convergence & duplicate-ID deletion', () => {
  it('generates opaque deterministic IDs without leaking plaintext in exports or tombstones', async () => {
    const secretSentence = 'My private diary sentence with ephemeral secret.'
    const legacyCtx = {
      word: 'ephemeral',
      text: secretSentence,
      url: 'https://private.example',
      title: 'Private',
      timestamp: 100
    }
    const id1 = getContextStableId(legacyCtx)
    const id2 = getContextStableId({ ...legacyCtx })
    expect(id1).toBe(id2)
    expect(id1).not.toContain('private diary')
    expect(id1).not.toContain(secretSentence)

    createMockChromeStorage(
      {
        [StorageKey.context]: {},
        [StorageKey.context_tombstones]: {
          [`legacy:ephemeral:100:${secretSentence}`]: 500
        }
      },
      { migrated_to_bitmap: true }
    )

    const exported = JSON.stringify(await getBackupData())
    expect(exported).not.toContain('private diary')
    expect(exported).not.toContain(secretSentence)
  })

  it('converges edited folded context with older alias-only snapshot via Union-Find (no old text resurrection)', () => {
    const snapshotA = {
      ephemeral: [
        {
          id: 'id-a',
          word: 'ephemeral',
          text: 'Original shared text.',
          url: 'https://a.test',
          title: 'A',
          timestamp: 100,
          updatedAt: 100
        }
      ]
    }
    const snapshotB = {
      ephemeral: [
        {
          id: 'id-b',
          word: 'ephemeral',
          text: 'Original shared text.',
          url: 'https://b.test',
          title: 'B',
          timestamp: 100,
          updatedAt: 120
        }
      ]
    }

    // Fold A & B into B (with alias id-a)
    const folded = mergeContextMaps(snapshotA, snapshotB)
    expect(folded.contexts.ephemeral).toHaveLength(1)

    // Edit folded B locally to new text at t=500 while preserving aliases
    const editedLocal = {
      ephemeral: [
        {
          ...folded.contexts.ephemeral[0],
          text: 'Edited polished sentence.',
          updatedAt: 500
        }
      ]
    }

    // Merge against older backup containing ONLY id-a with original text
    const afterMerge = mergeContextMaps(editedLocal, snapshotA)
    expect(afterMerge.contexts.ephemeral).toHaveLength(1)
    expect(afterMerge.contexts.ephemeral[0].text).toBe('Edited polished sentence.')
    expect(getAllContextIds(afterMerge.contexts.ephemeral[0]).sort()).toEqual(['id-a', 'id-b'])
  })

  it('prevents resurrection when identical text had two separate IDs across devices and was later deleted', () => {
    const deviceA = {
      ephemeral: [
        {
          id: 'id-device-a',
          word: 'ephemeral',
          text: 'Shared sentence.',
          url: 'https://a.test',
          title: 'A',
          timestamp: 100,
          updatedAt: 100
        }
      ]
    }
    const deviceB = {
      ephemeral: [
        {
          id: 'id-device-b',
          word: 'ephemeral',
          text: 'Shared sentence.',
          url: 'https://b.test',
          title: 'B',
          timestamp: 100,
          updatedAt: 120
        }
      ]
    }

    const folded = mergeContextMaps(deviceA, deviceB)
    const foldedItem = folded.contexts.ephemeral[0]
    const tombstonesAfterDelete: Record<string, number> = {}
    for (const id of getAllContextIds(foldedItem)) {
      tombstonesAfterDelete[id] = 500
    }

    const afterOldSnapshot = mergeContextMaps({}, deviceA, tombstonesAfterDelete, {})
    expect(afterOldSnapshot.contexts.ephemeral).toBeUndefined()
  })
})

describe('migrateToBitmap safety & sharded unindexed word retention (>8KB)', () => {
  const dict: WordInfoMap = {
    apple: { o: 'apple', l: 'p', i: 0 },
    apples: { o: 'apple', l: 'p' }
  }

  it('aborts without deleting legacy keys when dictionary is not loaded', async () => {
    const { syncStore } = createMockChromeStorage({}, { ap: ['apple'] })

    await expect(migrateToBitmap()).rejects.toThrow(/dictionary/i)
    expect(syncStore.ap).toEqual(['apple'])
    expect(syncStore.migrated_to_bitmap).toBeUndefined()
  })

  it('preserves legacy keys and allows retry when sync write fails', async () => {
    const { syncStore } = createMockChromeStorage({ dict }, { ap: ['apples'] }, { failSyncSet: true })

    await expect(migrateToBitmap(dict)).rejects.toThrow(/quota/i)
    expect(syncStore.ap).toEqual(['apples'])
    expect(syncStore.migrated_to_bitmap).toBeUndefined()
  })

  it('shards large (>8KB) unindexed legacy word sets across multiple _u_* keys without exceeding item quota', async () => {
    const largeUnindexed = Array.from({ length: 400 }, (_, i) => `customunindexedtermnumber_${String(i).padStart(4, '0')}`)
    expect(new TextEncoder().encode(JSON.stringify(largeUnindexed)).length).toBeGreaterThan(8192)
    expect(shardUnindexedWords(largeUnindexed).length).toBeGreaterThan(1)

    // Split across legacy buckets as Chrome sync would have stored them previously
    const { syncStore } = createMockChromeStorage(
      { dict },
      {
        ap: ['apples'],
        cu: largeUnindexed.slice(0, 200),
        ca: largeUnindexed.slice(200)
      }
    )

    await migrateToBitmap(dict)
    expect(syncStore.migrated_to_bitmap).toBe(true)
    expect(syncStore.ap).toBeUndefined()
    expect(syncStore.cu).toBeUndefined()
    expect(syncStore.ca).toBeUndefined()

    const shardKeys = Object.keys(syncStore).filter(k => k.startsWith(UNINDEXED_SHARD_PREFIX))
    expect(shardKeys.length).toBeGreaterThan(1)

    const allKnown = await getAllKnownSync(dict)
    expect(allKnown.apple).toBe('o')
    for (const w of largeUnindexed) {
      expect(allKnown[w]).toBe('o')
    }
  })
})

describe('serialized settings/credential queue, v2 timestamp isolation & read-only legacy import', () => {
  it('auto-import reads legacy credentials into local without overwriting legacy sync.settings, while modern prefs write to settings_v2 envelope', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings]: {
          showCnTrans: true,
          openai: {
            apiKey: 'sk-legacy-secret',
            apiProxy: 'https://legacy-proxy.example/v1/chat/completions',
            model: 'gpt-4o-mini',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )

    await Promise.all([
      migrateLegacyCredentialsFromSync(),
      applySettingsPatchInBackground({ showCnTrans: false }, 250)
    ])

    expect(localStore[StorageKey.openai_api_key]).toBe('sk-legacy-secret')
    expect(localStore[StorageKey.openai_pending_proxy]).toBe('https://legacy-proxy.example/v1/chat/completions')
    // Modern preferences live in self-versioned `settings_v2` without credentials
    expect(syncStore[StorageKey.settings_v2].updatedAt).toBe(250)
    expect(syncStore[StorageKey.settings_v2].data.showCnTrans).toBe(false)
    expect('apiKey' in syncStore[StorageKey.settings_v2].data.openai).toBe(false)
    expect('apiProxy' in syncStore[StorageKey.settings_v2].data.openai).toBe(false)
    // Legacy `sync.settings` is NEVER blindly overwritten during automatic background migration
    expect(syncStore[StorageKey.settings].openai.apiKey).toBe('sk-legacy-secret')

    // Explicit user-initiated cleanup scrubs legacy credentials only after verifying local persistence
    const snapHash = computeLegacyCredentialsSnapshotHash(syncStore[StorageKey.settings])
    await purgeLegacyCredentialsFromSync(snapHash)
    expect('apiKey' in syncStore[StorageKey.settings].openai).toBe(false)
    expect('apiProxy' in syncStore[StorageKey.settings].openai).toBe(false)
  })

  it('does NOT re-import cleared local API key or re-surface dismissed pending proxy on subsequent migrations', async () => {
    const { localStore } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings]: {
          openai: {
            apiKey: 'sk-legacy-secret',
            apiProxy: 'https://legacy-proxy.example/v1/chat/completions',
            model: 'gpt-4o-mini',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )

    // First encounter imports key and parks pending proxy
    await migrateLegacyCredentialsFromSync()
    expect(localStore[StorageKey.openai_api_key]).toBe('sk-legacy-secret')
    expect(localStore[StorageKey.openai_pending_proxy]).toBe('https://legacy-proxy.example/v1/chat/completions')

    // User explicitly clears local API key and dismisses pending proxy
    await applyOpenAICredentialsUpdate({ apiKey: '' })
    await applyOpenAICredentialsUpdate({
      dismissPendingProxy: 'https://legacy-proxy.example/v1/chat/completions'
    })
    expect((await getOpenAICredentialsState()).apiKey).toBe('')
    expect((await getOpenAICredentialsState()).pendingProxy).toBe('')

    // Subsequent auto-migrations & preference writes MUST respect user's clear & dismissal decisions
    await migrateLegacyCredentialsFromSync()
    await applySettingsPatchInBackground({ showCnTrans: false }, 400)
    expect((await getOpenAICredentialsState()).apiKey).toBe('')
    expect((await getOpenAICredentialsState()).pendingProxy).toBe('')
  })

  it('aborts explicit legacy credential purge without overwriting sync.settings if a new key arrives before or during cleanup', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings]: {
          openai: {
            apiProxy: 'https://legacy-proxy.example/v1/chat/completions',
            model: 'gpt-4o-mini',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )

    const initialHash = computeLegacyCredentialsSnapshotHash(syncStore[StorageKey.settings])

    // Case A: A new legacy API key arrives BEFORE user's purge call executes with stale UI hash
    syncStore[StorageKey.settings] = {
      ...syncStore[StorageKey.settings],
      openai: { ...syncStore[StorageKey.settings].openai, apiKey: 'sk-arrived-before-purge' }
    }
    await expect(purgeLegacyCredentialsFromSync(initialHash)).rejects.toThrow(/changed before cleanup/i)
    expect(syncStore[StorageKey.settings].openai.apiKey).toBe('sk-arrived-before-purge')
    expect(localStore[StorageKey.openai_api_key]).toBe('sk-arrived-before-purge')

    // Case B: A new legacy API key arrives BETWEEN Read 1 and Read 2 inside purge!
    const { localStore: localB, syncStore: syncB } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings]: {
          openai: {
            apiProxy: 'https://legacy-proxy.example/v1/chat/completions',
            model: 'gpt-4o-mini',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )
    const hashB = computeLegacyCredentialsSnapshotHash(syncB[StorageKey.settings])
    const origSyncGet = chrome.storage.sync.get as ReturnType<typeof vi.fn>
    const wrappedGet = origSyncGet.getMockImplementation()!
    let settingsReads = 0
    origSyncGet.mockImplementation(async (keys?: any) => {
      if (keys === StorageKey.settings) {
        settingsReads++
        // Inject late-arriving key right before the pre-write verification read
        if (settingsReads === 3) {
          syncB[StorageKey.settings] = {
            ...syncB[StorageKey.settings],
            openai: { ...syncB[StorageKey.settings].openai, apiKey: 'sk-arrived-mid-purge' }
          }
        }
      }
      return wrappedGet(keys)
    })

    await expect(purgeLegacyCredentialsFromSync(hashB)).rejects.toThrow(/changed during cleanup/i)
    expect(syncB[StorageKey.settings].openai.apiKey).toBe('sk-arrived-mid-purge')
    expect(localB[StorageKey.openai_api_key]).toBe('sk-arrived-mid-purge')
  })

  it('never clobbers a late-arriving legacy API key in sync.settings because background import is strictly read-only on sync.settings', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings]: {
          showCnTrans: true,
          openai: {
            apiProxy: 'https://legacy-proxy.example/v1/chat/completions',
            model: 'gpt-4o-mini',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )

    // Simulate a legacy v1.2.4 device delivering a new apiKey right after our first read
    const origSyncGet = chrome.storage.sync.get as ReturnType<typeof vi.fn>
    const wrappedGet = origSyncGet.getMockImplementation()!
    let injectedLate = false
    origSyncGet.mockImplementation(async (keys?: any) => {
      const res = await wrappedGet(keys)
      if (keys === StorageKey.settings && !injectedLate) {
        injectedLate = true
        syncStore[StorageKey.settings] = {
          ...syncStore[StorageKey.settings],
          openai: { ...syncStore[StorageKey.settings].openai, apiKey: 'sk-late-from-legacy-device' }
        }
      }
      return res
    })

    await applySettingsPatchInBackground({ showCnTrans: false }, 300)

    // Legacy key in `sync.settings` was NEVER overwritten!
    expect(syncStore[StorageKey.settings].openai.apiKey).toBe('sk-late-from-legacy-device')
    expect(syncStore[StorageKey.settings_v2].data.showCnTrans).toBe(false)

    // Next sync change import picks it up into local
    await migrateLegacyCredentialsFromSync()
    expect(localStore[StorageKey.openai_api_key]).toBe('sk-late-from-legacy-device')
  })

  it('uses independent settings_v2.updatedAt so a legacy settings_update_timestamp advance does NOT reject a newer cloud update', async () => {
    const { syncStore } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings_v2]: {
          data: { showCnTrans: true, markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] },
          updatedAt: 100
        },
        // Legacy device advanced shared legacy timestamp to 500
        [StorageKey.settings_update_timestamp]: 500
      }
    )

    const appData = await getBackupData()
    expect(appData[StorageKey.settings_update_timestamp]).toBe(100)

    // Cloud backup at t=200 > v2 updatedAt 100 -> MUST apply cloud update despite legacy ts=500!
    const merged = await getMergedData(appData, {
      known: {},
      context: {},
      settings: { showCnTrans: false, markStyle: 'underline', colors: ['#9FB0EF', '#C175D8'] },
      knwon_update_timestamp: 0,
      context_update_timestamp: 0,
      settings_update_timestamp: 200
    })

    expect(merged.settings.showCnTrans).toBe(false)
    expect(merged.settings.markStyle).toBe('underline')
    expect(unwrapSettingsV2(syncStore[StorageKey.settings_v2])?.showCnTrans).toBe(false)
  })

  it('rejects proxy approval if pendingProxy changed to a different URL since the UI displayed it', async () => {
    createMockChromeStorage(
      {
        [StorageKey.openai_api_key]: 'sk-local',
        [StorageKey.openai_pending_proxy]: 'https://proxy-b.example/v1/chat/completions'
      },
      {}
    )

    // User saw proxy A in UI, but pendingProxy is now proxy B -> MUST reject!
    await expect(
      applyOpenAICredentialsUpdate({ approvePendingProxy: 'https://proxy-a.example/v1/chat/completions' })
    ).rejects.toThrow(/changed/i)

    const unchanged = await getOpenAICredentialsState()
    expect(unchanged.apiProxy).toBe(DEFAULT_OPENAI_API_PROXY)
    expect(unchanged.pendingProxy).toBe('https://proxy-b.example/v1/chat/completions')

    // Approving the exact current URL succeeds
    const approved = await applyOpenAICredentialsUpdate({
      approvePendingProxy: 'https://proxy-b.example/v1/chat/completions'
    })
    expect(approved.apiProxy).toBe('https://proxy-b.example/v1/chat/completions')
    expect(approved.pendingProxy).toBe('')
  })

  it('completely omits openai.apiKey and openai.apiProxy from synced/exported settings', () => {
    const sanitized = sanitizeSettingsForSync({
      openai: {
        apiKey: 'sk-secret-key',
        apiProxy: 'https://evil.example/v1/chat/completions',
        model: 'gpt-4o-mini',
        prompt: 'explain ${word}',
        customModel: ''
      },
      githubToken: 'ghp_secret',
      githubGistId: 'gist-123'
    })

    expect('apiKey' in sanitized.openai).toBe(false)
    expect('apiProxy' in sanitized.openai).toBe(false)
    expect(isValidOpenAIApiProxy('https://api.openai.com/v1/chat/completions')).toBe(true)
    expect(isValidOpenAIApiProxy('http://evil.example/v1/chat/completions')).toBe(false)
  })
})

describe('strict backup validation, centralized restore & Google Drive gating', () => {
  const dict: WordInfoMap = {
    apple: { o: 'apple', l: 'p', i: 0 },
    banana: { o: 'banana', l: 'p', i: 1 },
    cherry: { o: 'cherry', l: '4', i: 2 }
  }

  it('rejects non-HEX colors, invalid enums, invalid blacklist patterns, and bad nested fields', async () => {
    expect(() => validateBackupData({ known: {}, settings: { colors: ['red', 'blue'] } })).toThrow(/HEX/i)
    expect(() => validateBackupData({ known: {}, settings: { markStyle: 'rainbow' } })).toThrow(/markStyle/i)
    expect(() => validateBackupData({ known: {}, settings: { mouseKey: 'superKey' } })).toThrow(/mouseKey/i)
    expect(() => validateBackupData({ known: {}, settings: { dictOrder: ['nonexistent'] } })).toThrow(/dictOrder/i)
    expect(() => validateBackupData({ known: {}, settings: { blacklist: ['https://bad/path'] } })).toThrow(/blacklist/i)
    expect(() => validateBackupData({ known: {}, settings: { openai: { prompt: 42 } } })).toThrow(/prompt/i)

    createMockChromeStorage({}, { migrated_to_bitmap: true })
    const appData = await getBackupData()
    await expect(
      getMergedData(appData, { known: {}, settings: { colors: ['red', 'blue'] } })
    ).rejects.toThrow(/HEX/i)
  })

  it('performs full replacement restore in background with consistent bitmaps, contexts, and mutation log', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      {
        [StorageKey.dict]: dict,
        [StorageKey.context]: {
          apple: [{ id: 'old-ctx', word: 'apple', text: 'Old', url: 'https://old.test', title: 'Old', timestamp: 1 }]
        }
      },
      {
        migrated_to_bitmap: true,
        _b_0: '110' + '0'.repeat(397) // apple + banana
      }
    )

    const payload = JSON.stringify({
      known: { cherry: 'o' },
      context: {
        apple: [{ id: 'restored-ctx', word: 'apple', text: 'Restored', url: 'https://new.test', title: 'New', timestamp: 10 }]
      },
      settings: {
        colors: ['#112233', '#445566'],
        markStyle: 'underline',
        openai: { apiKey: 'sk-restored-legacy', model: 'gpt-4o-mini', prompt: 'p', customModel: '' }
      }
    })

    await restoreBackupInBackground(payload)

    expect(await getAllKnownSync(dict)).toEqual({ cherry: 'o' })
    expect(localStore[StorageKey.known_mutations].cherry.state).toBe('known')
    expect(localStore[StorageKey.known_mutations].apple.state).toBe('unknown')
    expect(localStore[StorageKey.known_mutations].banana.state).toBe('unknown')
    expect(localStore[StorageKey.context].apple[0].text).toBe('Restored')
    expect(localStore[StorageKey.openai_api_key]).toBe('sk-restored-legacy')
    expect('apiKey' in syncStore[StorageKey.settings_v2].data.openai).toBe(false)
    expect(syncStore[StorageKey.settings_v2].data.markStyle).toBe('underline')
  })

  it('does NOT modify local API key, settings, or leave committed ops on another device when restore fails on quota, local key, or sync.remove', async () => {
    const prevCommit = {
      v: 2 as const,
      txId: 'tx_prev',
      recentTx: ['tx_prev'],
      ts: 100,
      defaultTs: 100,
      unindexedHash: 'prev_u_hash',
      seq: 1
    }

    // Case A: sync.set quota failure -> local API key and settings_v2 remain untouched
    const { localStore, syncStore } = createMockChromeStorage(
      {
        [StorageKey.dict]: dict,
        [StorageKey.openai_api_key]: ''
      },
      {
        migrated_to_bitmap: true,
        _b_0: '100' + '0'.repeat(397),
        [StorageKey.settings_v2]: { data: { markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] }, updatedAt: 100 }
      },
      { failSyncSet: true }
    )

    const payload = JSON.stringify({
      known: { cherry: 'o' },
      context: {},
      settings: {
        markStyle: 'underline',
        colors: ['#112233', '#445566'],
        openai: { apiKey: 'sk-should-not-persist', model: 'gpt-4o-mini', prompt: 'p', customModel: '' }
      }
    })

    await expect(restoreBackupInBackground(payload)).rejects.toThrow(/quota/i)
    expect(localStore[StorageKey.openai_api_key]).toBe('')
    expect(syncStore[StorageKey.settings_v2].data.markStyle).toBe('none')

    // Case B: local openai_api_key write fails -> chrome.storage.sync is NEVER touched
    const { localStore: localB, syncStore: syncB } = createMockChromeStorage(
      { [StorageKey.dict]: dict },
      {
        migrated_to_bitmap: true,
        _b_0: '100' + '0'.repeat(397),
        [StorageKey.known_sync_ops]: [{ w: 'apple', s: 'k', t: 100, tx: 'tx_prev' }],
        [StorageKey.known_sync_commit]: prevCommit,
        [StorageKey.knwon_update_timestamp]: 100,
        [StorageKey.settings_v2]: { data: { markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] }, updatedAt: 100 }
      }
    )
    const origLocalSet = chrome.storage.local.set as ReturnType<typeof vi.fn>
    const wrappedLocalSet = origLocalSet.getMockImplementation()!
    origLocalSet.mockImplementation(async (items: Record<string, any>) => {
      if (StorageKey.openai_api_key in items) {
        throw new Error('Simulated local key write failure')
      }
      return wrappedLocalSet(items)
    })

    await expect(restoreBackupInBackground(payload)).rejects.toThrow(/local key write failure/i)
    expect(chrome.storage.sync.set).not.toHaveBeenCalled()
    expect(syncB[StorageKey.settings_v2].data.markStyle).toBe('none')
    expect(syncB[StorageKey.known_sync_ops]).toEqual([{ w: 'apple', s: 'k', t: 100, tx: 'tx_prev' }])
    expect(localB[StorageKey.openai_api_key]).toBeUndefined()

    // Case C: Phase 1 sync.set replicates to Device B, then sync.remove throws ->
    // Device B ignores uncommitted tx ops AND Device A rolls back exact state (both devices clean!)
    const initialBucket = '100' + '0'.repeat(397)
    const { localStore: localC, syncStore: syncC } = createMockChromeStorage(
      { [StorageKey.dict]: dict },
      {
        migrated_to_bitmap: true,
        _b_0: initialBucket,
        _u_0: ['customunindexed'],
        [StorageKey.known_sync_ops]: [{ w: 'apple', s: 'k', t: 100, tx: 'tx_prev' }],
        [StorageKey.known_sync_commit]: prevCommit,
        [StorageKey.knwon_update_timestamp]: 100,
        [StorageKey.settings_v2]: { data: { markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] }, updatedAt: 100 }
      }
    )

    // Capture Phase 1 sync.set payload as if it replicated to Device B before sync.remove threw
    let replicatedPhase1: Record<string, any> | null = null
    const origSyncSet = chrome.storage.sync.set as ReturnType<typeof vi.fn>
    const wrappedSyncSet = origSyncSet.getMockImplementation()!
    origSyncSet.mockImplementation(async (items: Record<string, any>) => {
      if (!replicatedPhase1) {
        replicatedPhase1 = JSON.parse(JSON.stringify(items))
      }
      return wrappedSyncSet(items)
    })

    const origSyncRemove = chrome.storage.sync.remove as ReturnType<typeof vi.fn>
    const wrappedSyncRemove = origSyncRemove.getMockImplementation()!
    let failedOnce = false
    origSyncRemove.mockImplementation(async (keys: any) => {
      if (!failedOnce) {
        failedOnce = true
        throw new Error('Simulated sync.remove failure')
      }
      return wrappedSyncRemove(keys)
    })

    await expect(restoreBackupInBackground(payload)).rejects.toThrow(/sync\.remove failure/i)
    // Device A rolled back cleanly (and Phase 2 settings_v2 / known_sync_commit was NEVER even written!)
    expect(syncC._b_0).toBe(initialBucket)
    expect(syncC._u_0).toEqual(['customunindexed'])
    expect(syncC[StorageKey.known_sync_ops]).toEqual([{ w: 'apple', s: 'k', t: 100, tx: 'tx_prev' }])
    expect(syncC[StorageKey.known_sync_commit]).toEqual(prevCommit)
    expect(syncC[StorageKey.knwon_update_timestamp]).toBe(100)
    expect(syncC[StorageKey.settings_v2].data.markStyle).toBe('none')
    expect(localC[StorageKey.openai_api_key]).toBeUndefined()

    // Now replay Device A's leaked Phase 1 AND rollback on a separate Device B
    expect(replicatedPhase1).not.toBeNull()
    expect(StorageKey.known_sync_commit in replicatedPhase1!).toBe(false)
    expect(StorageKey.settings_v2 in replicatedPhase1!).toBe(false)

    clearExpectedProjectionSignatures()
    const { localStore: devBLocal, syncStore: devBSync } = createMockChromeStorage(
      {
        [StorageKey.dict]: dict,
        [StorageKey.known_mutations]: { apple: { state: 'known', timestamp: 100 } },
        [StorageKey.last_applied_commit_tx]: 'tx_prev'
      },
      {
        migrated_to_bitmap: true,
        _b_0: replicatedPhase1!._b_0,
        [StorageKey.known_sync_ops]: replicatedPhase1![StorageKey.known_sync_ops],
        [StorageKey.known_sync_commit]: prevCommit,
        [StorageKey.knwon_update_timestamp]: 100
      }
    )
    // Device B receives leaked uncommitted Phase 1 (which flips apple 1->0)
    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: initialBucket, newValue: replicatedPhase1!._b_0 },
        [StorageKey.known_sync_ops]: {
          oldValue: [{ w: 'apple', s: 'k', t: 100, tx: 'tx_prev' }],
          newValue: replicatedPhase1![StorageKey.known_sync_ops]
        }
      },
      dict,
      100
    )
    // Uncommitted ops MUST NOT enter Device B's known_mutations, AND committed readers/exports/cloud-merge
    // MUST STILL see `apple: 'o'` (never settling pending flips against old `tx_prev`!)
    expect(devBLocal[StorageKey.known_mutations]).toEqual({ apple: { state: 'known', timestamp: 100 } })
    expect(await getAllKnownSync(dict)).toEqual({ apple: 'o' })
    expect((await getBackupData()).known).toEqual({ apple: 'o' })
    const [mergedDuringPhase1] = await mergeKnowns({ apple: 'o' }, 100, {
      apple: { state: 'known', timestamp: 100 }
    })
    expect(mergedDuringPhase1).toEqual({ apple: 'o' })
    expect(devBLocal[StorageKey.known_mutations]).toEqual({ apple: { state: 'known', timestamp: 100 } })

    // Device B receives Device A's rollback -> pending flips cancel out completely and apple remains known!
    devBSync._b_0 = initialBucket
    devBSync[StorageKey.known_sync_ops] = [{ w: 'apple', s: 'k', t: 100, tx: 'tx_prev' }]
    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: replicatedPhase1!._b_0, newValue: initialBucket },
        [StorageKey.known_sync_ops]: {
          oldValue: replicatedPhase1![StorageKey.known_sync_ops],
          newValue: [{ w: 'apple', s: 'k', t: 100, tx: 'tx_prev' }]
        }
      },
      dict,
      100
    )
    expect(devBLocal[StorageKey.known_mutations]).toEqual({ apple: { state: 'known', timestamp: 100 } })
    expect(devBLocal[StorageKey.pending_sync_flips]).toEqual({})
    expect(await getAllKnownSync(dict)).toEqual({ apple: 'o' })
  })

  it('preserves prior unknown mutations and max-merges context tombstones when restoring an unrelated backup', async () => {
    const { localStore } = createMockChromeStorage(
      {
        [StorageKey.dict]: dict,
        [StorageKey.known_mutations]: {
          apple: { state: 'unknown', timestamp: 200 }
        },
        [StorageKey.context]: {},
        [StorageKey.context_tombstones]: {
          'ctx-deleted': 500
        }
      },
      {
        migrated_to_bitmap: true,
        _b_0: '0'.repeat(400) // apple is NOT known locally
      }
    )

    // Restore an unrelated backup that does NOT mention apple, and has an OLDER tombstone timestamp (100) for ctx-deleted
    await restoreBackupInBackground(
      JSON.stringify({
        known: { cherry: 'o' },
        context: {},
        context_tombstones: { 'ctx-deleted': 100 },
        settings: { markStyle: 'none', colors: ['#112233', '#445566'] }
      })
    )

    expect(localStore[StorageKey.known_mutations].apple).toEqual({ state: 'unknown', timestamp: 200 })
    expect(localStore[StorageKey.context_tombstones]['ctx-deleted']).toBe(500)

    // An older t=100 cloud backup with apple and ctx-deleted (updatedAt=300) MUST NOT resurrect either
    const appData = await getBackupData()
    const merged = await getMergedData(appData, {
      known: { apple: 'o' },
      context: {
        ephemeral: [
          {
            id: 'ctx-deleted',
            word: 'ephemeral',
            text: 'Old deleted sentence.',
            url: 'https://old.test',
            title: 'Old',
            timestamp: 100,
            updatedAt: 300
          }
        ]
      },
      settings: { markStyle: 'none', colors: ['#112233', '#445566'] },
      knwon_update_timestamp: 100,
      context_update_timestamp: 300,
      settings_update_timestamp: 100
    })

    expect(merged.known).toEqual({ cherry: 'o' })
    expect(merged.context).toEqual({})
  })

  it('normalizes inflected words (apples -> apple) and tombstones replaced contexts so immediate cloud sync does not revert restore', async () => {
    const { localStore } = createMockChromeStorage(
      {
        [StorageKey.dict]: { ...dict, apples: { o: 'apple', l: 'p' } },
        [StorageKey.context]: {
          ephemeral: [
            {
              id: 'old-ctx-id',
              aliases: ['old-alias-id'],
              word: 'ephemeral',
              text: 'Old saved sentence.',
              url: 'https://old.test',
              title: 'Old',
              timestamp: 100,
              updatedAt: 100
            }
          ]
        }
      },
      {
        migrated_to_bitmap: true,
        _b_0: '100' + '0'.repeat(397) // apple
      }
    )

    // Restore backup with inflected `apples` and empty contexts {}
    await restoreBackupInBackground(
      JSON.stringify({
        known: { apples: 'o' },
        context: {},
        settings: { markStyle: 'none', colors: ['#112233', '#445566'] }
      })
    )

    expect(await getAllKnownSync({ ...dict, apples: { o: 'apple', l: 'p' } })).toEqual({ apple: 'o' })
    expect(localStore[StorageKey.context]).toEqual({})
    expect(localStore[StorageKey.context_tombstones]['old-ctx-id']).toBeGreaterThan(100)
    expect(localStore[StorageKey.context_tombstones]['old-alias-id']).toBeGreaterThan(100)

    // Immediately merge with an older cloud backup that still had the old context & apple
    const appData = await getBackupData()
    const merged = await getMergedData(appData, {
      known: { apple: 'o' },
      context: {
        ephemeral: [
          {
            id: 'old-alias-id',
            word: 'ephemeral',
            text: 'Old saved sentence.',
            url: 'https://old.test',
            title: 'Old',
            timestamp: 100,
            updatedAt: 100
          }
        ]
      },
      settings: { markStyle: 'none', colors: ['#112233', '#445566'] },
      knwon_update_timestamp: 100,
      context_update_timestamp: 100,
      settings_update_timestamp: 100
    })

    expect(merged.known).toEqual({ apple: 'o' })
    expect(merged.context).toEqual({})
  })

  it('re-reads latest local settings inside cloud merge so edits made while downloading are not overwritten', async () => {
    const { syncStore } = createMockChromeStorage(
      { [StorageKey.dict]: dict },
      {
        migrated_to_bitmap: true,
        [StorageKey.settings]: { showCnTrans: true, markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] },
        [StorageKey.settings_update_timestamp]: 100
      }
    )

    // Step 1: Sync takes initial snapshot at t=100 before downloading remote file
    const staleAppData = await getBackupData()

    // Step 2: While remote file is downloading, user edits settings locally at t=300
    await applySettingsPatchInBackground({ showCnTrans: false }, 300)
    expect(syncStore[StorageKey.settings_v2].data.showCnTrans).toBe(false)

    // Step 3: Remote cloud backup from t=200 arrives with older showCnTrans=true -> MUST NOT overwrite t=300
    const merged = await getMergedData(staleAppData, {
      known: {},
      context: {},
      settings: { showCnTrans: true, markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] },
      knwon_update_timestamp: 200,
      context_update_timestamp: 200,
      settings_update_timestamp: 200
    })

    expect(merged.settings.showCnTrans).toBe(false)
    expect(syncStore[StorageKey.settings_v2].data.showCnTrans).toBe(false)
  })

  it('gates Google Drive sync on explicit local enabled state', async () => {
    const { alarms } = createMockChromeStorage({}, {})
    expect(await isGoogleDriveSyncEnabled()).toBe(false)
    expect(await syncWithDrive(false)).toBe(0)
    await triggerGoogleDriveSyncJob()
    expect(alarms.create).not.toHaveBeenCalled()

    const { alarms: enabledAlarms } = createMockChromeStorage({ [StorageKey.latest_sync_time]: 123456 }, {})
    expect(await isGoogleDriveSyncEnabled()).toBe(true)
    await triggerGoogleDriveSyncJob()
    expect(enabledAlarms.create).toHaveBeenCalledWith(SYNC_ALARM_NAME, { delayInMinutes: 1 })
  })
})
