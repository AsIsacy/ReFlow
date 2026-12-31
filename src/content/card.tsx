import './index.css'
import cardStyles from './card.css?inline'
import { createSignal, createEffect, Show, For, Switch, Match, batch, onMount, onCleanup } from 'solid-js'
import { customElement } from 'solid-element'
import { classes, Messages, StorageKey, WordContext } from '../constant'
import {
  init as highlightInit,
  disableHighlight,
  isHighlightEnabled,
  unknownHL,
  contextHL,
  getRangeWord,
  markAsKnown,
  markAsUnknown,
  markAsAllKnown,
  addContext,
  deleteContext,
  editContext,
  isInDict,
  getWordContexts,
  wordContexts,
  setWordContexts,
  isWordKnownAble,
  zenExcludeWords,
  setZenExcludeWords,
  getWordAllTenses,
  getRangeAtPoint,
  resolveDoubleClickWordRange
} from './highlight'
import { preload } from '../lib/preload'
import { sendMessage } from 'webext-bridge/content-script'
import { Dict } from './dict'
import { adapters, AdapterKey } from './adapters'
import {
  getWordContext,
  safeEmphasizeWordInText,
  getFaviconByDomain,
  settings,
  explode,
  isMatchURLPattern,
  unwrapSettingsV2
} from '../lib'
import { readBlacklist } from '../lib/blacklist'

let timerShowRef: number
let timerHideRef: number
let inDirecting = false
let rangeRect: DOMRect
let siteEnabled = false
let siteToggleGeneration = 0

const [curWord, setCurWord] = createSignal('')
const [dictHistory, setDictHistory] = createSignal<string[]>([])
const [zenMode, setZenMode] = createSignal(false)
const [zenModeWords, setZenModeWords] = createSignal<string[]>([])
const [cardDisabledInZenMode, setCardDisabledInZenMode] = createSignal(false)
const [curContextText, setCurContextText] = createSignal('')
const [tabIndex, setTabIndex] = createSignal(0)
const [isEditingContext, setIsEditingContext] = createSignal(false)

