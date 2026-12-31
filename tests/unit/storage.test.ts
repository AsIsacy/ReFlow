import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getAllContextIds,
  getAllKnownSync,
  getContextStableId,
  mergeContextMaps,
  mergeKnownMaps,
  migrateToBitmap,
  reconcileSyncKnownChanges,
  syncUpKnowns
} from '../../src/lib/storage'
import {
  applyOpenAICredentialsUpdate,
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
  SYNC_ALARM_NAME,
  syncWithDrive,
  triggerGoogleDriveSyncJob,
  validateBackupData
} from '../../src/lib/backup/sync'
import { StorageKey, WordInfoMap } from '../../src/constant'

function createMockChromeStorage(
  initialLocal: Record<string, any> = {},
  initialSync: Record<string, any> = {},
  options: { failSyncSet?: boolean; onBeforeLocalGet?: () => void } = {}
) {
  const localStore: Record<string, any> = { ...initialLocal }
  const syncStore: Record<string, any> = { ...initialSync }

  const makeArea = (store: Record<string, any>, failSet = false, isLocal = false) => ({
    get: vi.fn(async (keys?: string | string[] | Record<string, any>) => {
      if (isLocal && options.onBeforeLocalGet) {
        options.onBeforeLocalGet()
      }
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
      local: makeArea(localStore, false, true),
      sync: makeArea(syncStore, options.failSyncSet, false)
    },
    alarms
  })

  return { localStore, syncStore, alarms }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('surgical bitmap patching & cross-device sync reconciliation', () => {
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

    // Stale in-memory map does NOT contain banana, only deleting apple
    await syncUpKnowns(['apple'], {}, 2000)

    expect(syncStore._b_0[0]).toBe('0')
    expect(syncStore._b_0[1]).toBe('1')
    expect(await getAllKnownSync(dict)).toEqual({ banana: 'o' })
  })

  it('reconciles Chrome Sync bitmap deletions into local known_mutations so Drive/Gist merge does not revert them', async () => {
    const oldBucket = '11' + '0'.repeat(398)
    const newBucket = '01' + '0'.repeat(398) // Device B marked apple as unknown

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

    // Now merge with an older Drive backup that still had apple=known at t=1000
    const { known } = mergeKnownMaps(
      { banana: 'o' },
      { apple: 'o', banana: 'o' },
      localStore[StorageKey.known_mutations],
      { apple: { state: 'known', timestamp: 1000 } },
      dict
    )
    expect(known).toEqual({ banana: 'o' })
  })

  it('preserves independent additions and respects newer known/unknown LWW mutations', () => {
    const { known } = mergeKnownMaps({ apple: 'o' }, { banana: 'o' }, {}, {}, dict)
    expect(known).toEqual({ apple: 'o', banana: 'o' })

    const { known: afterDelete } = mergeKnownMaps(
      { apple: 'o' },
      { apple: 'o', banana: 'o', cherry: 'o' },
      { banana: { state: 'unknown', timestamp: 2000 } },
      { banana: { state: 'known', timestamp: 1000 }, cherry: { state: 'known', timestamp: 1500 } },
      dict
    )
    expect(afterDelete).toEqual({ apple: 'o', cherry: 'o' })

    const { known: reLearned } = mergeKnownMaps(
      {},
      { banana: 'o' },
      { banana: { state: 'unknown', timestamp: 1000 } },
      { banana: { state: 'known', timestamp: 2500 } },
      dict
    )
    expect(reLearned).toEqual({ banana: 'o' })
  })
})

describe('context merging, opaque hashed IDs & duplicate-ID deletion', () => {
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

    // Verify getBackupData sanitizes old plaintext legacy: tombstones too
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

    // Step 1: Fold merges both IDs and records alias
    const folded = mergeContextMaps(deviceA, deviceB)
    expect(folded.contexts.ephemeral).toHaveLength(1)
    const foldedItem = folded.contexts.ephemeral[0]
    expect(getAllContextIds(foldedItem).sort()).toEqual(['id-device-a', 'id-device-b'])

    // Step 2: Deleting the folded record tombstones ALL alias IDs
    const tombstonesAfterDelete: Record<string, number> = {}
    for (const id of getAllContextIds(foldedItem)) {
      tombstonesAfterDelete[id] = 500
    }

    // Step 3: Merging against an older snapshot that only had id-device-a MUST NOT resurrect it
    const afterOldSnapshot = mergeContextMaps({}, deviceA, tombstonesAfterDelete, {})
    expect(afterOldSnapshot.contexts.ephemeral).toBeUndefined()
  })

  it('replaces edited context by stable ID instead of duplicating old and new text', () => {
    const local = {
      ephemeral: [
        {
          id: 'ctx-1',
          word: 'ephemeral',
          text: 'Edited sentence.',
          url: 'https://a.test',
          title: 'A',
          timestamp: 100,
          updatedAt: 500
        }
      ]
    }
    const remote = {
      ephemeral: [
        {
          id: 'ctx-1',
          word: 'ephemeral',
          text: 'Original sentence.',
          url: 'https://a.test',
          title: 'A',
          timestamp: 100,
          updatedAt: 100
        }
      ]
    }

    const { contexts } = mergeContextMaps(local, remote)
    expect(contexts.ephemeral).toHaveLength(1)
    expect(contexts.ephemeral[0].text).toBe('Edited sentence.')
  })
})

