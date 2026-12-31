import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { sendMessage } from 'webext-bridge/options'
import { Messages, StorageKey } from '../constant'
import { settings, setSetting } from '../lib'
import {
  DEFAULT_OPENAI_API_PROXY,
  getOpenAICredentialsState,
  isValidOpenAIApiProxy
} from '../lib/settings'

export const OpenAISetting = () => {
  const [apiKey, setApiKey] = createSignal('')
  const [showApiKey, setShowApiKey] = createSignal(false)
  const [apiProxy, setApiProxy] = createSignal(DEFAULT_OPENAI_API_PROXY)
  const [savedApiProxy, setSavedApiProxy] = createSignal(DEFAULT_OPENAI_API_PROXY)
  const [pendingProxy, setPendingProxy] = createSignal('')
  const [hasLegacySyncCredentials, setHasLegacySyncCredentials] = createSignal(false)
  const [legacySyncSnapshotHash, setLegacySyncSnapshotHash] = createSignal('')
  const [confirmLegacyUpgraded, setConfirmLegacyUpgraded] = createSignal(false)
  const [proxyError, setProxyError] = createSignal('')

  onMount(() => {
    getOpenAICredentialsState().then(state => {
      setApiKey(state.apiKey)
      setApiProxy(state.apiProxy)
      setSavedApiProxy(state.apiProxy)
      setPendingProxy(state.pendingProxy)
      setHasLegacySyncCredentials(state.hasLegacySyncCredentials)
      setLegacySyncSnapshotHash(state.legacySyncSnapshotHash)
    })

    const onStorageChange = (changes: { [key: string]: chrome.storage.StorageChange }, namespace: string) => {
      if (namespace === 'sync' && changes[StorageKey.settings]) {
        getOpenAICredentialsState().then(state => {
          setHasLegacySyncCredentials(state.hasLegacySyncCredentials)
          setLegacySyncSnapshotHash(state.legacySyncSnapshotHash)
        })
        return
      }
      if (namespace !== 'local') return
      if (changes[StorageKey.openai_api_key]) {
        setApiKey(changes[StorageKey.openai_api_key].newValue || '')
      }
      if (changes[StorageKey.openai_api_proxy]) {
        const nextProxy = changes[StorageKey.openai_api_proxy].newValue || DEFAULT_OPENAI_API_PROXY
        setApiProxy(nextProxy)
        setSavedApiProxy(nextProxy)
        setProxyError('')
      }
      if (changes[StorageKey.openai_pending_proxy]) {
        setPendingProxy(changes[StorageKey.openai_pending_proxy].newValue || '')
      }
    }
    chrome.storage.onChanged.addListener(onStorageChange)
    onCleanup(() => chrome.storage.onChanged.removeListener(onStorageChange))
  })

  const onApiKeyChange = (e: Event) => {
    const target = e.target as HTMLInputElement
    const value = target.value
    setApiKey(value)
    sendMessage(Messages.set_openai_credentials, { apiKey: value }, 'background')
  }

  const onApiProxyInput = (e: Event) => {
    const target = e.target as HTMLInputElement
    setApiProxy(target.value)
    setProxyError('')
  }

  const onSaveApiProxy = async () => {
    const candidate = apiProxy().trim() || DEFAULT_OPENAI_API_PROXY
    if (!isValidOpenAIApiProxy(candidate)) {
      setProxyError('Proxy URL must use https:// (or http://localhost / http://127.0.0.1).')
      return
    }
    const res = await sendMessage(Messages.set_openai_credentials, { apiProxy: candidate }, 'background')
    setApiProxy(res.state.apiProxy)
    setSavedApiProxy(res.state.apiProxy)
    setPendingProxy(res.state.pendingProxy)
    setProxyError(res.ok ? '' : res.error)
  }

  const onApprovePendingProxy = async () => {
    const expected = pendingProxy()
    if (!expected) return
    const res = await sendMessage(Messages.set_openai_credentials, { approvePendingProxy: expected }, 'background')
    setApiProxy(res.state.apiProxy)
    setSavedApiProxy(res.state.apiProxy)
    setPendingProxy(res.state.pendingProxy)
    setProxyError(res.ok ? '' : res.error)
  }

  const onDismissPendingProxy = async () => {
    const expected = pendingProxy()
    if (!expected) return
    const res = await sendMessage(Messages.set_openai_credentials, { dismissPendingProxy: expected }, 'background')
    setPendingProxy(res.state.pendingProxy)
    setHasLegacySyncCredentials(res.state.hasLegacySyncCredentials)
    setProxyError(res.ok ? '' : res.error)
  }

  const onPurgeLegacySyncCredentials = async () => {
    const expectedHash = legacySyncSnapshotHash()
    if (!expectedHash || !confirmLegacyUpgraded()) return
    const res = await sendMessage(
      Messages.set_openai_credentials,
      {
        purgeLegacySyncCredentials: {
          expectedSnapshotHash: expectedHash,
          confirmLegacyDevicesUpgraded: true
        }
      },
      'background'
    )
    setApiKey(res.state.apiKey)
    setPendingProxy(res.state.pendingProxy)
    setHasLegacySyncCredentials(res.state.hasLegacySyncCredentials)
    setLegacySyncSnapshotHash(res.state.legacySyncSnapshotHash)
    setConfirmLegacyUpgraded(false)
    setProxyError(res.ok ? '' : res.error)
  }

  const onPromptChange = (e: Event) => {
    const target = e.target as HTMLInputElement
    const openai = settings().openai
    setSetting('openai', { ...openai, prompt: target.value })
  }

  const onModelChange = (e: Event) => {
    const target = e.target as HTMLInputElement
    const openai = settings().openai
    setSetting('openai', { ...openai, model: target.value })
  }

  const onCustomModelChange = (e: Event) => {
    const target = e.target as HTMLInputElement
    const openai = settings().openai
    setSetting('openai', { ...openai, customModel: target.value })
  }

  return (
    <Show when={settings().dictTabs.openai}>
      <section class="section">
        <h2 class="h2">OpenAI</h2>
        <div class="flex flex-col items-end gap-4 mt-4 mb-1">
          <div>
            <select
              class="select select-bordered select-sm w-full max-w-xs text-xs"
              oninput={onModelChange}
              value={settings().openai.model}
              aria-placeholder="select model"
            >
              <option disabled>Select Model</option>
              <option value="gpt-3.5-turbo">gpt-3.5-turbo</option>
              <option value="gpt-4">gpt-4</option>
              <option value="gpt-4o">gpt-4o</option>
              <option value="gpt-4o-mini">gpt-4o-mini</option>
              <option value="custom">custom model</option>
            </select>
          </div>
          {settings().openai.model === 'custom' && (
            <input
              type="text"
              placeholder="input custom model"
              class="input input-bordered input-sm w-full max-w-xs text-xs"
              value={settings().openai.customModel}
              oninput={onCustomModelChange}
            />
          )}
          <div class="join w-full max-w-xs">
            <input
              type={showApiKey() ? 'text' : 'password'}
              autocomplete="off"
              placeholder="input your openai apikey"
              class="input input-bordered input-sm join-item w-full text-xs"
              value={apiKey()}
              oninput={onApiKeyChange}
            />
            <button
              type="button"
              class="btn btn-sm join-item text-xs"
              onclick={() => setShowApiKey(!showApiKey())}
            >
              {showApiKey() ? 'Hide' : 'Show'}
            </button>
          </div>
          <textarea
            placeholder="custom your prompt"
            class="textarea textarea-bordered textarea-lg w-full h-24 max-w-xs text-xs leading-5"
            value={settings().openai.prompt}
            oninput={onPromptChange}
          />
          <div class="w-full max-w-xs flex flex-col gap-1">
            <div class="join w-full">
              <input
                type="url"
                placeholder="custom openai api proxy"
                class="input input-bordered input-sm join-item w-full text-xs"
                classList={{ 'input-error': !!proxyError() }}
                value={apiProxy()}
                oninput={onApiProxyInput}
              />
              <button
                type="button"
                class="btn btn-sm join-item text-xs"
                disabled={apiProxy().trim() === savedApiProxy()}
                onclick={onSaveApiProxy}
              >
                Save
              </button>
            </div>
            <Show when={proxyError()}>
              <span class="text-error text-xs text-left">{proxyError()}</span>
            </Show>
            <Show when={pendingProxy()}>
              <div class="alert alert-warning py-2 px-3 text-xs flex flex-col items-start gap-2 mt-1">
                <span class="break-all">Approve migrated proxy: {pendingProxy()}</span>
                <div class="flex gap-2">
                  <button type="button" class="btn btn-xs btn-primary" onclick={onApprovePendingProxy}>
                    Approve
                  </button>
                  <button type="button" class="btn btn-xs btn-ghost" onclick={onDismissPendingProxy}>
                    Dismiss
                  </button>
                </div>
              </div>
            </Show>
            <Show when={hasLegacySyncCredentials()}>
              <div class="alert py-2 px-3 text-xs flex flex-col items-start gap-2 mt-1">
                <span class="text-left">
                  Legacy credentials still exist in Chrome Sync from an older version.
                </span>
                <label class="flex items-start gap-2 text-left cursor-pointer">
                  <input
                    type="checkbox"
                    class="checkbox checkbox-xs mt-0.5"
                    checked={confirmLegacyUpgraded()}
                    onChange={e => setConfirmLegacyUpgraded(e.currentTarget.checked)}
                  />
                  <span>I have upgraded or signed out all older ReFlow (&lt; v1.2.5) browsers on this Sync profile.</span>
                </label>
                <button
                  type="button"
                  class="btn btn-xs btn-outline"
                  disabled={!confirmLegacyUpgraded()}
                  onclick={onPurgeLegacySyncCredentials}
                >
                  Remove legacy credentials from Sync
                </button>
              </div>
            </Show>
          </div>
        </div>
      </section>
    </Show>
  )
}