export const WhCard = customElement('wh-card', () => {
  const dictTabs = () => settings()['dictTabs']
  const availableDicts = () => settings().dictOrder.filter(key => dictTabs()[key as AdapterKey]) as AdapterKey[]
  const adapterName = () => (availableDicts()[tabIndex()] ?? availableDicts()[0]) as AdapterKey
  const getDictAdapter = () => adapters[adapterName()]
  const tabCount = () => availableDicts().length
  let scrollPositions: Record<string, number> = {}
  let dictContainerRef: HTMLDivElement | undefined

  const isSiteBlacklisted = (blacklist: string[]) => {
    try {
      return isMatchURLPattern(blacklist, location.host)[0] || isMatchURLPattern(blacklist, top?.location.host)[0]
    } catch {
      return isMatchURLPattern(blacklist, location.host)[0]
    }
  }

  const syncSiteEnabledState = async (blacklist: string[]) => {
    const gen = ++siteToggleGeneration
    if (isSiteBlacklisted(blacklist)) {
      siteEnabled = false
      clearTimerShowRef()
      clearTimerHideRef()
      disableHighlight()
      unbindEvents()
      hidePopupDelay(0)
      setZenMode(false)
      return
    }
    siteEnabled = true
    const ready = await highlightInit()
    if (!ready || gen !== siteToggleGeneration || !siteEnabled) return
    bindEvents()
  }

  const onStorageChanged = (changes: { [key: string]: chrome.storage.StorageChange }, namespace: string) => {
    if (namespace !== 'sync') return
    if (changes[StorageKey.settings_v2]) {
      const oldBlacklist = unwrapSettingsV2(changes[StorageKey.settings_v2].oldValue)?.blacklist ?? []
      const newBlacklist = unwrapSettingsV2(changes[StorageKey.settings_v2].newValue)?.blacklist ?? []
      if (JSON.stringify(oldBlacklist) !== JSON.stringify(newBlacklist)) {
        syncSiteEnabledState(Array.isArray(newBlacklist) ? newBlacklist : [])
      }
    } else if (changes[StorageKey.settings]) {
      const oldBlacklist = changes[StorageKey.settings].oldValue?.blacklist ?? []
      const newBlacklist = changes[StorageKey.settings].newValue?.blacklist ?? []
      if (JSON.stringify(oldBlacklist) !== JSON.stringify(newBlacklist)) {
        chrome.storage.sync.get(StorageKey.settings_v2).then(res => {
          if (!res[StorageKey.settings_v2]) {
            syncSiteEnabledState(Array.isArray(newBlacklist) ? newBlacklist : [])
          }
        })
      }
    }
  }

  const onRuntimeMessage = (msg: any) => {
    if (msg?.action === 'toggle_zen_mode' && window.top === window.self && siteEnabled && isHighlightEnabled()) {
      toggleZenMode()
    }
  }

  onMount(() => {
    const mountGen = siteToggleGeneration
    chrome.storage.onChanged.addListener(onStorageChanged)
    chrome.runtime.onMessage.addListener(onRuntimeMessage)
    readBlacklist().then(blacklist => {
      // Do not overwrite a newer blacklist change that arrived while reading initial storage
      if (siteToggleGeneration !== mountGen) return
      syncSiteEnabledState(blacklist)
    })
  })

  createEffect(() => {
    if (settings().preload) {
      preload(getDictAdapter())
    }
  })

  const onKnown = (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault()
    const word = curWord()
    markAsKnown(word)
    setCurWord('')
    hidePopupDelay(0)
    if (e instanceof MouseEvent && e.pageX) {
      explode(e.pageX, e.pageY)
    } else {
      explode(rangeRect.left, rangeRect.top)
    }
  }

  const onAddContext = (e: MouseEvent | KeyboardEvent) => {
    if (zenMode()) return false
    e.preventDefault()
    const word = curWord()
    addContext(word, curContextText())
    setTabIndex(tabCount())
  }

  const onCardClick = (e: MouseEvent) => {
    const node = e.target as HTMLElement
    playAudio(node, e)

    if (node.tagName === 'A' && node.dataset.href) {
      e.stopImmediatePropagation()
      e.preventDefault()
      let word = ''
      try {
        word = getDictAdapter().getWordByHref(node.dataset.href)
      } catch {
        word = ''
      }
      if (!word || word === curWord()) return false

      inDirecting = true
      setCurWord(word)
      setDictHistory([...dictHistory(), word])
      return false
    }

    if (node.tagName === 'A' && node.getAttribute('href') === '#') {
      e.stopImmediatePropagation()
      e.preventDefault()
      dictContainerRef?.scrollTo({ top: 0 })
      return false
    }

    if (node.classList.contains('history_back') || node.parentElement?.classList.contains('history_back')) {
      e.stopImmediatePropagation()
      inDirecting = true
      const newHistory = dictHistory().slice(0, -1)
      setDictHistory(newHistory)
      const prevWord = newHistory.at(-1)
      if (prevWord) {
        setCurWord(prevWord)
      }
    }
  }

  const onCardDoubleClick = (e: MouseEvent) => {
    const selection = document.getSelection()
    const word = selection?.toString().trim().toLowerCase()
    if (word && isInDict(word) && word !== curWord()) {
      setCurWord(word)
      setDictHistory([...dictHistory(), word])
    }
  }

  const onDictSettle = (index: number) => {
    if (tabIndex() === index) {
      adjustCardPosition(rangeRect, inDirecting)
      inDirecting = false
      runAutoPronounce()

      const scrollTop = scrollPositions[adapterName()] ?? 0
      dictContainerRef?.scrollTo({ top: scrollTop })
    }
  }

  // reset scroll position when word changed
  createEffect(prevWord => {
    if (curWord() !== prevWord) {
      scrollPositions = {}
    }
    return curWord()
  }, '')

  const inWordContexts = () => {
    return !!wordContexts().find(c => c.text === curContextText())
  }

  // for page like calibre, stop the document scroll when mouse wheel on card
  const onWheel = (e: WheelEvent) => {
    e.stopImmediatePropagation()
  }

  const onScroll = (e: Event) => {
    e.stopImmediatePropagation()
    const scrollTop = (e.target as HTMLElement).scrollTop
    scrollPositions[adapterName()] = scrollTop
  }

  const isEditableTarget = (e: KeyboardEvent) => {
    const active = (e.composedPath?.()[0] ?? e.target ?? document.activeElement) as HTMLElement | null
    if (!active) return false
    const tag = active.tagName?.toUpperCase()
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable
  }

  const onKeydown = (e: KeyboardEvent) => {
    const container = dictContainerRef!
    if (isCardVisible() && !isEditingContext()) {
      if (!e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        if (e.key === 'Escape') {
          hidePopupDelay(0)
          e.preventDefault()
          return
        }
        if (isEditableTarget(e)) return

        let handled = false
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          const selector = getDictAdapter().sectionSelector
          if (selector) {
            const sections = container.querySelectorAll(selector) as NodeListOf<HTMLElement>
            if (sections.length > 0) {
              const rootMargin = 30
              const prevScrollTop = container.scrollTop
              const firstInViewportIndex = Array.from(sections).findIndex(s => {
                return s.offsetTop > container.scrollTop
              })
              if (e.key === 'ArrowUp' && firstInViewportIndex > 0) {
                container.scrollTop = sections[firstInViewportIndex - 1].offsetTop - rootMargin
                handled = container.scrollTop !== prevScrollTop
              }
              if (e.key === 'ArrowDown' && firstInViewportIndex < sections.length - 1) {
                container.scrollTop = sections[firstInViewportIndex + 1].offsetTop - rootMargin
                handled = container.scrollTop !== prevScrollTop
              }
            }
          }
        }
        const totalTabs = tabCount() + (wordContexts().length > 0 ? 1 : 0)
        const cardHasFocus = Boolean(
          document.activeElement?.tagName === 'WH-CARD' || getCardNode()?.contains(document.activeElement)
        )
        const canSwitchTab =
          totalTabs > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || (e.key === 'Tab' && cardHasFocus))
        if (canSwitchTab) {
          const maxIndex = wordContexts().length > 0 ? tabCount() : tabCount() - 1
          if (e.key === 'ArrowLeft') {
            setTabIndex(tabIndex() > 0 ? tabIndex() - 1 : maxIndex)
          }
          if (e.key === 'ArrowRight' || e.key === 'Tab') {
            setTabIndex(tabIndex() < maxIndex ? tabIndex() + 1 : 0)
          }
          handled = true
        }
        if (e.key === 'a' && isWordKnownAble(curWord())) {
          onKnown(e)
          handled = true
        }
        if (e.key === 's' && !zenMode() && !inWordContexts() && dictHistory().length <= 1) {
          onAddContext(e)
          handled = true
        }
        if (handled) {
          e.preventDefault()
        }
      }
    }
  }

  document.addEventListener('keydown', onKeydown)

  onCleanup(() => {
    chrome.storage.onChanged.removeListener(onStorageChanged)
    chrome.runtime.onMessage.removeListener(onRuntimeMessage)
    document.removeEventListener('keydown', onKeydown)
    unbindEvents()
  })

  // auto switch to first tab when context tab is selected and no contexts
  createEffect((prev?: number) => {
    const contexts = wordContexts()
    if (contexts.length === 0 && tabIndex() === tabCount() && prev === tabCount()) {
      setTabIndex(0)
    }
    return tabIndex()
  })

  const externalLink = () => {
    if (tabIndex() == tabCount()) return null
    return getDictAdapter().getPageUrl(curWord())
  }

  return (
    <div class="word_card" onclick={onCardClick} ondblclick={onCardDoubleClick} inert>
      <div class="toolbar">
        <div>
          <button disabled={!isWordKnownAble(curWord())} onclick={onKnown} title="known">
            <img src={chrome.runtime.getURL('icons/checked.png')} alt="ok" />
          </button>
          <button onclick={onAddContext} disabled={inWordContexts() || dictHistory().length > 1} title="save context">
            <img
              src={chrome.runtime.getURL(inWordContexts() ? 'icons/filled-star.png' : 'icons/star.png')}
              alt="save"
            />
          </button>
        </div>
        <div>
          <a target={externalLink() ? '_blank' : '_self'} href={externalLink() || 'javascript:void(0)'}>
            {curWord()}
          </a>
        </div>
        <div>
          <a
            href={`https://filmot.com/search/${curWord()}/1?excludeCategory=8,35,46,9,2,6,19,30,14,12,0,7,39,32&lang=en&searchManualSubs=1&country=217&sortField=likecount&sortOrder=desc&gridView=1`}
            title="search videos"
            target="_blank"
          >
            <img src={chrome.runtime.getURL('icons/cinema.png')} alt="search videos" />
          </a>
          <button class="history_back" disabled={dictHistory().length < 2} title="back">
            <img src={chrome.runtime.getURL('icons/undo.png')} alt="back" />
          </button>
        </div>
      </div>
      <div class="tabs">
        <div>
          <For each={availableDicts()}>
            {(dictName, i) => (
              <button onclick={() => setTabIndex(i)} classList={{ selected: tabIndex() === i() }}>
                {dictName}
              </button>
            )}
          </For>
          <button
            onclick={() => setTabIndex(tabCount())}
            classList={{ selected: tabIndex() === tabCount(), hidden: !wordContexts().length }}
          >
            Contexts
          </button>
        </div>
      </div>
      <div class="dict_container" ref={dictContainerRef} onWheel={onWheel} onscroll={onScroll}>
        <Show when={curWord()}>
          <Switch fallback={null}>
            <Match when={tabIndex() === tabCount()}>
              <ContextList contexts={wordContexts()}></ContextList>
            </Match>
            <For each={availableDicts()}>
              {(dictName, i) => (
                <Match when={tabIndex() === i()}>
                  <Dict
                    word={curWord()}
                    contextText={curContextText()}
                    dictAdapter={getDictAdapter()}
                    onSettle={() => onDictSettle(i())}
                  />
                </Match>
              )}
            </For>
          </Switch>
        </Show>
      </div>
      <style>{cardStyles}</style>
      <style>{getDictAdapter().style}</style>
    </div>
  )
})

