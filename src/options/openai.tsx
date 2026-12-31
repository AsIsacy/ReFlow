import { createSignal, onCleanup, onMount, Show } from 'solid-js'
import { StorageKey } from '../constant'
import { settings, setSetting } from '../lib'
import {
  DEFAULT_OPENAI_API_PROXY,
  getOpenAIApiKey,
  getOpenAIApiProxy,
  isValidOpenAIApiProxy,
  setOpenAIApiKey,
  setOpenAIApiProxy
} from '../lib/settings'

export const OpenAISetting = () => {
  const [apiKey, setApiKey] = createSignal('')
  const [showApiKey, setShowApiKey] = createSignal(false)
  const [apiProxy, setApiProxy] = createSignal(DEFAULT_OPENAI_API_PROXY)
  const [savedApiProxy, setSavedApiProxy] = createSignal(DEFAULT_OPENAI_API_PROXY)
  const [proxyError, setProxyError] = createSignal('')

  onMount(() => {
    getOpenAIApiKey().then(key => {
      setApiKey(key)
    })
    getOpenAIApiProxy().then(proxy => {
      setApiProxy(proxy)
      setSavedApiProxy(proxy)
    })

    const onStorageChange = (changes: { [key: string]: chrome.storage.StorageChange }, namespace: string) => {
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
    }
    chrome.storage.onChanged.addListener(onStorageChange)
    onCleanup(() => chrome.storage.onChanged.removeListener(onStorageChange))
  })

  const onApiKeyChange = (e: Event) => {
    const target = e.target as HTMLInputElement
    setApiKey(target.value)
    setOpenAIApiKey(target.value)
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
    await setOpenAIApiProxy(candidate)
    setApiProxy(candidate)
    setSavedApiProxy(candidate)
    setProxyError('')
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
          </div>
        </div>
      </section>
    </Show>
  )
}
