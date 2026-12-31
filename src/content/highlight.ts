import {
  invalidTags,
  Messages,
  WordContext,
  ContextMap,
  WordMap,
  WordInfoMap,
  wordRegex,
  StorageKey,
  cnRegex
} from '../constant'
import { createSignal } from 'solid-js'
import { getDocumentTitle, getFaviconUrl, settings, getSelectedDicts, getAllKnownSync } from '../lib'
import { sendMessage } from 'webext-bridge/content-script'
import { preloadQueue, setPreloadQueue, resetPreloadQueue } from '../lib/preload'
import { debounce } from '../lib/utils'

export const unknownHL = new Highlight()
export const contextHL = new Highlight()
CSS.highlights.set('wh-unknown', unknownHL)
CSS.highlights.set('wh-context', contextHL)

let wordsKnown: WordMap = {}
let fullDict: WordInfoMap = {}
let dict: WordInfoMap = {}
let originToFormsMap = new Map<string, string[]>()
let contexts: ContextMap = {}
let highlightContainerMap = new WeakMap<Node, Set<Range>>()
let highlightContainerMapKeys = new Set<Node>()
let domObserver: MutationObserver | null = null
let bgMessageListener: ((msg: any) => void) | null = null
let isEnabled = false
let lifecycleGeneration = 0
let renderGeneration = 0
let activeInitPromise: Promise<boolean> | null = null
let resizeListener: (() => void) | null = null

export const [zenExcludeWords, setZenExcludeWords] = createSignal<string[]>([])
export const [wordContexts, setWordContexts] = createSignal<WordContext[]>([])

export function getRangeWord(range: AbstractRange) {
  return range.toString().toLowerCase()
}

function isOriginFormSame(word1: string, word2: string) {
  return word1 === word2 || getOriginForm(word1) === getOriginForm(word2)
}

export type WordRangeTarget = {
  word: string
  range: Range
}

export function markAsKnown(word: string) {
  if (!wordRegex.test(word)) return

  const originFormWord = getOriginForm(word)
  wordsKnown[originFormWord] = 'o'
  sendMessage(Messages.set_known, { word: originFormWord }, 'background')
}

export function markAsUnknown(word: string): boolean {
  const normalized = word.trim().toLowerCase()
  if (!wordRegex.test(normalized) || !(normalized in fullDict)) return false

  const originFormWord = getOriginForm(normalized)
  if (originFormWord in wordsKnown) {
    _makeAsUnknown(originFormWord)
    sendMessage(Messages.set_unknown, { word: originFormWord }, 'background')
  }
  return true
}

function _makeAsKnown(word: string) {
  transAppearCache.delete(word)
  transObjects = transObjects.filter(obj => {
    if (obj.word === word) {
      obj.range.detach()
      return false
    }
    return true
  })
  ;[unknownHL, contextHL].forEach(hl => {
    hl.forEach(range => {
      const rangeWord = getRangeWord(range)
      if (isOriginFormSame(rangeWord, word)) {
        hl.delete(range)
        if (settings().showCnTrans) {
          const transNode = range.endContainer.nextSibling as HTMLElement
          if (transNode?.nodeName === 'W-MARK-T' && transNode.dataset.word === word) {
            transNode.remove()
          }
        }
        detachRange(range as Range)
      }
    })
  })
}

function _makeAsUnknown(word: string) {
  delete wordsKnown[word]
  transAppearCache.delete(word)
  highlight(document.body, word)
}

export function addContext(word: string, text: string) {
  if (!wordRegex.test(word)) return
  const originFormWord = getOriginForm(word)
  let url = location.href
  if (url.startsWith('https://www.youtube.com/watch')) {
    const videoPlayer = document.querySelector('.video-stream.html5-main-video') as HTMLVideoElement
    if (videoPlayer) {
      const time = Math.floor(videoPlayer.currentTime)
      const _url = new URL(url)
      _url.searchParams.set('t', time.toString())
      url = _url.toString()
    }
  }

  const context: WordContext = {
    url,
    title: getDocumentTitle(),
    text: text,
    word: originFormWord,
    timestamp: Date.now(),
    favicon: getFaviconUrl()
  }
  sendMessage(Messages.add_context, { word: originFormWord, context }, 'background')
}