export function ZenMode() {
  const setCardDisabledStatus = (e: InputEvent) => {
    setCardDisabledInZenMode((e.target as HTMLInputElement).checked)
  }

  const _toggleZenMode = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && zenMode() && !isCardVisible()) {
      toggleZenMode()
    }
  }

  document.addEventListener('keydown', _toggleZenMode)
  onCleanup(() => {
    document.removeEventListener('keydown', _toggleZenMode)
  })

  const onWordClick = (e: MouseEvent) => {
    const node = e.target as HTMLElement
    if (e.metaKey || e.ctrlKey) {
      const word = node.dataset.word!
      if (zenExcludeWords().includes(word)) {
        setZenExcludeWords(zenExcludeWords().filter(w => w !== word))
      } else {
        setZenExcludeWords([...zenExcludeWords(), word])
      }
    }
  }

  const onSetAllKnown = () => {
    confirm('Are you sure you want to mark all unknown words on this page as known?') && markAsAllKnown()
  }

  const onUnselectAll = () => {
    if (zenExcludeWords().length > 0) {
      setZenExcludeWords([])
    } else {
      setZenExcludeWords([...zenModeWords()])
    }
  }

  return (
    <Show when={zenMode()}>
      <div class={classes.zen_mode}>
        <div class="zen_close_btn" title="close" onclick={toggleZenMode}>
          <img src={chrome.runtime.getURL('icons/cancel.png')} width="30" height="30" alt="delete" />
        </div>
        <pre>
          <p>
            Note: use <kbd>⌘</kbd> + <kbd>Click</kbd> to unselect word
          </p>
        </pre>
        <div class="zen_buttons">
          <button onclick={onUnselectAll} title="Unselect All">
            <img src={chrome.runtime.getURL('icons/unselect.png')} width="20" height="20" alt="Unselect all words" />
            Unselect All
          </button>
          <button onclick={onSetAllKnown} title="Set all words as known">
            <img src={chrome.runtime.getURL('icons/checked.png')} width="20" height="20" alt="Set all words as known" />
            Set all words as known
          </button>
          <label>
            <input type="checkbox" oninput={setCardDisabledStatus} checked={cardDisabledInZenMode()} />
            disable card popup
          </label>
        </div>
        <div class="zen_words">
          <For each={zenModeWords()}>
            {(word: string) => {
              return (
                <span
                  classList={{ [classes.excluded]: zenExcludeWords().includes(word) }}
                  onclick={onWordClick}
                  data-word={word}
                >
                  {word}
                </span>
              )
            }}
          </For>
        </div>
      </div>
    </Show>
  )
}

