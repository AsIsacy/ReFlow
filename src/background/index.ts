import { Messages, WordMap, WordInfoMap, WordContext, StorageKey, LevelKey, ContextTombstoneMap } from '../constant'
import { explainWord } from '../lib/openai'
import {
  syncUpKnowns,
  getLocalValue,
  getAllKnownSync,
  recordKnownMutations,
  ensureContextId,
  getContextStableId,
  getAllContextIds,
  runStorageOperation,
  reconcileSyncKnownChanges,
  sanitizeTombstones,
  BUCKET_PREFIX,
  UNINDEXED_SHARD_PREFIX,
  SYNC_OPS_SHARD_PREFIX
} from '../lib/storage'
import {
  settings,
  LEGACY_MIGRATION_RETRY_ALARM,
  migrateLegacyCredentialsFromSync,
  applyOpenAICredentialsUpdate,
  applySettingsPatchInBackground,
  getOpenAICredentialsState
} from '../lib/settings'
import {
  isGoogleDriveSyncEnabled,
  restoreBackupInBackground,
  syncWithDrive,
  syncWithGist,
  triggerSyncJob
} from '../lib/backup/sync'
import { onMessage } from 'webext-bridge/background'
import { ProtocolMap } from 'webext-bridge'

let dict: WordInfoMap
let knowns: WordMap

async function readDict(): Promise<WordInfoMap> {
  const [dict, trans] = await Promise.all([getDictTxt(), getZhTransJson()])
  const lines = dict.split('\n')
  const wordInfoMap: WordInfoMap = {}

  let i = 0
  lines.forEach(line => {
    const [word, origin, level] = line.split(/\s+/)
    wordInfoMap[word] = { o: origin, l: level as LevelKey }
    if (trans[origin]) {
      wordInfoMap[word].t = trans[origin]
    }
    if (word === origin) {
      wordInfoMap[word].i = i
      i++
    }
  })
  return wordInfoMap
}

async function getDictTxt() {
  const url = chrome.runtime.getURL('eng-dict.txt')
  const res = await fetch(url)
  return await res.text()
}

async function getZhTransJson() {
  const url = chrome.runtime.getURL('zh-trans.json')
  const res = await fetch(url)
  return await res.json()
}

function updateBadge(wordsKnown: WordMap) {
  if (!settings().showBadgeCount) {
    chrome.action.setBadgeText({ text: '' })
    return
  }
  const knownWordsCount = Object.keys(wordsKnown).length
  let badgeText = knownWordsCount > 0 ? String(knownWordsCount) : ''
  if (knownWordsCount >= 10000) {
    badgeText = badgeText.at(0)! + badgeText.at(1) + 'k'
  }
  chrome.action.setBadgeText({ text: badgeText })
  chrome.action.setBadgeBackgroundColor({ color: '#666' })
  chrome.action.setTitle({ title: '✔ ' + String(knownWordsCount) })
}

const playAudio = async (audio: string | null, word?: string) => {
  const volume = settings().volume ?? 100
  if (!audio && word) {
    chrome.tts.speak(word, { lang: 'en-US', rate: 0.7, volume: volume / 100 })
    return
  }
  const audioPageUrl = chrome.runtime.getURL('audio.html')

  if (audio && !chrome.offscreen) {
    return createAudioWindow(`${audioPageUrl}?audio=${encodeURIComponent(audio)}&?volume=${volume}`)
  }

  await setupOffscreenDocument(audioPageUrl)
  chrome.runtime.sendMessage({
    type: 'play-audio',
    target: 'offscreen',
    data: {
      audio,
      volume
    }
  })
}

let creating: any // A global promise to avoid concurrency issues
const setupOffscreenDocument = async (path: string) => {
  // Check all windows controlled by the service worker to see if one
  // of them is the offscreen document with the given path
  if (await checkOffscreenDocumentExist(path)) return

  if (creating) {
    // create offscreen document
    await creating
  } else {
    creating = chrome.offscreen.createDocument({
      url: path,
      reasons: [chrome.offscreen.Reason.AUDIO_PLAYBACK],
      justification: 'play audio for word pronunciation'
    })
    await creating
    creating = null
  }
}