function _addOrUpdateContext(context: WordContext, isAdd: boolean, oldText?: string) {
  const word = context.word
  const existingList = contexts[word] ?? []
  const index = existingList.findIndex(c => {
    if (context.id && c.id && c.id === context.id) return true
    if (!isAdd && oldText !== undefined && c.text === oldText) return true
    return c.text === context.text
  })

  if (isAdd) {
    if (index === -1) {
      contexts[word] = [...existingList, context]
    }
  } else if (index > -1) {
    const updated = [...existingList]
    updated.splice(index, 1, context)
    contexts[word] = updated
  }

  setWordContexts([...(contexts[word] ?? [])])
  unknownHL.forEach(range => {
    const rangeWord = getRangeWord(range)
    if (isOriginFormSame(rangeWord, word)) {
      unknownHL.delete(range)
      contextHL.add(range)
    }
  })
}

export function editContext(context: WordContext, oldText: string) {
  sendMessage(Messages.edit_context, { word: context.word, context, oldText }, 'background')
}

export function deleteContext(context: WordContext) {
  sendMessage(Messages.delete_context, { word: context.word, context }, 'background')
}

function _deleteContext(context: WordContext) {
  const word = getOriginForm(context.word)
  const existingList = contexts[word] ?? []
  const index = existingList.findIndex(c => (context.id && c.id === context.id) || c.text === context.text)
  if (index > -1) {
    const updated = [...existingList]
    updated.splice(index, 1)
    contexts[word] = updated

    setWordContexts([...contexts[word]])
    if (contexts[word].length === 0) {
      contextHL.forEach(range => {
        const rangeWord = getRangeWord(range)
        if (isOriginFormSame(rangeWord, word)) {
          contextHL.delete(range)
          unknownHL.add(range)
        }
      })
    }
  }
}

export function markAsAllKnown() {
  const words = [...unknownHL.values(), ...contextHL.values()]
    .map(getRangeWord)
    .filter(word => wordRegex.test(word) && !zenExcludeWords().includes(word))
    .map(word => getOriginForm(word))
  sendMessage(Messages.set_all_known, { words }, 'background')
}

function _makeAsAllKnown(words: string[]) {
  words.forEach(_makeAsKnown)
}

function detachRange(range: Range) {
  highlightContainerMap.get(range.startContainer.parentNode!)?.delete(range)
  range.detach()
}

function getTextNodes(node: Node): Text[] {
  const textNodes = []
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)

  while (walker.nextNode()) {
    !invalidTags.includes(walker.currentNode.parentElement?.tagName ?? '') && textNodes.push(walker.currentNode as Text)
  }

  return textNodes
}

let pausedWords: string[] = []
function autoPauseForYoutubeSubTitle(node: HTMLElement | null, toHighlightWords: string[]) {
  if (!location.host.endsWith('youtube.com') || !settings().autoPauseYoutubeVideo) return
  if (node?.classList.contains('ytp-caption-segment')) {
    const video = document.querySelector('video')
    if (!video?.paused) {
      let shouldPause = false
      for (const word of toHighlightWords) {
        if (!pausedWords.includes(word)) {
          pausedWords.push(word)
          shouldPause = true
        }
      }
      if (shouldPause) {
        video?.pause()
      }
    }
  }
}

export function getRangeAtPoint(e: MouseEvent) {
  const element = e.target as HTMLElement

  const rangeAtPoint = Array.from(highlightContainerMap.get(element) ?? []).find(range => {
    const rect = range.getBoundingClientRect()
    return (
      rect && rect.left <= e.clientX && rect.right >= e.clientX && rect.top <= e.clientY && rect.bottom >= e.clientY
    )
  })
  return rangeAtPoint ?? null
}