function ContextList(props: { contexts: WordContext[] }) {
  const allTensionWords = () => getWordAllTenses(curWord()).reverse()
  const [editingContext, setEditingContext] = createSignal<WordContext | null>(null)
  const [prevText, setPrevText] = createSignal<string>('')
  let editRef: HTMLPreElement | undefined

  function enterEditMode(context: WordContext) {
    setIsEditingContext(true)
    setEditingContext(context)
    setPrevText(context.text)

    // Set cursor position at the end of edit area
    setTimeout(() => {
      if (editRef) {
        const range = document.createRange()
        const selection = window.getSelection()
        range.selectNodeContents(editRef)
        range.collapse(false) // Collapse to the end
        selection?.removeAllRanges()
        selection?.addRange(range)
        editRef.focus()
      }
    }, 0)
  }

  function exitEditMode() {
    setIsEditingContext(false)
    setEditingContext(null)
    setPrevText('')
  }

  function updateContextText() {
    const currentContext = editingContext()

    if (!editRef || !currentContext) {
      exitEditMode()
      return
    }
    currentContext.text = (editRef.innerText ?? '').trim()
  }

  function saveContext() {
    const currentContext = editingContext()

    if (!currentContext) {
      exitEditMode()
      return
    }

    updateContextText()
    editContext(currentContext, prevText())
    exitEditMode()
  }

  const stopPropagation = (e: KeyboardEvent) => {
    e.stopPropagation()
  }

  return (
    <Show
      when={props.contexts.length > 0}
      fallback={
        <div class="no-contexts">
          <img src={chrome.runtime.getURL('icons/robot.png')} alt="no contexts" />
          no contexts
        </div>
      }
    >
      <div class="contexts">
        <For each={[...props.contexts].reverse()}>
          {(context: WordContext) => {
            const highlightedContext = safeEmphasizeWordInText(context.text, allTensionWords().join('|'))
            let link =
              context.url + '#:~:text=' + encodeURIComponent(context.text?.replace(/[\n\r]+|[\s]{2,}/g, ' ').trim())
            link = link.replaceAll('-', '%2D')
            return (
              <div>
                <Show when={editingContext() === context}>
                  <pre
                    ref={editRef}
                    onblur={() => saveContext()}
                    oninput={() => updateContextText()}
                    // @ts-ignore
                    on:keydown={stopPropagation}
                    on:keyup={stopPropagation}
                    contenteditable
                  >
                    {context.text}
                  </pre>
                </Show>
                <Show when={editingContext() !== context}>
                  <pre innerHTML={highlightedContext} ondblclick={() => enterEditMode(context)}></pre>
                </Show>
                <p>
                  <img src={context.favicon || getFaviconByDomain(context.url)} alt="favicon" />
                  <a href={link} target="_blank">
                    {context.title}
                  </a>
                </p>
                <div class="buttons">
                  <button title="edit context" onClick={() => enterEditMode(context)}>
                    <img src={chrome.runtime.getURL('icons/edit.png')} alt="edit" />
                  </button>
                  <button title="delete context" onClick={() => deleteContext(context)}>
                    <img src={chrome.runtime.getURL('icons/cancel.png')} alt="delete" />
                  </button>
                </div>
              </div>
            )
          }}
        </For>
      </div>
    </Show>
  )
}

