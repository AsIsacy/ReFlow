import { afterEach, describe, expect, it, vi } from 'vitest'
import { mergeContextMaps, mergeKnownMaps, migrateToBitmap } from '../../src/lib/storage'
import {
  isValidOpenAIApiProxy,
  migrateLegacyCredentialsFromSync,
  sanitizeSettingsForSync
} from '../../src/lib/settings'
import {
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
      local: makeArea(localStore),
      sync: makeArea(syncStore, options.failSyncSet)
    },
    alarms
  })

  return { localStore, syncStore, alarms }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('mergeKnownMaps (LWW per-word merge)', () => {
  const dict: WordInfoMap = {
    apple: { o: 'apple', l: 'p', i: 0 },
    apples: { o: 'apple', l: 'p' },
    banana: { o: 'banana', l: 'p', i: 1 },
    cherry: { o: 'cherry', l: '4', i: 2 },
    date: { o: 'date', l: '4', i: 3 }
  }

  it('preserves independent additions from both devices regardless of list length difference', () => {
    const { known } = mergeKnownMaps({ apple: 'o' }, { banana: 'o' }, {}, {}, dict)
    expect(known).toEqual({ apple: 'o', banana: 'o' })
  })

  it('respects per-word unknown tombstones and does not resurrect deleted words from older snapshots', () => {
    const { known, mutations } = mergeKnownMaps(
      { apple: 'o' },
      { apple: 'o', banana: 'o', cherry: 'o' },
      { banana: { state: 'unknown', timestamp: 2000 } },
      { banana: { state: 'known', timestamp: 1000 }, cherry: { state: 'known', timestamp: 1500 } },
      dict
    )

    expect(known).toEqual({ apple: 'o', cherry: 'o' })
    expect(mutations.banana).toEqual({ state: 'unknown', timestamp: 2000 })
  })

  it('allows a newer known mutation to override an older unknown tombstone', () => {
    const { known } = mergeKnownMaps(
      {},
      { banana: 'o' },
      { banana: { state: 'unknown', timestamp: 1000 } },
      { banana: { state: 'known', timestamp: 2500 } },
      dict
    )
    expect(known).toEqual({ banana: 'o' })
  })

  it('normalizes inflected words to origin forms and ignores unknown dictionary terms', () => {
    const { known } = mergeKnownMaps({ apples: 'o', nonexistent: 'o' }, { date: 'o' }, {}, {}, dict)
    expect(known).toEqual({ apple: 'o', date: 'o' })
  })
})