export function resolveDoubleClickWordRange(e: MouseEvent): WordRangeTarget | null {
  const target = e.target instanceof HTMLElement ? e.target : null
  if (!target || invalidTags.includes(target.tagName.toUpperCase()) || target.isContentEditable) {
    return null
  }

  const selection = window.getSelection()
  if (selection && selection.rangeCount > 0) {
    const rawRange = selection.getRangeAt(0)
    const rawText = rawRange.toString()
    const trimmed = rawText.trim()
    if (wordRegex.test(trimmed)) {
      const range = rawRange.cloneRange()
      if (rawRange.startContainer === rawRange.endContainer && rawRange.startContainer instanceof Text) {
        const leadingSpaces = rawText.length - rawText.trimStart().length
        const trailingSpaces = rawText.length - rawText.trimEnd().length
        range.setStart(rawRange.startContainer, rawRange.startOffset + leadingSpaces)
        range.setEnd(rawRange.endContainer, rawRange.endOffset - trailingSpaces)
      }
      if (range.startContainer instanceof Text && !isTextNodeValid(range.startContainer)) {
        return null
      }
      return { word: trimmed.toLowerCase(), range }
    }
  }

  const caretRange = document.caretRangeFromPoint?.(e.clientX, e.clientY)
  if (caretRange && caretRange.startContainer instanceof Text) {
    const textNode = caretRange.startContainer
    if (!isTextNodeValid(textNode)) return null

    const text = textNode.nodeValue ?? ''
    const offset = caretRange.startOffset
    for (const segment of segmenterEn.segment(text)) {
      const endOffset = segment.index + segment.segment.length
      if (segment.isWordLike && segment.index <= offset && offset <= endOffset && wordRegex.test(segment.segment)) {
        const range = new Range()
        range.setStart(textNode, segment.index)
        range.setEnd(textNode, endOffset)
        return { word: segment.segment.toLowerCase(), range }
      }
    }
  }

  return null
}

type TransObject = {
  range: Range
  pNode: Element
  trans: string
  word: string
  rawWord: string
  inserted?: boolean
}

let transObjects: TransObject[] = []
const transAppearCache = new Set<string>()
const transNodeMap = new Map<string, Set<HTMLElement>>()

function trackTransNode(word: string, node: HTMLElement) {
  let set = transNodeMap.get(word)
  if (!set) {
    set = new Set()
    transNodeMap.set(word, set)
  }
  set.add(node)
}

function pruneDisconnectedTransNodes() {
  for (const [word, nodes] of Array.from(transNodeMap.entries())) {
    for (const node of Array.from(nodes)) {
      if (!node.isConnected) {
        nodes.delete(node)
      }
    }
    if (nodes.size === 0) {
      transNodeMap.delete(word)
      transAppearCache.delete(word)
    }
  }
}

function hasAdjacentTransNode(textNode: Text, offset: number): boolean {
  return offset === textNode.data.length && textNode.nextSibling?.nodeName === 'W-MARK-T'
}

function getValidTransInsertionTarget(range: Range, rawWord: string): { textNode: Text; offset: number } | null {
  const container = range.startContainer
  if (!(container instanceof Text) || !container.isConnected) return null
  if (range.endContainer !== container || !range.collapsed) return null

  const offset = range.startOffset
  if (offset < rawWord.length || offset > container.data.length) return null

  const start = offset - rawWord.length
  if (container.data.slice(start, offset).toLowerCase() !== rawWord) return null
  if (start > 0 && wordRegex.test(container.data[start - 1])) return null
  if (offset < container.data.length && wordRegex.test(container.data[offset])) return null

  return { textNode: container, offset }
}

function clearTextNodeHighlights(textNode: Text) {
  transObjects = transObjects.filter(obj => {
    if (obj.range.startContainer === textNode || !obj.range.startContainer.isConnected) {
      obj.range.detach()
      return false
    }
    return true
  })

  const pNode = textNode.parentElement
  if (!pNode) return

  const ranges = highlightContainerMap.get(pNode)
  if (!ranges) return

  for (const range of Array.from(ranges)) {
    if (range.startContainer === textNode || range.endContainer === textNode || !range.startContainer.isConnected) {
      unknownHL.delete(range)
      contextHL.delete(range)
      ranges.delete(range)
      range.detach()
    }
  }
  if (ranges.size === 0) {
    highlightContainerMap.delete(pNode)
    highlightContainerMapKeys.delete(pNode)
  }
}