function getCardNode() {
  const root = document.querySelector('wh-card')?.shadowRoot
  return root?.querySelector('.' + classes.card) as HTMLElement
}

const isCardVisible = () => {
  return !!getCardNode()?.classList.contains('card_visible')
}

const playAudio = (node: HTMLElement, e?: MouseEvent) => {
  const audioSrc = node?.getAttribute('data-src-mp3') || node?.parentElement?.getAttribute('data-src-mp3')
  if (audioSrc) {
    sendMessage(Messages.play_audio, { audio: audioSrc }, 'background')
    e && e.stopImmediatePropagation()
    node?.classList.add('active')
    setTimeout(() => {
      node?.classList.remove('active')
    }, 1000)
    return false
  }
}

const runAutoPronounce = () => {
  if (isCardVisible() && settings().autoPronounce) {
    // play american english audio first
    let ameNode = getCardNode().querySelector('.amefile[data-src-mp3]')
    if (ameNode) {
      playAudio(ameNode as HTMLElement)
    } else {
      playAudio(getCardNode().querySelector('[data-src-mp3]') as HTMLElement)
    }
  }
}

function hidePopupDelay(ms: number) {
  clearTimerHideRef()
  const hideNow = () => {
    const cardNode = getCardNode()
    if (!cardNode) return
    cardNode.classList.remove('card_visible')
    cardNode.inert = true
    setDictHistory([])
  }
  if (ms <= 0) {
    hideNow()
    return
  }
  timerHideRef = window.setTimeout(hideNow, ms)
}

