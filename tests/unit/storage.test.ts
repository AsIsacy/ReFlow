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
  DEFAULT_OPENAI_API_PROXY,
  getOpenAICredentialsState,
  isValidOpenAIApiProxy,
  migrateLegacyCredentialsFromSync,
  sanitizeSettingsForSync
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

describe('serialized settings/credential queue & exact proxy approval', () => {
  it('regular preference patch serialized with migration never writes legacy API key back into sync', async () => {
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

    // Run regular setting patch and migration concurrently on the single background queue
    await Promise.all([
      migrateLegacyCredentialsFromSync(),
      applySettingsPatchInBackground({ showCnTrans: false })
    ])

    expect(localStore[StorageKey.openai_api_key]).toBe('sk-legacy-secret')
    expect(localStore[StorageKey.openai_pending_proxy]).toBe('https://legacy-proxy.example/v1/chat/completions')
    expect(syncStore[StorageKey.settings].showCnTrans).toBe(false)
    expect('apiKey' in syncStore[StorageKey.settings].openai).toBe(false)
    expect('apiProxy' in syncStore[StorageKey.settings].openai).toBe(false)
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
    expect('apiKey' in syncStore[StorageKey.settings].openai).toBe(false)
    expect(syncStore[StorageKey.settings].markStyle).toBe('underline')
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
