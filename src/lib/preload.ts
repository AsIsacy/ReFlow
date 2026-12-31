import { createSignal } from 'solid-js'
import { Adapter } from '../content/adapters'

const MAX_PRELOAD_COUNT = 200
const [preloadQueue, _setPreloadQueue] = createSignal<Set<string>>(new Set())
const [preloading, setPreloading] = createSignal(false)
const [preloadedWords, setPreloadWords] = createSignal<Set<string>>(new Set())

let preloadGeneration = 0
let preloadDebounceTimer: ReturnType<typeof setTimeout> | null = null
let preloadIdleHandle: number | null = null

const setPreloadQueue = (words: Set<string> = new Set()) => {
  if (preloadedWords().size < MAX_PRELOAD_COUNT) {
    _setPreloadQueue(words)
  }
}

const nextPreloadWords = () => {
  return [...preloadQueue()].filter(word => !preloadedWords().has(word)).slice(0, 4)
}

const wordRetryCounts = new Map<string, number>()

const schedulePreload = (words: string[], dictAdapter: Adapter, gen: number) => {
  if (preloadDebounceTimer !== null) {
    clearTimeout(preloadDebounceTimer)
    preloadDebounceTimer = null
  }
  preloadDebounceTimer = setTimeout(() => {
    preloadDebounceTimer = null
    if (gen !== preloadGeneration) return
    preloadIdleHandle = requestIdleCallback(async () => {
      preloadIdleHandle = null
      if (gen !== preloadGeneration) return
      if (dictAdapter.name === 'openai') return
      setPreloading(true)
      const loadedWords: string[] = []
      await Promise.allSettled(
        words.map(word =>
          dictAdapter
            .lookup({ word, isPreload: true })
            .then(() => {
              loadedWords.push(word)
            })
            .catch(() => {
              // if retry 3 times, then skip this word next time
              wordRetryCounts.set(word, (wordRetryCounts.get(word) || 0) + 1)
              if ((wordRetryCounts.get(word) || 0) >= 3) {
                loadedWords.push(word)
              }
            })
        )
      )
      setPreloading(false)
      if (gen !== preloadGeneration) return
      setPreloadWords(new Set([...preloadedWords(), ...loadedWords]))
    })
  }, 500)
}

const preload = (dictAdapter: Adapter) => {
  if (preloading() || preloadedWords().size > MAX_PRELOAD_COUNT) return
  const words = nextPreloadWords()
  if (words.length > 0) {
    schedulePreload(words, dictAdapter, preloadGeneration)
  }
}

const resetPreloadQueue = () => {
  preloadGeneration++
  if (preloadDebounceTimer !== null) {
    clearTimeout(preloadDebounceTimer)
    preloadDebounceTimer = null
  }
  if (preloadIdleHandle !== null && typeof cancelIdleCallback === 'function') {
    cancelIdleCallback(preloadIdleHandle)
    preloadIdleHandle = null
  }
  setPreloading(false)
  _setPreloadQueue(new Set<string>())
}

export { preload, preloadQueue, setPreloadQueue, resetPreloadQueue }