function cleanupDisconnectedHighlights() {
  const removedWords = new Set<string>()
  for (const node of Array.from(highlightContainerMapKeys)) {
    const ranges = highlightContainerMap.get(node)
    if (!node.isConnected) {
      ranges?.forEach(r => {
        const w = getRangeWord(r)
        if (w) removedWords.add(w)
        unknownHL.delete(r)
        contextHL.delete(r)
        r.detach()
      })
      highlightContainerMap.delete(node)
      highlightContainerMapKeys.delete(node)
      if (node instanceof Element) {
        intersectionObserver.unobserve(node)
      }
      continue
    }

    if (ranges) {
      for (const r of Array.from(ranges)) {
        if (!r.startContainer.isConnected || !r.endContainer.isConnected || r.collapsed) {
          unknownHL.delete(r)
          contextHL.delete(r)
          ranges.delete(r)
          r.detach()
        }
      }
      if (ranges.size === 0) {
        highlightContainerMap.delete(node)
        highlightContainerMapKeys.delete(node)
        if (node instanceof Element) {
          intersectionObserver.unobserve(node)
        }
      }
    }
  }

  if (removedWords.size > 0 && settings().preload) {
    setPreloadQueue(preloadQueue().difference?.(removedWords) ?? new Set())
  }

  transObjects = transObjects.filter(obj => {
    if (!obj.range.startContainer.isConnected) {
      obj.range.detach()
      return false
    }
    return true
  })

  pruneDisconnectedTransNodes()
}

function getVerticalRootMarginPx() {
  const halfViewport = typeof window !== 'undefined' ? Math.max(100, Math.round(window.innerHeight * 0.5)) : 400
  return `${halfViewport}px 0px ${halfViewport}px 0px`
}

function createIntersectionObserver() {
  return new IntersectionObserver(
    entries => {
      if (!isEnabled) return
      entries.forEach(entry => {
        const el = entry.target as HTMLElement

        if (entry.isIntersecting || entry.intersectionRatio > 0) {
          transObjects.forEach(obj => {
            const { range, pNode, trans, word, rawWord } = obj
            if (obj.inserted) return

            if (!range.startContainer.isConnected) {
              range.detach()
              obj.inserted = true
              return
            }

            if (pNode !== el) return

            if (transAppearCache.has(word)) {
              range.detach()
              obj.inserted = true
              return
            }

            const target = getValidTransInsertionTarget(range, rawWord)
            if (!target || hasAdjacentTransNode(target.textNode, target.offset)) {
              range.detach()
              obj.inserted = true
              return
            }

            transAppearCache.add(word)
            const transNode = document.createElement('w-mark-t')
            transNode.textContent = `(${cnRegex.exec(trans)?.[0] ?? trans})`
            transNode.dataset.trans = `(${trans})`
            transNode.dataset.word = word
            range.insertNode(transNode)
            trackTransNode(word, transNode)
            range.detach()
            obj.inserted = true
          })
          transObjects = transObjects.filter(obj => !obj.inserted)

          if (settings().preload) {
            for (const node of highlightContainerMapKeys.values()) {
              if (el == node) {
                el._intersected = true
                const ranges = highlightContainerMap.get(node) ?? new Set()
                const words = new Set([...ranges].map(getRangeWord))
                setPreloadQueue(new Set([...preloadQueue(), ...words]))
              }
            }
          }
        } else {
          if (settings().preload) {
            for (const node of highlightContainerMapKeys.values()) {
              if (el == node && el._intersected) {
                el._intersected = false
                const ranges = highlightContainerMap.get(node) ?? new Set()
                const words = new Set([...ranges].map(getRangeWord))
                setPreloadQueue(preloadQueue().difference?.(words))
              }
            }
          }
        }
      })
    },
    { rootMargin: getVerticalRootMarginPx(), threshold: 0 }
  )
}

let intersectionObserver = createIntersectionObserver()