const checkOffscreenDocumentExist = async (offscreenUrl: string) => {
  if (chrome.runtime.getContexts) {
    const existingContexts = await chrome.runtime.getContexts({
      contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
      documentUrls: [offscreenUrl]
    })
    return existingContexts.length > 0
    // @ts-ignore
  } else if (globalThis.clients) {
    // @ts-ignore
    const matchedClients = await globalThis.clients.matchAll()

    for (const client of matchedClients) {
      if (client.url === offscreenUrl) {
        return true
      }
    }
    return false
  }
  return false
}

const createAudioWindow = async (url: string) => {
  await chrome.windows.create({
    type: 'popup',
    focused: false,
    top: 1,
    left: 1,
    height: 1,
    width: 1,
    url
  })
}

async function sendMessageToAllTabs<T extends Messages>(action: T, data: ProtocolMap[T]) {
  const tabs = await chrome.tabs.query({})
  await Promise.allSettled(
    tabs
      .filter(tab => tab.id !== undefined)
      .map(tab =>
        // Note: use chrome.tabs.sendMessage instead of sendMessage from webext-bridge
        // because the sendMessage from webext-bridge is only send to main frame by default
        // but we need to send message to all frames
        chrome.tabs.sendMessage(tab.id!, { action, ...data }).catch(() => {
          // Ignore tabs where the content script is not injected (e.g. chrome:// pages)
        })
      )
  )
}

async function markWordAsUnknown(rawWord: string | undefined): Promise<void> {
  const word = rawWord?.trim().toLowerCase()
  dict = dict ?? (await getLocalValue(StorageKey.dict))
  if (!word || !dict || !(word in dict)) return

  const originFormWord = dict[word]?.o ?? word
  await runStorageOperation(async () => {
    knowns = await getAllKnownSync(dict)
    const now = Date.now()
    delete knowns[originFormWord]
    await syncUpKnowns([originFormWord], knowns, now)
    await recordKnownMutations([originFormWord], 'unknown', now)
    updateBadge(knowns)
  })
  await sendMessageToAllTabs(Messages.set_unknown, { word: originFormWord })
  triggerSyncJob()
}

onMessage(Messages.set_known, async ({ data }) => {
  const { word } = data
  await runStorageOperation(async () => {
    knowns = await getAllKnownSync(dict)
    const now = Date.now()
    knowns[word] = 'o'
    await syncUpKnowns([word], knowns, now)
    await recordKnownMutations([word], 'known', now)
    await deleteContextWords([word])
    updateBadge(knowns)
  })
  await sendMessageToAllTabs(Messages.set_known, { word })
  triggerSyncJob()
})

onMessage(Messages.set_all_known, async ({ data }) => {
  const { words } = data
  await runStorageOperation(async () => {
    knowns = await getAllKnownSync(dict)
    const now = Date.now()
    const addedWords = words.reduce((acc: WordMap, cur: string) => ({ ...acc, [cur]: 'o' as LevelKey }), {})
    Object.assign(knowns, addedWords)
    await syncUpKnowns(words, knowns, now)
    await recordKnownMutations(words, 'known', now)
    await deleteContextWords(words)
    updateBadge(knowns)
  })
  await sendMessageToAllTabs(Messages.set_all_known, { words })
  triggerSyncJob()
})

onMessage(Messages.set_unknown, async ({ data }) => {
  await markWordAsUnknown(data.word)
})