function clearTimerShowRef() {
  if (timerShowRef) {
    clearTimeout(timerShowRef)
    timerShowRef = 0
  }
}

function clearTimerHideRef() {
  if (timerHideRef) {
    clearTimeout(timerHideRef)
    timerHideRef = 0
  }
}

function toggleZenMode() {
  if (!zenMode() && (!siteEnabled || !isHighlightEnabled())) return
  if (!zenMode()) {
    const words = [...unknownHL.values(), ...contextHL.values()].map(range => getRangeWord(range))
    batch(() => {
      setZenModeWords([...new Set(words)])
      setZenExcludeWords([])
    })
  }
  setZenMode(!zenMode())
}

// this function expose to be called in popup page
window.__toggleZenMode = toggleZenMode

function showPopup(wordChanged = false) {
  if (!siteEnabled || !isHighlightEnabled()) return false
  const wasVisible = isCardVisible()
  if (wasVisible && !wordChanged) return false
  const dictTabs = () => settings()['dictTabs']
  const availableDicts = () => settings().dictOrder.filter(key => dictTabs()[key as AdapterKey]) as AdapterKey[]
  const tabCount = () => availableDicts().length
  const cardNode = getCardNode()
  if (!cardNode) return false
  if (wordContexts().length > 0) {
    setTabIndex(tabCount())
    // use chrome.tts to pronounce the word in context
    requestIdleCallback(() => {
      sendMessage(Messages.play_audio, { audio: null, word: curWord() }, 'background')
    })
  } else if (tabIndex() === tabCount()) {
    setTabIndex(0)
  }
  if (wasVisible) return false
  cardNode.classList.add('card_visible')
  cardNode.inert = false
  runAutoPronounce()
}

function openWordCard(word: string, range: Range, immediate = false) {
  if (!siteEnabled || !isHighlightEnabled()) return
  const wordChanged = word !== curWord()
  rangeRect = range.getBoundingClientRect()
  adjustCardPosition(rangeRect)
  batch(() => {
    setCurWord(word)
    setCurContextText(getWordContext(range))
    setWordContexts(getWordContexts(word))
    setDictHistory([word])
  })

  clearTimerHideRef()
  clearTimerShowRef()
  if (immediate) {
    showPopup(wordChanged)
  } else {
    timerShowRef = window.setTimeout(() => {
      showPopup(wordChanged)
    }, 200)
  }
}

function adjustCardPosition(rect: DOMRect, onlyOutsideViewport = false) {
  const cardNode = getCardNode()
  const { x: x, y: y, width: m_width, height: m_height } = rect
  const { x: c_x, y: c_y, width: c_width, height: c_height } = cardNode.getBoundingClientRect()

  const MARGIN_X = 1

  let left = x + m_width + MARGIN_X
  let top = y - 20
  let viewportWidth = window.innerWidth

  // handle iframe overflow
  try {
    if (parent !== self) {
      if (self.top?.innerWidth! < viewportWidth) {
        viewportWidth = self.top?.innerWidth ?? viewportWidth
        parent.document.querySelectorAll('iframe').forEach(iframe => {
          if (iframe.contentWindow === self) {
            const iframeRect = iframe.getBoundingClientRect()
            viewportWidth = viewportWidth - iframeRect.left
          }
        })
      }
    }
  } catch (e) {
    // do nothing
  }

  // if overflow right viewport
  if (left + c_width > viewportWidth) {
    if (x > c_width) {
      left = x - c_width - MARGIN_X
    } else {
      left = viewportWidth - c_width - 30
      top = y + m_height + MARGIN_X
    }
  }
  // if overflow top viewport
  if (top < 0) {
    top = MARGIN_X
  }

  if (top + c_height > window.innerHeight) {
    top = window.innerHeight - c_height - MARGIN_X - 10
  }

  if (!onlyOutsideViewport || c_y < 0 || c_y + c_height > window.innerHeight) {
    // cardNode.style.top = `${top}px`
    cardNode.style.transform = `translate(${left}px, ${top}px)`
  }

  if (!onlyOutsideViewport || c_x < 0 || c_x + c_width > viewportWidth) {
    cardNode.style.transform = `translate(${left}px, ${top}px)`
  }
}

