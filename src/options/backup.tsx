import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { sendMessage } from 'webext-bridge/options'
import { Messages, StorageKey } from '../constant'
import { downloadAsJsonFile, resotreSettings } from '../lib'
import {
  getGithubToken as getGithubTokenFromStorage,
  setGithubToken as setGithubTokenToStorage,
  getGithubGistId as getGithubGistIdFromStorage,
  setGithubGistId as setGithubGistIdToStorage
} from '../lib/settings'
import { syncUpKnowns, getLocalValue, getSyncValue, sanitizeContextsForExport, sanitizeTombstones } from '../lib/storage'
import { Note } from './note'
import { getBackupData, validateBackupData } from '../lib/backup/sync'
import { formatTime } from '../lib/utils'
import { isMobile, isValidAuthToken } from '../lib/backup/drive'

export const Backup = () => {
  const [toastSuccess, setToastSuccess] = createSignal('')
  const [toastError, setToastError] = createSignal('')
  const [syning, setSyning] = createSignal(false)
  const [latestSyncTime, setLatestSyncTime] = createSignal(0)
  const [syncFailedMessage, setSyncFailedMessage] = createSignal('')
  const [gdriveToken, setGdriveToken] = createSignal('')
  const [githubSyning, setGithubSyning] = createSignal(false)
  const [latestGistSyncTime, setLatestGistSyncTime] = createSignal(0)
  const [gistSyncFailedMessage, setGistSyncFailedMessage] = createSignal('')
  const [githubToken, setGithubToken] = createSignal('')
  const [showGithubToken, setShowGithubToken] = createSignal(false)
  const [githubGistId, setGithubGistId] = createSignal('')

  const onGDriveTokenInput = (e: Event) => {
    const target = e.target as HTMLTextAreaElement
    setGdriveToken(target.value)
    if (target.value.trim() === '') {
      chrome.storage.local.remove([StorageKey.mobile_auth_token])
    } else {
      if (isValidAuthToken(target.value)) {
        chrome.storage.local.set({ [StorageKey.mobile_auth_token]: target.value })
      } else {
        toastE('invalid auth token')
      }
    }
  }

  const onGithubTokenInput = (e: Event) => {
    const target = e.target as HTMLInputElement
    const value = target.value
    setGithubToken(value)
    setGithubTokenToStorage(value)
  }

  const onGithubGistIdInput = (e: Event) => {
    const target = e.target as HTMLInputElement
    const value = target.value
    setGithubGistId(value)
    setGithubGistIdToStorage(value)
  }

  getLocalValue(StorageKey.latest_sync_time).then(time => {
    if (time) {
      setLatestSyncTime(time)
    }
  })

  getLocalValue(StorageKey.sync_failed_message).then(message => {
    if (message) {
      setSyncFailedMessage(message)
    }
  })

  getLocalValue(StorageKey.mobile_auth_token).then(token => {
    if (token) {
      setGdriveToken(token)
    }
  })

  getLocalValue(StorageKey.latest_gist_sync_time).then(time => {
    if (time) {
      setLatestGistSyncTime(time)
    }
  })

  getLocalValue(StorageKey.gist_sync_failed_message).then(message => {
    if (message) {
      setGistSyncFailedMessage(message)
    }
  })

  // Load GitHub token/gistId and subscribe to updates (including background migration from legacy raw sync settings)
  onMount(() => {
    Promise.all([
      getGithubTokenFromStorage(),
      getGithubGistIdFromStorage(),
      getSyncValue(StorageKey.settings)
    ]).then(([token, gistId, rawSettings]) => {
      if (!token && rawSettings?.githubToken) {
        token = rawSettings.githubToken
        setGithubTokenToStorage(token)
      }
      if (!gistId && rawSettings?.githubGistId) {
        gistId = rawSettings.githubGistId
        setGithubGistIdToStorage(gistId)
      }

      if (token) setGithubToken(token)
      if (gistId) setGithubGistId(gistId)
    })

    const onStorageChange = (changes: { [key: string]: chrome.storage.StorageChange }, namespace: string) => {
      if (namespace !== 'sync') return
      if (changes[StorageKey.github_token]) {
        setGithubToken(changes[StorageKey.github_token].newValue || '')
      }
      if (changes[StorageKey.github_gist_id]) {
        setGithubGistId(changes[StorageKey.github_gist_id].newValue || '')
      }
    }
    chrome.storage.onChanged.addListener(onStorageChange)
    onCleanup(() => chrome.storage.onChanged.removeListener(onStorageChange))
  })

  const toastS = (message: string) => {
    setToastSuccess('✅ ' + message)
    setTimeout(() => {
      setToastSuccess('')
    }, 5000)
  }

  const toastE = (message: string) => {
    setToastError('❌ ' + message)
    setTimeout(() => {
      setToastError('')
    }, 5000)
  }

  const onRestore = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json'
    input.onchange = async e => {
      const file = (e.target as HTMLInputElement).files?.[0]
      if (!file) {
        toastE('no files')
        return false
      }

      const reader = new FileReader()
      reader.onload = async () => {
        const data = reader.result
        try {
          await restoreData(data as string)
          toastS('restore success')
        } catch (e) {
          toastE('invalid file')
        }
      }
      reader.readAsText(file)
    }
    input.click()
  }

  const restoreData = async (data: string) => {
    if (typeof data !== 'string') throw new Error('Invalid backup data')
    const json = validateBackupData(JSON.parse(data))
    const updateTime = Date.now()

    const legacyKey =
      typeof (json[StorageKey.settings] as any)?.openai?.apiKey === 'string'
        ? (json[StorageKey.settings] as any).openai.apiKey.trim()
        : ''
    if (legacyKey) {
      await sendMessage(Messages.set_openai_credentials, { apiKey: legacyKey, onlyIfEmpty: true }, 'background')
    }

    await resotreSettings(json[StorageKey.settings])
    await syncUpKnowns(Object.keys(json[StorageKey.known] ?? {}), json[StorageKey.known], updateTime)
    await chrome.storage.local.set({
      [StorageKey.context]: sanitizeContextsForExport(json[StorageKey.context] ?? {}),
      [StorageKey.context_update_timestamp]: updateTime,
      [StorageKey.known_mutations]: json[StorageKey.known_mutations] ?? {},
      [StorageKey.context_tombstones]: sanitizeTombstones(json[StorageKey.context_tombstones])
    })
  }

  const onBackup = async () => {
    const now = Date.now()
    const fileName = `word_hunter_backup_${formatTime(now).replaceAll('/', '_')}_${now}.json`
    const backupData = await getBackupData()
    downloadAsJsonFile(JSON.stringify(backupData), fileName)
  }

  const onDriveSync = async () => {
    if (syning()) return
    setSyning(true)
    try {
      const res = await sendMessage(Messages.sync_drive, { interactive: true }, 'background')
      if (!res.ok) {
        throw new Error(res.error)
      }
      setLatestSyncTime(res.time)
      setSyncFailedMessage('')
      setSyning(false)
      toastS('sync success')
    } catch (e: any) {
      setSyning(false)
      setSyncFailedMessage(e.message)
      toastE('sync failed: ️' + e.message)
    }
  }

  const onGithubGistSync = async () => {
    if (githubSyning()) return
    const token = githubToken()
    const gistId = githubGistId()
    if (!token || !gistId) {
      toastE('invalid token or gist id')
      return
    }
    setGithubSyning(true)
    try {
      const res = await sendMessage(Messages.sync_gist, { token, gistId }, 'background')
      if (!res.ok) {
        throw new Error(res.error)
      }
      setLatestGistSyncTime(res.time)
      setGistSyncFailedMessage('')
      toastS('sync success')
    } catch (e: any) {
      setGistSyncFailedMessage(e.message)
      toastE('Error during sync settings: ' + e.message)
    } finally {
      setGithubSyning(false)
    }
  }

  return (
    <>
      <section class="section">
        <h2 class="h2">
          Backup<Note>Automatically sync between Chromes (without context data)</Note>
        </h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
          <button onclick={onRestore} class="btn btn-block btn-lg capitalize text-xs">
            ️<img src={chrome.runtime.getURL('icons/upload.png')} class="w-8 h-8" alt="upload" />
            restore
          </button>
          <button onclick={onBackup} class="btn btn-block btn-lg capitalize text-xs">
            ️<img src={chrome.runtime.getURL('icons/download.png')} class="w-8 h-8" alt="backup" />
            backup
          </button>
        </div>

        <div class="divider">OR</div>

        <div class="grid gap-4 mt-1 mb-2">
          <Show when={isMobile}>
            <textarea
              placeholder="Only for Mobile browser:\n Run `await chrome.identity.getAuthToken()` in Desktop Chrome console in option page to get the token, then paste it here."
              class="textarea textarea-bordered textarea-lg w-full h-24 text-sm leading-5"
              classList={{ 'textarea-error': !!gdriveToken() && !isValidAuthToken(gdriveToken()) }}
              value={gdriveToken()}
              oninput={onGDriveTokenInput}
            />
          </Show>
          <button onclick={onDriveSync} class="btn btn-block btn-lg capitalize text-xs">
            <img
              src={chrome.runtime.getURL('icons/gdrive.png')}
              classList={{ 'animate-spin': syning() }}
              class="w-8 h-8"
              alt="upload"
            />
            Google Drive Sync
          </button>

          <Show when={latestSyncTime() > 0 && !syncFailedMessage()}>
            <div class="text-center text-accent">Latest sync: {formatTime(latestSyncTime())}</div>
          </Show>
          <Show when={!!syncFailedMessage()}>
            <div class="text-center text-error">❌ Sync Failed: {syncFailedMessage()}</div>
          </Show>
        </div>

        <div class="divider">OR</div>

        <div class="grid gap-4 mt-1 mb-2">
          <div class="join w-full">
            <input
              type={showGithubToken() ? 'text' : 'password'}
              autocomplete="off"
              class="input input-bordered join-item w-full text-sm"
              placeholder="Github Token"
              value={githubToken()}
              oninput={onGithubTokenInput}
            />
            <button
              type="button"
              class="btn join-item text-xs"
              onclick={() => setShowGithubToken(!showGithubToken())}
            >
              {showGithubToken() ? 'Hide' : 'Show'}
            </button>
          </div>
          <input
            type="text"
            class="input input-bordered text-sm"
            placeholder="GitHub Gist Id"
            value={githubGistId()}
            oninput={onGithubGistIdInput}
          />
          <button class="btn btn-block btn-lg capitalize text-xs" onclick={onGithubGistSync}>
            <img
              src={chrome.runtime.getURL('icons/github.png')}
              classList={{ 'animate-spin': githubSyning() }}
              class="w-8 h-8"
              alt="github"
            />
            Github Gist Sync
          </button>
          <Show when={latestGistSyncTime() > 0 && !gistSyncFailedMessage()}>
            <div class="text-center text-accent">Latest sync: {formatTime(latestGistSyncTime())}</div>
          </Show>
          <Show when={githubToken() && githubGistId() && !!gistSyncFailedMessage()}>
            <div class="text-center text-error">❌ Sync Failed: {gistSyncFailedMessage()}</div>
          </Show>
        </div>
      </section>
      <Show when={toastSuccess()}>
        <div class="toast toast-end toast-bottom">
          <div class="alert alert-success">
            <span>{toastSuccess()}</span>
          </div>
        </div>
      </Show>
      <Show when={toastError()}>
        <div class="toast toast-end toast-bottom">
          <div class="alert alert-error">
            <span>{toastError()}</span>
          </div>
        </div>
      </Show>
    </>
  )
}
