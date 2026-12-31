import { describe, expect, it, vi } from 'vitest'
import { mergeContextMaps, mergeKnownMaps } from '../../src/lib/storage'
import { sanitizeSettingsForSync } from '../../src/lib/settings'
import { triggerGoogleDriveSyncJob } from '../../src/lib/backup/sync'
import { StorageKey, WordInfoMap } from '../../src/constant'

describe('mergeKnownMaps', () => {
  const dict: WordInfoMap = {
    apple: { o: 'apple', l: 'p', i: 0 },
    apples: { o: 'apple', l: 'p' },
    banana: { o: 'banana', l: 'p', i: 1 },
    cherry: { o: 'cherry', l: '4', i: 2 }
  }

  it('does not wipe known words when lengthDiff < 10 and timestamps are equal', () => {
    const merged = mergeKnownMaps({ apple: 'o' }, { banana: 'o' }, 1000, 1000, dict)
    expect(merged).toEqual({ apple: 'o', banana: 'o' })
  })

  it('prefers the newer side when lengthDiff < 10 and timestamps differ', () => {
    const mergedRemoteNewer = mergeKnownMaps({ apple: 'o' }, { banana: 'o' }, 1000, 2000, dict)
    expect(mergedRemoteNewer).toEqual({ banana: 'o' })

    const mergedLocalNewer = mergeKnownMaps({ apple: 'o' }, { banana: 'o' }, 3000, 2000, dict)
    expect(mergedLocalNewer).toEqual({ apple: 'o' })
  })

  it('normalizes inflected words to their origin form and drops unknown dict entries', () => {
    const merged = mergeKnownMaps({ apples: 'o', unknownword: 'o' }, { cherry: 'o' }, 1000, 1000, dict)
    expect(merged).toEqual({ apple: 'o', cherry: 'o' })
  })
})

describe('mergeContextMaps', () => {
  it('merges distinct contexts from both devices without overwriting each other', () => {
    const local = {
      ephemeral: [{ word: 'ephemeral', text: 'Local sentence.', url: 'https://a.test', title: 'A', timestamp: 100 }]
    }
    const remote = {
      ephemeral: [{ word: 'ephemeral', text: 'Remote sentence.', url: 'https://b.test', title: 'B', timestamp: 200 }],
      resilient: [{ word: 'resilient', text: 'Another word.', url: 'https://c.test', title: 'C', timestamp: 150 }]
    }

    const merged = mergeContextMaps(local, remote)
    expect(merged.ephemeral.map(c => c.text)).toEqual(['Local sentence.', 'Remote sentence.'])
    expect(merged.resilient.map(c => c.text)).toEqual(['Another word.'])
  })

  it('keeps the newer record when the same sentence exists on both sides', () => {
    const local = {
      ephemeral: [{ word: 'ephemeral', text: 'Same sentence.', url: 'https://old.test', title: 'Old', timestamp: 100 }]
    }
    const remote = {
      ephemeral: [{ word: 'ephemeral', text: 'Same sentence.', url: 'https://new.test', title: 'New', timestamp: 300 }]
    }

    const merged = mergeContextMaps(local, remote)
    expect(merged.ephemeral).toHaveLength(1)
    expect(merged.ephemeral[0].url).toBe('https://new.test')
  })
})

describe('sanitizeSettingsForSync', () => {
  it('strips openai.apiKey and legacy github tokens before syncing or exporting', () => {
    const sanitized = sanitizeSettingsForSync({
      openai: {
        apiKey: 'sk-secret-key',
        apiProxy: 'https://api.openai.com/v1/chat/completions',
        model: 'gpt-4o-mini',
        prompt: 'explain ${word}',
        customModel: ''
      },
      githubToken: 'ghp_secret',
      githubGistId: 'gist-123'
    } as any)

    expect(sanitized.openai.apiKey).toBe('')
    expect((sanitized as any).githubToken).toBeUndefined()
    expect((sanitized as any).githubGistId).toBeUndefined()
    expect(sanitized.openai.model).toBe('gpt-4o-mini')
  })
})

describe('triggerGoogleDriveSyncJob', () => {
  it('schedules the Google Drive sync alarm using local latest_sync_time alone', async () => {
    const clear = vi.fn()
    const create = vi.fn()
    const localGet = vi.fn().mockResolvedValue({ [StorageKey.latest_sync_time]: 123456 })
    const syncGet = vi.fn().mockResolvedValue({})

    vi.stubGlobal('chrome', {
      storage: {
        local: { get: localGet },
        sync: { get: syncGet }
      },
      alarms: { clear, create }
    })

    await triggerGoogleDriveSyncJob()

    expect(clear).toHaveBeenCalledWith('SYNC_WITH_GDRIVE')
    expect(create).toHaveBeenCalledWith('SYNC_WITH_GDRIVE', { delayInMinutes: 1 })
    expect(syncGet).not.toHaveBeenCalled()

    vi.unstubAllGlobals()
  })
})