let toQuickMarkWord: string
let holdKey: string | null = null

function onMouseMove(e: MouseEvent, silent = false) {
  if (!silent && zenMode() && cardDisabledInZenMode()) {
    return false
  }

  const target = e.target as HTMLElement
  const isInsideCard = isCardVisible() && (target.tagName === 'WH-CARD' || getCardNode().contains(target))

  if (isInsideCard) {
    clearTimerHideRef()
  } else {
    const range = getRangeAtPoint(e)
    if (range) {
      const word = range.toString().trim().toLowerCase()

      // for quick mark as known, don't show card
      if (!isCardVisible() && silent) {
        toQuickMarkWord = word
        return false
      }

      if (inDirecting) {
        inDirecting = false
        return false
      }

      openWordCard(word, range, false)
    } else {
      timerShowRef && clearTimeout(timerShowRef)
      isCardVisible() && hidePopupDelay(settings().mouseHideDelay ?? 500)
    }
  }
}

function onMouseClick(e: MouseEvent) {
  const target = e.target as HTMLElement
  if (isCardVisible() && !getCardNode().contains(target)) {
    hidePopupDelay(0)
  }
}

function onDoubleClick(e: MouseEvent) {
  if (!e.altKey) return

  const target = e.target instanceof HTMLElement ? e.target : null
  if (!target || target.tagName === 'WH-CARD' || getCardNode()?.contains(target)) {
    return
  }

  const resolved = resolveDoubleClickWordRange(e)
  if (!resolved) return

  if (!markAsUnknown(resolved.word)) return

  e.preventDefault()
  const displayRange = getRangeAtPoint(e) ?? resolved.range
  openWordCard(resolved.word, displayRange, true)
}

function onAuxclick(e: MouseEvent) {
  if (holdKey === 'z' && toQuickMarkWord) {
    e.preventDefault()
    e.stopImmediatePropagation()
    e.preventDefault()
    markAsKnown(toQuickMarkWord)
    setCurWord('')
    hidePopupDelay(0)
    explode(e.pageX, e.pageY)
    toQuickMarkWord = ''
    return false
  }
}

let waitMouseKeyTask: Function | null

function preMouseMove(e: MouseEvent) {
  waitMouseKeyTask = null
  toQuickMarkWord = ''

  const mouseKey = settings().mouseKey
  if (mouseKey !== 'NONE' && !e[mouseKey]) {
    waitMouseKeyTask = () => {
      onMouseMove(e)
    }
  } else {
    onMouseMove(e, holdKey === 'z')
  }
}

function onKeyDown(e: KeyboardEvent) {
  holdKey = e.key
  if (e[settings().mouseKey]) {
    waitMouseKeyTask && waitMouseKeyTask()
  }
}

function onKeyUp(e: KeyboardEvent) {
  holdKey = null
  if (e[settings().mouseKey]) {
    waitMouseKeyTask = null
  }
}

let isEventsBound = false

function bindEvents() {
  if (isEventsBound) return
  isEventsBound = true
  document.addEventListener('mousemove', preMouseMove)
  document.addEventListener('keydown', onKeyDown)
  document.addEventListener('keyup', onKeyUp)
  // hide popup when click outside card
  document.addEventListener('click', onMouseClick)
  document.addEventListener('dblclick', onDoubleClick)
  document.addEventListener('auxclick', onAuxclick)
}

function unbindEvents() {
  if (!isEventsBound) return
  isEventsBound = false
  document.removeEventListener('mousemove', preMouseMove)
  document.removeEventListener('keydown', onKeyDown)
  document.removeEventListener('keyup', onKeyUp)
  document.removeEventListener('click', onMouseClick)
  document.removeEventListener('dblclick', onDoubleClick)
  document.removeEventListener('auxclick', onAuxclick)
}