describe('mergeContextMaps (stable IDs & tombstones)', () => {
  it('merges distinct contexts from both devices without overwriting each other', () => {
    const local = {
      ephemeral: [
        { id: 'c1', word: 'ephemeral', text: 'Local sentence.', url: 'https://a.test', title: 'A', timestamp: 100 }
      ]
    }
    const remote = {
      ephemeral: [
        { id: 'c2', word: 'ephemeral', text: 'Remote sentence.', url: 'https://b.test', title: 'B', timestamp: 200 }
      ],
      resilient: [
        { id: 'c3', word: 'resilient', text: 'Another word.', url: 'https://c.test', title: 'C', timestamp: 150 }
      ]
    }

    const { contexts } = mergeContextMaps(local, remote)
    expect(contexts.ephemeral.map(c => c.text)).toEqual(['Local sentence.', 'Remote sentence.'])
    expect(contexts.resilient.map(c => c.text)).toEqual(['Another word.'])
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

  it('does not resurrect deleted contexts present in older remote backups', () => {
    const remote = {
      ephemeral: [
        {
          id: 'ctx-deleted',
          word: 'ephemeral',
          text: 'Deleted on local.',
          url: 'https://a.test',
          title: 'A',
          timestamp: 100,
          updatedAt: 100
        }
      ]
    }

    const { contexts, tombstones } = mergeContextMaps({}, remote, { 'ctx-deleted': 300 }, {})
    expect(contexts.ephemeral).toBeUndefined()
    expect(tombstones['ctx-deleted']).toBe(300)
  })
})

describe('migrateToBitmap safety', () => {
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

  it('normalizes words, verifies written bitmaps, then removes legacy keys', async () => {
    const { syncStore } = createMockChromeStorage({ dict }, { ap: ['apples'] })

    await migrateToBitmap(dict)
    expect(syncStore.migrated_to_bitmap).toBe(true)
    expect(syncStore.ap).toBeUndefined()
    expect(syncStore._b_0?.[0]).toBe('1')
  })
})

describe('credential isolation, proxy validation & background migration', () => {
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
    expect(sanitized.openai.model).toBe('gpt-4o-mini')
  })

  it('validates OpenAI API proxy protocol strictly', () => {
    expect(isValidOpenAIApiProxy('https://api.openai.com/v1/chat/completions')).toBe(true)
    expect(isValidOpenAIApiProxy('http://localhost:11434/v1/chat/completions')).toBe(true)
    expect(isValidOpenAIApiProxy('http://127.0.0.1:8080/v1/chat/completions')).toBe(true)
    expect(isValidOpenAIApiProxy('http://evil.example/v1/chat/completions')).toBe(false)
    expect(isValidOpenAIApiProxy('javascript:alert(1)')).toBe(false)
  })

  it('migrates legacy credentials from sync without overwriting existing local key or rejecting unsafe proxy', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      { [StorageKey.openai_api_key]: 'sk-already-local' },
      {
        [StorageKey.settings]: {
          showCnTrans: false,
          githubToken: 'ghp_legacy',
          githubGistId: 'gist_legacy',
          openai: {
            apiKey: 'sk-old-sync',
            apiProxy: 'http://insecure.example/v1',
            model: 'gpt-4o',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )

    await migrateLegacyCredentialsFromSync()

    expect(localStore[StorageKey.openai_api_key]).toBe('sk-already-local')
    expect(localStore[StorageKey.openai_api_proxy]).toBeUndefined()
    expect(syncStore[StorageKey.github_token]).toBe('ghp_legacy')
    expect(syncStore[StorageKey.github_gist_id]).toBe('gist_legacy')
    expect('apiKey' in syncStore[StorageKey.settings].openai).toBe(false)
    expect('apiProxy' in syncStore[StorageKey.settings].openai).toBe(false)
    expect(syncStore[StorageKey.settings].showCnTrans).toBe(false)
  })

  it('migrates legacy OpenAI key and valid HTTPS proxy when local storage is empty', async () => {
    const { localStore, syncStore } = createMockChromeStorage(
      {},
      {
        [StorageKey.settings]: {
          openai: {
            apiKey: 'sk-from-legacy-sync',
            apiProxy: 'https://proxy.example.com/v1/chat/completions',
            model: 'gpt-4o-mini',
            prompt: 'test',
            customModel: ''
          }
        }
      }
    )

    await migrateLegacyCredentialsFromSync()

    expect(localStore[StorageKey.openai_api_key]).toBe('sk-from-legacy-sync')
    expect(localStore[StorageKey.openai_api_proxy]).toBe('https://proxy.example.com/v1/chat/completions')
    expect('apiKey' in syncStore[StorageKey.settings].openai).toBe(false)
  })
})

describe('validateBackupData & Google Drive gating', () => {
  it('validates complete backup payload before restoration', () => {
    expect(() => validateBackupData(null)).toThrow()
    expect(() => validateBackupData({ known: 'invalid' })).toThrow()
    expect(() => validateBackupData({ known: {}, settings: { colors: ['#fff'] } })).toThrow()
    expect(() => validateBackupData({ known: {}, context: { foo: [{ bad: true }] } })).toThrow()

    const valid = validateBackupData({
      known: { apple: 'o' },
      context: {
        ephemeral: [{ word: 'ephemeral', text: 'A sentence.', url: 'https://a.test', title: 'A', timestamp: 1 }]
      },
      settings: { colors: ['#111111', '#222222'], levels: ['4', '6'] }
    })
    expect(valid.known).toEqual({ apple: 'o' })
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
