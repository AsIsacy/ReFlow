import { createResource, createEffect, Switch, Match, onCleanup, onMount } from 'solid-js'
import { Adapter } from './adapters'
import { sanitizeHtml } from '../lib/sanitize'

type Props = {
  word: string
  contextText?: string
  dictAdapter: Adapter
  onSettle: () => void
}

export function Dict(props: Props) {
  const { dictAdapter } = props

  const [def] = createResource(() => {
    return { word: props.word, text: props.contextText }
  }, dictAdapter.lookup.bind(dictAdapter))

  let root: HTMLDivElement

  createEffect(() => {
    if (!def.loading) {
      props.onSettle()
    }
  })

  const cspHandler = (e: SecurityPolicyViolationEvent) => {
    dictAdapter.cspViolationHandler?.(e, root)
  }

  document.addEventListener('securitypolicyviolation', cspHandler)
  onCleanup(() => document.removeEventListener('securitypolicyviolation', cspHandler))

  onMount(() => {
    dictAdapter.bindRootClickEvent?.(root)
  })

  onCleanup(() => {
    dictAdapter.unbindRootClickEvent?.()
  })

  const safeHtml = () => {
    const raw = def()
    if (!raw) return ''
    return sanitizeHtml(raw, { allowStyles: dictAdapter.name === 'google' })
  }

  return (
    <div id="word_dict" ref={root!}>
      <Switch fallback={<Loading />}>
        <Match when={!def.loading && (def.error || !def())}>
          <div class="no_result">
            <img src={chrome.runtime.getURL('icons/robot.png')} alt="no definition" />
            {def.error ?? 'No definition found.'}
          </div>
        </Match>
        <Match when={!def.loading && def()}>
          <div class="__dict_container" innerHTML={safeHtml()}></div>
        </Match>
      </Switch>
    </div>
  )
}

const loadingImg = chrome.runtime.getURL('/book.svg')

function Loading() {
  return (
    <div class="loading">
      <img src={loadingImg} alt="loading" />
    </div>
  )
}