onMessage(Messages.add_context, async ({ data }) => {
  const { word, context: rawContext } = data
  const context = ensureContextId(rawContext)
  await runStorageOperation(async () => {
    const contexts = (await getLocalValue(StorageKey.context)) ?? {}
    const wordContexts = (contexts[word] ?? []) as WordContext[]
    if (!wordContexts.find(c => c.text === context.text)) {
      const newContexts = { ...contexts, [word]: [...wordContexts, context] }
      await chrome.storage.local.set({
        [StorageKey.context]: newContexts,
        [StorageKey.context_update_timestamp]: Date.now()
      })
    }
  })
  await sendMessageToAllTabs(Messages.add_context, { word, context })
  triggerSyncJob()
})

onMessage(Messages.edit_context, async ({ data }) => {
  const { word, context, oldText } = data
  let updatedContext: WordContext | null = null
  await runStorageOperation(async () => {
    const contexts = (await getLocalValue(StorageKey.context)) ?? {}
    const wordContexts = [...((contexts[word] ?? []) as WordContext[])]
    const targetId = context.id ? getContextStableId(context) : ''
    const index = wordContexts.findIndex(c => (targetId && getContextStableId(c) === targetId) || c.text === oldText)
    if (index > -1) {
      const now = Date.now()
      const existing = wordContexts[index]
      const primaryId = getContextStableId(existing)
      const mergedAliases = Array.from(new Set([...getAllContextIds(existing), ...getAllContextIds(context)])).filter(
        id => id !== primaryId
      )
      updatedContext = {
        ...existing,
        ...context,
        id: primaryId,
        ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
        updatedAt: now
      }
      if (mergedAliases.length === 0) {
        delete updatedContext.aliases
      }
      wordContexts.splice(index, 1, updatedContext)
      const { [word]: w, ...rest } = contexts
      await chrome.storage.local.set({
        [StorageKey.context]: wordContexts.length > 0 ? { ...rest, [word]: wordContexts } : rest,
        [StorageKey.context_update_timestamp]: now
      })
    }
  })
  if (updatedContext) {
    await sendMessageToAllTabs(Messages.edit_context, { word, context: updatedContext, oldText })
    triggerSyncJob()
  }
})

onMessage(Messages.delete_context, async ({ data }) => {
  const { word, context } = data
  let removedContext: WordContext | null = null
  await runStorageOperation(async () => {
    const contexts = (await getLocalValue(StorageKey.context)) ?? {}
    const wordContexts = [...((contexts[word] ?? []) as WordContext[])]
    const targetId = context.id ? getContextStableId(context) : ''
    const index = wordContexts.findIndex(
      c => (targetId && getContextStableId(c) === targetId) || c.text === context.text
    )
    if (index > -1) {
      const now = Date.now()
      const [removed] = wordContexts.splice(index, 1)
      removedContext = removed
      const tombstones = sanitizeTombstones(
        (await getLocalValue(StorageKey.context_tombstones)) as ContextTombstoneMap | undefined
      )
      for (const id of getAllContextIds(removed)) {
        tombstones[id] = now
      }
      const { [word]: w, ...rest } = contexts
      await chrome.storage.local.set({
        [StorageKey.context]: wordContexts.length > 0 ? { ...rest, [word]: wordContexts } : rest,
        [StorageKey.context_tombstones]: tombstones,
        [StorageKey.context_update_timestamp]: now
      })
    }
  })
  if (removedContext) {
    await sendMessageToAllTabs(Messages.delete_context, { word, context: removedContext })
    triggerSyncJob()
  }
})

onMessage(Messages.set_openai_credentials, async ({ data }) => {
  try {
    const state = await applyOpenAICredentialsUpdate(data)
    return { ok: true as const, state }
  } catch (e: any) {
    const state = await getOpenAICredentialsState()
    return { ok: false as const, error: String(e?.message || 'Failed to update credentials'), state }
  }
})

onMessage(Messages.update_settings, async ({ data }) => {
  const updated = await applySettingsPatchInBackground(data.patch, data.updateTime)
  triggerSyncJob()
  return updated
})

