import styles from './app.module.css'
import { Statistics } from './statistics'
import { Show, createSignal, onMount } from 'solid-js'
import { settings, setSetting, executeScript, getLocalValue, isMatchURLPattern } from '../lib'
import manifest from '../../manifest.json'
import { StorageKey } from '../constant'

const onFastModeToggle = async () => {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
  const tabId = tabs[0]?.id
  if (!tabId) return
  try {
    await chrome.tabs.sendMessage(tabId, { action: 'toggle_zen_mode' }, { frameId: 0 })
  } catch {
    // Fallback for pages where runtime messaging is not reachable
    executeScript(() => window.__toggleZenMode?.())
  }
}

const onPdfViewer = () => {
  chrome.tabs.create({
    url: 'https://mozilla.github.io/pdf.js/web/viewer.html'
  })
  return false
}

const onEpubViewer = () => {
  chrome.tabs.create({
    url: 'https://app.flowoss.com/'
  })
  return false
}

const onDirectToOption = async () => {
  if (chrome.sidePanel?.open) {
    const win = await chrome.windows.getCurrent()
    window.close()
    chrome.sidePanel.setOptions({ path: 'src/options.html' })
    chrome.sidePanel.open({ windowId: win.id! })
  } else {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options.html') })
  }
  return false
}

export const App = () => {
  const [isBanned, setIsBanned] = createSignal(false)
  const [showVersionTip, setShowVersionTip] = createSignal(false)

  const onToggleBlacklist = async () => {
    const [inBlocklist, host, blacklist, matchedRule] = await getBannedState()
    if (!host) return
    const newBlacklist = inBlocklist ? blacklist.filter(h => h !== matchedRule) : [...blacklist, host]
    setIsBanned(!inBlocklist)
    await setSetting('blacklist', newBlacklist)
  }

  const onWordReview = async () => {
    chrome.tabs.create({
      url: chrome.runtime.getURL('src/review.html')
    })
  }

  const getBannedState = async () => {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    const rawUrl = tabs[0]?.url
    let host = ''
    if (rawUrl) {
      try {
        host = new URL(rawUrl).host
      } catch {
        host = ''
      }
    }
    const blacklist = settings()['blacklist']
    const [inBlocklist, matchedRule] = isMatchURLPattern(blacklist, host)
    return [inBlocklist, host, blacklist, matchedRule] as const
  }

  getBannedState().then(([inBlocklist]) => {
    setIsBanned(inBlocklist)
  })

  onMount(async () => {
    const curVersion = manifest.version
    const lastVersion = await getLocalValue(StorageKey.version)
    if (curVersion !== lastVersion) {
      setShowVersionTip(true)
    }
  })

  const onVersionTipClose = () => {
    setShowVersionTip(false)
    chrome.storage.local.set({ [StorageKey.version]: manifest.version })
  }

  return (
    <div class={styles.page}>
      <div>
        <Statistics />
        <div class={styles.buttons}>
          <button onclick={onFastModeToggle}>
            ️<img src={chrome.runtime.getURL('icons/zen.png')} width="20" height="20" /> Zen mode
          </button>
          <button onclick={onPdfViewer}>
            ️<img src={chrome.runtime.getURL('icons/pdf.png')} width="20" height="20" /> PDF reader
          </button>
          <button onclick={onEpubViewer}>
            ️<img src={chrome.runtime.getURL('icons/epub.png')} width="20" height="20" /> ePUB reader
          </button>
          <button onclick={onWordReview}>
            ️<img src={chrome.runtime.getURL('icons/review.png')} width="20" height="20" />
            Review
          </button>
          <button onclick={onToggleBlacklist}>
            ️
            <img
              src={chrome.runtime.getURL(isBanned() ? 'icons/toggle-off.png' : 'icons/toggle-on.png')}
              width="20"
              height="20"
            />
            {isBanned() ? 'Enable on this site' : 'Disable on this site'}
          </button>
        </div>
      </div>
      <a class={styles.preference} onclick={onDirectToOption} href="#" title="settings">
        ⛭️
      </a>
      <Show when={showVersionTip()}>
        <div class={styles.newRelease}>
          <a href="https://github.com/AsIsacy/ReFlow/releases" target="_blank" onclick={onVersionTipClose}>
            🥳<span>What's new ↗</span>
          </a>
        </div>
      </Show>
    </div>
  )
}