function rebuildIntersectionObserver() {
  if (!isEnabled) return
  intersectionObserver.disconnect()
  intersectionObserver = createIntersectionObserver()
  for (const node of highlightContainerMapKeys) {
    if (node instanceof Element && node.isConnected) {
      intersectionObserver.observe(node)
    }
  }
}

function hasExistingHighlight(pNode: Element, node: CharacterData, startOffset: number, endOffset: number): boolean {
  const ranges = highlightContainerMap.get(pNode)
  if (!ranges) return false
  for (const range of ranges) {
    if (range.startContainer === node && range.startOffset === startOffset && range.endOffset === endOffset) {
      return true
    }
  }
  return false
}

const segmenterEn = new Intl.Segmenter('en-US', { granularity: 'word' })
function highlightTextNode(node: CharacterData, dict: WordInfoMap, wordsKnown: WordMap, word?: string) {
  if (node.parentElement?.tagName === 'W-MARK-T') return
  const text = node.nodeValue || ''
  if (!text.trim()) return

  let toHighlightWords = []
  const segments = segmenterEn.segment(text)

  let pNode = node.parentElement!
  const showTrans = settings().showCnTrans

  for (const segment of segments) {
    const w = segment.segment.toLowerCase()
    if (segment.isWordLike && w in dict) {
      const originFormWord = getOriginForm(w)
      if (!(originFormWord in wordsKnown)) {
        if (word && word !== originFormWord) continue
        const endOffset = segment.index + w.length
        if (hasExistingHighlight(pNode, node, segment.index, endOffset)) continue

        const range = new Range()
        range.setStart(node, segment.index)
        range.setEnd(node, endOffset)

        let pushedTrans = false
        const trans = showTrans && fullDict[originFormWord]?.t
        if (trans && !transAppearCache.has(originFormWord)) {
          const alreadyAnnotated = node instanceof Text && hasAdjacentTransNode(node, endOffset)
          if (!alreadyAnnotated && !pNode.isContentEditable && !pNode.parentElement?.isContentEditable) {
            const newRange = new Range()
            newRange.setStart(node, endOffset)
            newRange.collapse(false)

            transObjects.push({
              range: newRange,
              pNode: pNode,
              word: originFormWord,
              rawWord: w,
              trans
            })
            pushedTrans = true
          }
        }

        let sameContainerRanges = highlightContainerMap.get(pNode) ?? new Set()
        highlightContainerMap.set(pNode, sameContainerRanges.add(range))
        highlightContainerMapKeys.add(pNode)
        if (pushedTrans) {
          intersectionObserver.unobserve(pNode)
        }
        intersectionObserver.observe(pNode)

        const contextLength = getWordContexts(w)?.length ?? 0
        if (contextLength > 0) {
          contextHL.add(range)
        } else {
          unknownHL.add(range)
        }

        toHighlightWords.push(w)
      }
    }
  }

  if (toHighlightWords.length > 0) {
    autoPauseForYoutubeSubTitle(node.parentElement, toHighlightWords)
  }
}

function isTextNodeValid(textNode: Text) {
  return !invalidTags.includes(textNode.parentNode?.nodeName?.toUpperCase() ?? '')
}

function highlight(node: Node, word?: string) {
  const textNodes = getTextNodes(node)
  for (const node of textNodes) {
    highlightTextNode(node, dict, wordsKnown, word)
  }
}

async function waitForDictPrepare(): Promise<WordMap> {
  return new Promise(resolve => {
    const listener = (changes: { [key: string]: chrome.storage.StorageChange }, namespace: string) => {
      if (namespace === 'local' && changes['dict']) {
        chrome.storage.onChanged.removeListener(listener)
        resolve(changes['dict'].newValue)
      }
    }
    chrome.storage.onChanged.addListener(listener)
  })
}

function buildOriginToFormsIndex(wordDict: WordInfoMap) {
  const index = new Map<string, string[]>()
  for (const [w, info] of Object.entries(wordDict)) {
    const origin = info.o
    let list = index.get(origin)
    if (!list) {
      list = []
      index.set(origin, list)
    }
    list.push(w)
  }
  return index
}