onMessage(Messages.restore_backup, async ({ data }) => {
  try {
    const restoredKnowns = await restoreBackupInBackground(data.rawJson)
    knowns = restoredKnowns
    updateBadge(knowns)
    triggerSyncJob()
    return { ok: true as const }
  } catch (e: any) {
    return { ok: false as const, error: String(e?.message || 'Invalid backup file') }
  }
})

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.__reflow_bg_op === Messages.update_settings && message.patch) {
    applySettingsPatchInBackground(message.patch, message.updateTime)
      .then(updated => {
        triggerSyncJob()
        sendResponse({ ok: true, settings: updated })
      })
      .catch(e => {
        console.error('[settings] background patch failed:', e)
        sendResponse({ ok: false, error: String(e?.message || 'Failed to update settings') })
      })
    return true
  }
  return false
})

onMessage(Messages.sync_drive, async ({ data }) => {
  try {
    const time = await syncWithDrive(data.interactive)
    return { ok: true as const, time }
  } catch (e: any) {
    return { ok: false as const, error: String(e?.message || 'Sync failed') }
  }
})

onMessage(Messages.sync_gist, async ({ data }) => {
  try {
    const time = await syncWithGist(data.token, data.gistId)
    return { ok: true as const, time }
  } catch (e: any) {
    return { ok: false as const, error: String(e?.message || 'Sync failed') }
  }
})

onMessage(Messages.play_audio, async ({ data }) => {
  const { audio, word } = data
  playAudio(audio, word)
})

onMessage(Messages.fetch_html, async ({ data }) => {
  const { url, isPreload } = data
  const option: RequestInit = isPreload
    ? {
        priority: 'low',
        signal: AbortSignal.timeout(5000)
      }
    : {}

  let htmlText: string | { isError: boolean; message: string }
  try {
    const htmlRes = await fetch(url, {
      mode: 'cors',
      credentials: 'include',
      ...option
    })
    htmlText = await htmlRes.text()
  } catch (e: any) {
    htmlText = { isError: true, message: e.message }
  }
  return htmlText
})

onMessage(Messages.ai_explain, async ({ data }) => {
  const { word, text } = data
  const model = settings().openai.model === "custom" ? settings().openai.customModel : settings().openai.model
  const explain = await explainWord(word, text, model)
  return explain
})

async function deleteContextWords(words: string[]) {
  const contexts = (await getLocalValue(StorageKey.context)) ?? {}
  const tombstones = sanitizeTombstones(
    (await getLocalValue(StorageKey.context_tombstones)) as ContextTombstoneMap | undefined
  )
  const now = Date.now()
  let isChanged = false
  words.forEach(word => {
    if (Object.prototype.hasOwnProperty.call(contexts, word)) {
      const removedList = (contexts[word] ?? []) as WordContext[]
      for (const item of removedList) {
        for (const id of getAllContextIds(item)) {
          tombstones[id] = now
        }
      }
      delete contexts[word]
      isChanged = true
    }
  })
  if (isChanged) {
    await chrome.storage.local.set({
      [StorageKey.context]: contexts,
      [StorageKey.context_tombstones]: tombstones,
      [StorageKey.context_update_timestamp]: now
    })
  }
}

onMessage(Messages.app_available, async ({ data }) => {
  const { app_available } = data
  chrome.action.setIcon({
    path: {
      128: app_available ? chrome.runtime.getURL('icon.png') : chrome.runtime.getURL('icons/blind.png')
    }
  })

  chrome.storage.local.set({ [Messages.app_available]: app_available })
  knowns = knowns ?? (await getAllKnownSync())
  updateBadge(app_available ? knowns : {})
})

// https://developer.chrome.com/docs/extensions/reference/contextMenus/#event-onInstalled
chrome.runtime.onInstalled.addListener(async details => {
  chrome.contextMenus.create({
    id: 'word-hunter',
    title: 'Mark As Unknown',
    contexts: ['selection']
  })

  readDict().then(async localDict => {
    dict = localDict
    chrome.storage.local.set({ dict: localDict }, async () => {
      console.log('[storage] dict set up when ' + details.reason)
      knowns = knowns ?? (await getAllKnownSync())
      updateBadge(knowns)
    })
  })
})