describe('migrateToBitmap safety & unindexed word retention', () => {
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

  it('retains BOTH indexed and unindexed legacy words so nothing is lost on migration', async () => {
    const { syncStore } = createMockChromeStorage({ dict }, { ap: ['apples', 'customunindexed'] })

    await migrateToBitmap(dict)
    expect(syncStore.migrated_to_bitmap).toBe(true)
    expect(syncStore.ap).toBeUndefined()
    expect(syncStore._b_0?.[0]).toBe('1')
    expect(syncStore[StorageKey.unindexed_known]).toEqual(['customunindexed'])
    expect(await getAllKnownSync(dict)).toEqual({ apple: 'o', customunindexed: 'o' })
  })
})

describe('serialized credential migration & pending proxy approval', () => {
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
    expect('githubToken' in (sanitized as any)).toBe(false)
    expect('githubGistId' in (sanitized as any)).toBe(false)
  })

  it('serializes concurrent migration and manual key input so user input is never overwritten', async () => {
    createMockChromeStorage(
      {},
      {
        [StorageKey.settings]: {
          openai: {
            apiKey: 'sk-old-synced-key',
            apiProxy: 'https://legacy-proxy.example/v1/chat/completions',
            model: 'gpt-4o-mini',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )

    // Enqueue migration and user edit concurrently onto the shared background queue
    const p1 = migrateLegacyCredentialsFromSync()
    const p2 = applyOpenAICredentialsUpdate({ apiKey: 'sk-user-fresh-key' })
    await Promise.all([p1, p2])

    const state = await getOpenAICredentialsState()
    expect(state.apiKey).toBe('sk-user-fresh-key')
    // Legacy custom HTTPS proxy must stay pending and NOT auto-activate
    expect(state.apiProxy).toBe(DEFAULT_OPENAI_API_PROXY)
    expect(state.pendingProxy).toBe('https://legacy-proxy.example/v1/chat/completions')

    // Explicit local approval activates the pending proxy
    const approved = await applyOpenAICredentialsUpdate({ approvePendingProxy: true })
    expect(approved.apiProxy).toBe('https://legacy-proxy.example/v1/chat/completions')
    expect(approved.pendingProxy).toBe('')
  })

  it('validates OpenAI API proxy protocol strictly', () => {
    expect(isValidOpenAIApiProxy('https://api.openai.com/v1/chat/completions')).toBe(true)
    expect(isValidOpenAIApiProxy('http://localhost:11434/v1/chat/completions')).toBe(true)
    expect(isValidOpenAIApiProxy('http://127.0.0.1:8080/v1/chat/completions')).toBe(true)
    expect(isValidOpenAIApiProxy('http://evil.example/v1/chat/completions')).toBe(false)
    expect(isValidOpenAIApiProxy('javascript:alert(1)')).toBe(false)
  })
})

describe('full backup schema validation & Google Drive gating', () => {
  it('rejects malformed nested fields across manual restore and cloud merges', async () => {
    expect(() => validateBackupData(null)).toThrow()
    expect(() => validateBackupData({ known: 'invalid' })).toThrow()
    expect(() => validateBackupData({ known: {}, settings: { blacklist: ['ok', 123] } })).toThrow()
    expect(() => validateBackupData({ known: {}, settings: { openai: { prompt: 42 } } })).toThrow()
    expect(() => validateBackupData({ known: {}, settings: { dictTabs: { collins: 'yes' } } })).toThrow()
    expect(() => validateBackupData({ known: {}, settings: { levels: ['invalid_level'] } })).toThrow()
    expect(() => validateBackupData({ known: {}, known_mutations: { a: { state: 'bad', timestamp: 1 } } })).toThrow()

    createMockChromeStorage({}, { migrated_to_bitmap: true })
    const appData = await getBackupData()
    await expect(
      getMergedData(appData, { known: {}, settings: { blacklist: [999] } })
    ).rejects.toThrow(/blacklist/i)
  })

  it('does not trigger background Drive sync or alarm when Drive sync is not enabled locally', async () => {
    const { alarms } = createMockChromeStorage({}, {})
    expect(await isGoogleDriveSyncEnabled()).toBe(false)
    expect(await syncWithDrive(false)).toBe(0)
    await triggerGoogleDriveSyncJob()
    expect(alarms.create).not.toHaveBeenCalled()
  })

  it('schedules Drive sync alarm directly via create when enabled locally', async () => {
    const { alarms } = createMockChromeStorage({ [StorageKey.latest_sync_time]: 123456 }, {})
    expect(await isGoogleDriveSyncEnabled()).toBe(true)
    await triggerGoogleDriveSyncJob()
    expect(alarms.create).toHaveBeenCalledWith(SYNC_ALARM_NAME, { delayInMinutes: 1 })
  })
})