async function readStorageAndHighlight(lifeGen: number, renGen: number): Promise<boolean> {
  const result = await chrome.storage.local.get(['dict', StorageKey.context])
  if (lifeGen !== lifecycleGeneration || !isEnabled) return false

  const nextFullDict: WordInfoMap = result.dict || (await waitForDictPrepare())
  if (lifeGen !== lifecycleGeneration || !isEnabled) return false

  const nextOriginToFormsMap = buildOriginToFormsIndex(nextFullDict)
  const nextDict = await getSelectedDicts(nextFullDict)
  if (lifeGen !== lifecycleGeneration || !isEnabled) return false

  const nextWordsKnown = await getAllKnownSync(nextFullDict)
  if (lifeGen !== lifecycleGeneration || !isEnabled) return false

  // Commit module-level state ONLY after verifying BOTH lifecycle & render generations
  if (renGen !== renderGeneration) return true

  fullDict = nextFullDict
  originToFormsMap = nextOriginToFormsMap
  dict = nextDict
  wordsKnown = nextWordsKnown
  contexts = result[StorageKey.context] || {}
  highlight(document.body)
  return true
}

function resetHighlight() {
  dict = {}
  unknownHL.clear()
  contextHL.clear()
  highlightContainerMap = new WeakMap()
  highlightContainerMapKeys = new Set()
}

function observeDomChange() {
  domObserver?.disconnect()
  const observer = new MutationObserver(mutations => {
    let hasRemovedNodes = false
    mutations.forEach(mutation => {
      if (mutation.type === 'characterData') {
        if (mutation.target instanceof Text && isTextNodeValid(mutation.target)) {
          clearTextNodeHighlights(mutation.target)
          highlightTextNode(mutation.target, dict, wordsKnown)
        }
      }
      if (mutation.type === 'childList') {
        if (mutation.removedNodes.length > 0) {
          hasRemovedNodes = true
          let oldWhRoot: HTMLElement | undefined
          mutation.removedNodes.forEach(node => {
            if (node.nodeName === 'WH-ROOT') {
              oldWhRoot = node as HTMLElement
            }
          })

          // for some sites like calibre reader server
          // it uses `document.body.innerHTML` when page changes between book thumb and book contents
          // which will cause word-hunter card node removed
          // we need to clone the removed wh-root node and append to body, to make card work again
          if (oldWhRoot) {
            const whRoot = oldWhRoot.cloneNode(true)
            oldWhRoot.remove()
            document.body.appendChild(whRoot)
          }
          // Prune disconnected highlights & translation cache BEFORE highlighting newly added nodes
          // so replacing a connected paragraph's textContent re-annotates repeated words immediately.
          cleanupDisconnectedHighlights()
          hasRemovedNodes = false
        }

        mutation.addedNodes.forEach(node => {
          if (!node.isConnected || !node.parentNode?.isConnected) {
            return false
          }
          if (node.nodeType === Node.TEXT_NODE) {
            if (isTextNodeValid(node as Text) && node.nodeValue) {
              highlightTextNode(node as Text, dict, wordsKnown)
            }
          } else {
            if (
              (node as HTMLElement).isContentEditable ||
              node.parentElement?.isContentEditable ||
              node.nodeName?.toUpperCase() === 'W-MARK-T'
            ) {
              return false
            }
            highlight(node)
          }
        })
      }
    })
    if (hasRemovedNodes) {
      cleanupDisconnectedHighlights()
    }
  })

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    characterDataOldValue: false,
    attributes: false
  })
  domObserver = observer
}

function getHighlightCount() {
  const contextWordsSet = new Set()
  const unknownWordSet = new Set()
  unknownHL.forEach(range => {
    const word = getOriginForm(getRangeWord(range))
    unknownWordSet.add(word)
  })
  contextHL.forEach(range => {
    const word = getOriginForm(getRangeWord(range))
    contextWordsSet.add(word)
  })
  return [unknownWordSet.size, contextWordsSet.size]
}

function getPageStatistics() {
  const words = [...(document.body.textContent ?? '').matchAll(/[a-z]+/gi)]
    .map(w => w[0].toLowerCase())
    .filter(w => w in dict)
    .map(w => getOriginForm(w))
  const wordCount = new Set(words).size
  const [unknownCount, haveContextCount] = getHighlightCount()
  return [unknownCount, haveContextCount, wordCount] as const
}