function setFailedBadge(message: string) {
  chrome.action.setBadgeText({ text: '❌' })
  chrome.action.setTitle({ title: 'Google drive sync failed: ' + message })
}

chrome.storage.onChanged.addListener(async (changes, namespace) => {
  if (namespace === 'local' && changes[StorageKey.sync_failed_message]) {
    const { newValue } = changes[StorageKey.sync_failed_message]
    if (!!newValue) {
      setFailedBadge(newValue)
    } else {
      updateBadge(knowns)
    }
  }
  if (
    namespace === 'sync' &&
    (changes[StorageKey.knwon_update_timestamp] ||
      changes[StorageKey.known_sync_ops] ||
      changes[StorageKey.known_sync_meta] ||
      changes[StorageKey.unindexed_known] ||
      Object.keys(changes).some(
        k =>
          k.startsWith(BUCKET_PREFIX) ||
          k.startsWith(UNINDEXED_SHARD_PREFIX) ||
          k.startsWith(SYNC_OPS_SHARD_PREFIX)
      ))
  ) {
    await runStorageOperation(async () => {
      dict = dict ?? (await getLocalValue(StorageKey.dict))
      await reconcileSyncKnownChanges(changes, dict)
      knowns = await getAllKnownSync(dict)
      updateBadge(knowns)
    })
  }
  if (namespace === 'sync' && changes[StorageKey.settings_v2]) {
    const { oldValue, newValue } = changes[StorageKey.settings_v2]
    if (oldValue?.showBadgeCount !== newValue?.showBadgeCount) {
      knowns = knowns ?? (await getAllKnownSync())
      updateBadge(knowns)
    }
  }
  if (namespace === 'sync' && changes[StorageKey.settings]) {
    const { oldValue, newValue } = changes[StorageKey.settings]
    if (
      newValue?.openai?.apiKey ||
      newValue?.openai?.apiProxy ||
      newValue?.githubToken ||
      newValue?.githubGistId
    ) {
      migrateLegacyCredentialsFromSync().catch(e => {
        console.error('[settings] legacy credential migration failed:', e)
      })
    }
    if (oldValue?.showBadgeCount !== newValue?.showBadgeCount) {
      chrome.storage.sync.get(StorageKey.settings_v2).then(async res => {
        if (!res[StorageKey.settings_v2]) {
          knowns = knowns ?? (await getAllKnownSync())
          updateBadge(knowns)
        }
      })
    }
  }
})

if (chrome.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === LEGACY_MIGRATION_RETRY_ALARM) {
      migrateLegacyCredentialsFromSync().catch(e => {
        console.error('[settings] retry legacy credential migration failed:', e)
      })
    }
  })
}

// Run serialized credential migration once when the service worker wakes
migrateLegacyCredentialsFromSync().catch(e => {
  console.error('[settings] startup legacy credential migration failed:', e)
})

//avoid reactivate service worker invoke syncWithDrive multiple times
chrome.runtime.onStartup.addListener(async () => {
  chrome.storage.local.set({ [Messages.app_available]: true })
  await migrateLegacyCredentialsFromSync().catch(e => {
    console.error('[settings] onStartup legacy credential migration failed:', e)
  })
  knowns = await getAllKnownSync()

  updateBadge(knowns)

  const syncFailedMessage = await getLocalValue(StorageKey.sync_failed_message)
  if (syncFailedMessage) {
    setFailedBadge(syncFailedMessage)
  }
  if (await isGoogleDriveSyncEnabled()) {
    syncWithDrive(false).catch(e => {
      console.error('[sync] Google Drive startup sync failed:', e)
    })
  }
})

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'word-hunter') {
    await markWordAsUnknown(info.selectionText)
  }
})

chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false })
