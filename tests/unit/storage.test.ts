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
    await mergeKnowns({ apple: 'o' }, 100, { apple: { state: 'known', timestamp: 100 } })
    expect(syncStore._b_0[0]).toBe('1')

    await reconcileSyncKnownChanges(
      {
        _b_0: { oldValue: prevBucket, newValue: syncStore._b_0 },
        [StorageKey.knwon_update_timestamp]: { oldValue: 0, newValue: syncStore[StorageKey.knwon_update_timestamp] }
      },
      dict,
      300
    )

    expect(localStore[StorageKey.known_mutations].apple).toEqual({ state: 'known', timestamp: 100 })

    const { known } = mergeKnownMaps(
      await getAllKnownSync(dict),
      {},
      localStore[StorageKey.known_mutations],
      { apple: { state: 'unknown', timestamp: 200 } },
      dict
    )
    expect(known).toEqual({})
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

  it('migrating unindexed_known single key to _u_0 shards never generates false unknown or known mutations on shard moves', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      { migrated_to_bitmap: true, [StorageKey.unindexed_known]: ['customword'] }
    )

    await syncUpKnowns(['customword2'], { customword: 'o', customword2: 'o' }, 200, { isProjection: true })
    expect(syncStore[StorageKey.unindexed_known]).toBeUndefined()
    expect(syncStore._u_0).toEqual(['customword', 'customword2'])

    clearExpectedProjectionSignatures()
    await reconcileSyncKnownChanges(
      {
        [StorageKey.unindexed_known]: { oldValue: ['customword'], newValue: undefined }
      },
      dict,
      300
    )
    expect(localStore[StorageKey.known_mutations].customword).toBeUndefined()

    // Target shard arriving separately while word still exists in `_u_0` never produces a false known mutation
    const { localStore: devBLocal } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.known_mutations]: {} },
      {
        migrated_to_bitmap: true,
        _u_0: ['alpha', 'zebra'],
        _u_1: ['zebra'],
        [StorageKey.knwon_update_timestamp]: 500
      }
    )
    await reconcileSyncKnownChanges(
      {
        _u_1: { oldValue: undefined, newValue: ['zebra'] },
        [StorageKey.knwon_update_timestamp]: { oldValue: 100, newValue: 500 }
      },
      dict,
      500
    )
    expect(devBLocal[StorageKey.known_mutations].zebra).toBeUndefined()
  })

  it('handles 1,500+ indexed words and 900+ unindexed words cleanly across restore, bulk mark-known, and cloud merge', async () => {
    const bigDict: WordInfoMap = {}
    const bigKnown: Record<string, 'o'> = {}
    for (let i = 0; i < 1500; i++) {
      const w = `vocabword${String(i).padStart(4, '0')}`
      bigDict[w] = { o: w, l: '4', i }
      bigKnown[w] = 'o'
    }

    // 1. Restore 1,500 indexed words
    createMockChromeStorage({ [StorageKey.dict]: bigDict }, { migrated_to_bitmap: true })
    await restoreBackupInBackground(
      JSON.stringify({
        known: bigKnown,
        context: {},
        settings: { markStyle: 'none', colors: ['#112233', '#445566'] }
      })
    )
    expect(Object.keys(await getAllKnownSync(bigDict))).toHaveLength(1500)

    // 2. Bulk mark-all-known of 1,500 words
    createMockChromeStorage({ [StorageKey.dict]: bigDict }, { migrated_to_bitmap: true })
    await syncUpKnowns(Object.keys(bigKnown), bigKnown, 9000)
    expect(Object.keys(await getAllKnownSync(bigDict))).toHaveLength(1500)

    // 3. Restore 900 unindexed words without hitting Chrome Sync 8KB per-item quota
    const unindexed900: Record<string, 'o'> = {}
    for (let i = 0; i < 900; i++) {
      unindexed900[`customunindexed_${String(i).padStart(4, '0')}`] = 'o'
    }
    createMockChromeStorage({ [StorageKey.dict]: dict }, { migrated_to_bitmap: true })
    await restoreBackupInBackground(
      JSON.stringify({
        known: unindexed900,
        context: {},
        settings: { markStyle: 'none', colors: ['#112233', '#445566'] }
      })
    )
    expect(Object.keys(await getAllKnownSync(dict))).toHaveLength(900)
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

    const folded = mergeContextMaps(snapshotA, snapshotB)
    expect(folded.contexts.ephemeral).toHaveLength(1)

    const editedLocal = {
      ephemeral: [
        {
          ...folded.contexts.ephemeral[0],
          text: 'Edited polished sentence.',
          updatedAt: 500
        }
      ]
    }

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
    expect(syncStore[StorageKey.settings_v2].updatedAt).toBe(250)
    expect(syncStore[StorageKey.settings_v2].data.showCnTrans).toBe(false)
    expect('apiKey' in syncStore[StorageKey.settings_v2].data.openai).toBe(false)
    expect('apiProxy' in syncStore[StorageKey.settings_v2].data.openai).toBe(false)
    // Legacy `sync.settings` is NEVER blindly overwritten during automatic background migration
    expect(syncStore[StorageKey.settings].openai.apiKey).toBe('sk-legacy-secret')

    // Explicit retirement requires both confirmation flag and matching snapshot hash
    const snapHash = computeLegacyCredentialsSnapshotHash(syncStore[StorageKey.settings])
    await expect(
      purgeLegacyCredentialsFromSync({ expectedSnapshotHash: snapHash, confirmLegacyDevicesUpgraded: false })
    ).rejects.toThrow(/confirm/i)
    expect(syncStore[StorageKey.settings]).toBeDefined()

    await purgeLegacyCredentialsFromSync({ expectedSnapshotHash: snapHash, confirmLegacyDevicesUpgraded: true })
    expect(syncStore[StorageKey.settings]).toBeUndefined()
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

    await migrateLegacyCredentialsFromSync()
    expect(localStore[StorageKey.openai_api_key]).toBe('sk-legacy-secret')
    expect(localStore[StorageKey.openai_pending_proxy]).toBe('https://legacy-proxy.example/v1/chat/completions')

    await applyOpenAICredentialsUpdate({ apiKey: '' })
    await applyOpenAICredentialsUpdate({
      dismissPendingProxy: 'https://legacy-proxy.example/v1/chat/completions'
    })
    expect((await getOpenAICredentialsState()).apiKey).toBe('')
    expect((await getOpenAICredentialsState()).pendingProxy).toBe('')

    await migrateLegacyCredentialsFromSync()
    await applySettingsPatchInBackground({ showCnTrans: false }, 400)
    expect((await getOpenAICredentialsState()).apiKey).toBe('')
    expect((await getOpenAICredentialsState()).pendingProxy).toBe('')
  })

  it('aborts explicit legacy credential retirement without removing sync.settings if a new key arrives before or during cleanup', async () => {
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
    syncStore[StorageKey.settings] = {
      ...syncStore[StorageKey.settings],
      openai: { ...syncStore[StorageKey.settings].openai, apiKey: 'sk-arrived-before-purge' }
    }
    await expect(
      purgeLegacyCredentialsFromSync({ expectedSnapshotHash: initialHash, confirmLegacyDevicesUpgraded: true })
    ).rejects.toThrow(/changed before cleanup/i)
    expect(syncStore[StorageKey.settings].openai.apiKey).toBe('sk-arrived-before-purge')
    expect(localStore[StorageKey.openai_api_key]).toBe('sk-arrived-before-purge')
  })

  it('uses independent settings_v2.updatedAt so a legacy settings_update_timestamp advance does NOT reject a newer cloud update', async () => {
    const { syncStore } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings_v2]: {
          data: { showCnTrans: true, markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] },
          updatedAt: 100
        },
        [StorageKey.settings_update_timestamp]: 500
      }
    )

    const appData = await getBackupData()
    expect(appData[StorageKey.settings_update_timestamp]).toBe(100)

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

    await expect(
      applyOpenAICredentialsUpdate({ approvePendingProxy: 'https://proxy-a.example/v1/chat/completions' })
    ).rejects.toThrow(/changed/i)

    const unchanged = await getOpenAICredentialsState()
    expect(unchanged.apiProxy).toBe(DEFAULT_OPENAI_API_PROXY)
    expect(unchanged.pendingProxy).toBe('https://proxy-b.example/v1/chat/completions')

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
        _b_0: '110' + '0'.repeat(397)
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

  it('rolls back local & sync cleanly when restore fails on quota error, local key write error, or sync.remove error', async () => {
    const payload = JSON.stringify({
      known: { cherry: 'o' },
      context: {},
      settings: {
        markStyle: 'underline',
        colors: ['#112233', '#445566'],
        openai: { apiKey: 'sk-should-not-persist', model: 'gpt-4o-mini', prompt: 'p', customModel: '' }
      }
    })

    // Case A: sync.set quota failure
    const { localStore, syncStore } = createMockChromeStorage(
      { [StorageKey.dict]: dict, [StorageKey.openai_api_key]: '' },
      {
        migrated_to_bitmap: true,
        _b_0: '100' + '0'.repeat(397),
        [StorageKey.settings_v2]: { data: { markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] }, updatedAt: 100 }
      },
      { failSyncSet: true }
    )
    await expect(restoreBackupInBackground(payload)).rejects.toThrow(/quota/i)
    expect(localStore[StorageKey.openai_api_key]).toBe('')
    expect(syncStore[StorageKey.settings_v2].data.markStyle).toBe('none')

    // Case B: local openai_api_key write fails -> chrome.storage.sync is NEVER touched
    const { localStore: localB, syncStore: syncB } = createMockChromeStorage(
      { [StorageKey.dict]: dict },
      {
        migrated_to_bitmap: true,
        _b_0: '100' + '0'.repeat(397),
        [StorageKey.settings_v2]: { data: { markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] }, updatedAt: 100 }
      }
    )
    const origLocalSet = chrome.storage.local.set as ReturnType<typeof vi.fn>
    const wrappedLocalSet = origLocalSet.getMockImplementation()!
    origLocalSet.mockImplementation(async (items: Record<string, any>) => {
      if (StorageKey.openai_api_key in items) throw new Error('Simulated local key write failure')
      return wrappedLocalSet(items)
    })
    await expect(restoreBackupInBackground(payload)).rejects.toThrow(/local key write failure/i)
    expect(chrome.storage.sync.set).not.toHaveBeenCalled()
    expect(syncB[StorageKey.settings_v2].data.markStyle).toBe('none')
    expect(localB[StorageKey.openai_api_key]).toBeUndefined()

    // Case C: sync.remove fails after sync.set -> exact rollback of sync + local
    const { localStore: localC, syncStore: syncC } = createMockChromeStorage(
      { [StorageKey.dict]: dict },
      {
        migrated_to_bitmap: true,
        _b_0: '100' + '0'.repeat(397),
        _u_0: ['customunindexed'],
        [StorageKey.knwon_update_timestamp]: 100,
        [StorageKey.settings_v2]: { data: { markStyle: 'none', colors: ['#9FB0EF', '#C175D8'] }, updatedAt: 100 }
      }
    )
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
    expect(syncC._b_0).toBe('100' + '0'.repeat(397))
    expect(syncC._u_0).toEqual(['customunindexed'])
    expect(syncC[StorageKey.knwon_update_timestamp]).toBe(100)
    expect(syncC[StorageKey.settings_v2].data.markStyle).toBe('none')
    expect(localC[StorageKey.openai_api_key]).toBeUndefined()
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
        _b_0: '0'.repeat(400)
      }
    )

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
        _b_0: '100' + '0'.repeat(397)
      }
    )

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

    const staleAppData = await getBackupData()
    await applySettingsPatchInBackground({ showCnTrans: false }, 300)
    expect(syncStore[StorageKey.settings_v2].data.showCnTrans).toBe(false)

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