// this function expose to be called in popup page
window.__getPageStatistics = getPageStatistics

function ensureListenersAttached() {
  if (!domObserver) {
    observeDomChange()
  }
  if (!bgMessageListener) {
    listenBackgroundMessage()
  }
  if (!resizeListener) {
    resizeListener = debounce(rebuildIntersectionObserver, 250)
    window.addEventListener('resize', resizeListener)
  }
}

window.__updateDicts = () => {
  if (!isEnabled) return
  const lifeGen = lifecycleGeneration
  const renGen = ++renderGeneration
  document.querySelectorAll('w-mark-t').forEach(node => {
    node.remove()
  })
  transObjects.forEach(obj => obj.range.detach())
  transObjects = []
  transAppearCache.clear()
  transNodeMap.clear()
  resetHighlight()
  readStorageAndHighlight(lifeGen, renGen).then(ok => {
    if (ok && lifeGen === lifecycleGeneration && isEnabled) {
      ensureListenersAttached()
    }
  })
}

function listenBackgroundMessage() {
  if (bgMessageListener) {
    chrome.runtime.onMessage.removeListener(bgMessageListener)
  }
  bgMessageListener = msg => {
    const { action, word, context, oldText } = msg
    switch (action) {
      case Messages.set_known:
        _makeAsKnown(word)
        break
      case Messages.set_all_known:
        _makeAsAllKnown(msg.words)
        break
      case Messages.set_unknown:
        _makeAsUnknown(word)
        break
      case Messages.add_context:
        _addOrUpdateContext(context, true)
        break
      case Messages.edit_context:
        _addOrUpdateContext(context, false, oldText)
        break
      case Messages.delete_context:
        _deleteContext(context)
        break
      default:
        break
    }
  }
  chrome.runtime.onMessage.addListener(bgMessageListener)
}

export function isWordKnownAble(word: string) {
  return word in dict && !(getOriginForm(word) in wordsKnown)
}

export function isInDict(word: string) {
  return word?.toLowerCase() in dict
}

export function getOriginForm(word: string) {
  return fullDict[word]?.o ?? word
}

export function getWordAllTenses(word: string) {
  const originWord = getOriginForm(word)
  return [...(originToFormsMap.get(originWord) ?? [originWord])]
}

export function getWordContexts(word: string) {
  const originFormWord = getOriginForm(word)
  return contexts[originFormWord] ?? []
}

export function isHighlightEnabled() {
  return isEnabled
}

export async function init(): Promise<boolean> {
  if (isEnabled && activeInitPromise) {
    return activeInitPromise
  }
  if (isEnabled) return true

  isEnabled = true
  const lifeGen = ++lifecycleGeneration
  const renGen = ++renderGeneration
  intersectionObserver = createIntersectionObserver()

  const run = (async () => {
    const ready = await readStorageAndHighlight(lifeGen, renGen)
    if (!ready || lifeGen !== lifecycleGeneration || !isEnabled) {
      return false
    }
    ensureListenersAttached()
    return true
  })()

  activeInitPromise = run
  try {
    return await run
  } finally {
    if (activeInitPromise === run) {
      activeInitPromise = null
    }
  }
}

export function disableHighlight() {
  lifecycleGeneration++
  renderGeneration++
  activeInitPromise = null
  if (!isEnabled) return
  isEnabled = false
  domObserver?.disconnect()
  domObserver = null
  intersectionObserver.disconnect()
  if (resizeListener) {
    window.removeEventListener('resize', resizeListener)
    resizeListener = null
  }
  if (bgMessageListener) {
    chrome.runtime.onMessage.removeListener(bgMessageListener)
    bgMessageListener = null
  }
  document.querySelectorAll('w-mark-t').forEach(node => {
    node.remove()
  })
  transObjects.forEach(obj => obj.range.detach())
  transObjects = []
  transAppearCache.clear()
  transNodeMap.clear()
  resetPreloadQueue()
  resetHighlight()
}
