import path from 'node:path'
import { type Page } from '@playwright/test'
import { test, expect } from './fixtures'

async function loadLocalHTML(page: Page) {
  await page.goto('file://' + path.resolve(import.meta.dirname, `./Alice's Adventures in Wonderland/index.html`))
}

async function getWordPoint(page: Page, selector: string, word: string) {
  return page.evaluate(
    ({ selector, word }) => {
      const container = document.querySelector(selector)
      if (!container) throw new Error(`Missing container: ${selector}`)
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
      const needle = word.toLowerCase()
      while (walker.nextNode()) {
        const textNode = walker.currentNode as Text
        const text = textNode.nodeValue ?? ''
        const idx = text.toLowerCase().indexOf(needle)
        if (idx !== -1) {
          const range = document.createRange()
          range.setStart(textNode, idx)
          range.setEnd(textNode, idx + needle.length)
          const rect = range.getBoundingClientRect()
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
        }
      }
      throw new Error(`Word "${word}" not found in ${selector}`)
    },
    { selector, word }
  )
}

async function getUnknownHighlightStats(page: Page, word: string) {
  return page.evaluate(targetWord => {
    const hl = CSS.highlights.get('wh-unknown')
    if (!hl) return { count: 0, uniqueCount: 0 }

    const needle = targetWord.toLowerCase()
    const ranges: Range[] = []
    hl.forEach(range => {
      if (range.toString().trim().toLowerCase() === needle) {
        ranges.push(range as Range)
      }
    })

    const unique = new Set<string>()
    const containerIds = new Map<Node, number>()
    let nextId = 0
    for (const range of ranges) {
      let id = containerIds.get(range.startContainer)
      if (id === undefined) {
        id = nextId++
        containerIds.set(range.startContainer, id)
      }
      unique.add(`${id}:${range.startOffset}:${range.endOffset}`)
    }

    return { count: ranges.length, uniqueCount: unique.size }
  }, word)
}

test.describe('Test extension', () => {
  test('fresh installs default to no highlight style and inline Chinese translations', async ({ page, extensionId }) => {
    await page.goto(`chrome-extension://${extensionId}/src/options.html`)
    const style = page.locator('select').filter({ has: page.locator('option[value="none"]') })
    const chinese = page.locator('#showCnTrans')
    await expect(style).toHaveValue('none')
    await expect(chinese).toBeChecked()

    // The new defaults must not override explicit user preferences on later visits.
    await style.selectOption('background')
    await chinese.uncheck()
    await expect.poll(async () => {
      return page.evaluate(async () => {
        const { settings_v2, settings } = await chrome.storage.sync.get(['settings_v2', 'settings'])
        const active = settings_v2?.data ?? settings_v2 ?? settings
        return [active?.markStyle, active?.showCnTrans]
      })
    }).toEqual(['background', false])
    await page.reload()
    await expect(style).toHaveValue('background')
    await expect(chinese).not.toBeChecked()
  })

  test('load correctly', async ({ page }) => {
    await loadLocalHTML(page)
    const title = await page.locator('css=title').innerText()
    expect(title).toEqual('The Project Gutenberg eBook of Alice’s Adventures in Wonderland, by Lewis Carroll')

    const tagName = await page.evaluate(
      () => (document.getElementsByTagName('wh-root') as unknown as HTMLElement[])?.[0]?.tagName
    )
    expect(tagName).toEqual('WH-ROOT')
  })

  test('display card', async ({ page }) => {
    await loadLocalHTML(page)
    await expect
      .poll(async () => (await getUnknownHighlightStats(page, 'wonderland')).count, { timeout: 10000 })
      .toBeGreaterThan(0)
    await page.getByText(' wonderland ').first().hover()

    const containerElement = page.locator('css=wh-root .word_card')
    await expect(containerElement).toBeVisible()
    await expect(containerElement).toHaveClass(/card_visible/)
  })

  test('option + double-click marks known word as unknown and opens card immediately', async ({ page }) => {
    await loadLocalHTML(page)

    await expect
      .poll(async () => (await getUnknownHighlightStats(page, 'wonderland')).count, { timeout: 10000 })
      .toBeGreaterThan(0)
    const initialStats = await getUnknownHighlightStats(page, 'wonderland')
    expect(initialStats.count).toBe(initialStats.uniqueCount)

    const point = await getWordPoint(page, '#pg-title-no-subtitle', 'wonderland')
    const card = page.locator('css=wh-root .word_card')
    const toolbarWord = page.locator('css=wh-root .word_card .toolbar > div:nth-child(2) a')

    await page.mouse.move(point.x, point.y)
    await expect(card).toHaveClass(/card_visible/)
    await expect(toolbarWord).toHaveText('wonderland')

    await page.keyboard.press('a')
    await expect(card).not.toHaveClass(/card_visible/)
    await expect.poll(async () => (await getUnknownHighlightStats(page, 'wonderland')).count).toBe(0)

    await page.mouse.dblclick(point.x, point.y)
    await page.waitForTimeout(300)
    await expect(card).not.toHaveClass(/card_visible/)
    expect((await getUnknownHighlightStats(page, 'wonderland')).count).toBe(0)

    await page.keyboard.down('Alt')
    await page.mouse.dblclick(point.x, point.y)
    await page.keyboard.up('Alt')

    await expect(card).toHaveClass(/card_visible/)
    await expect(toolbarWord).toHaveText('wonderland')
    await expect
      .poll(() => getUnknownHighlightStats(page, 'wonderland'))
      .toEqual({ count: initialStats.count, uniqueCount: initialStats.count })

    await page.waitForTimeout(200)
    expect(await getUnknownHighlightStats(page, 'wonderland')).toEqual({
      count: initialStats.count,
      uniqueCount: initialStats.count
    })

    await page.mouse.click(5, 5)
    await expect(card).not.toHaveClass(/card_visible/)

    await page.keyboard.down('Alt')
    await page.mouse.dblclick(point.x, point.y)
    await page.keyboard.up('Alt')

    await expect(card).toHaveClass(/card_visible/)
    await expect(toolbarWord).toHaveText('wonderland')
    expect(await getUnknownHighlightStats(page, 'wonderland')).toEqual({
      count: initialStats.count,
      uniqueCount: initialStats.count
    })

    await page.reload()
    await expect
      .poll(() => getUnknownHighlightStats(page, 'wonderland'), { timeout: 10000 })
      .toEqual({ count: initialStats.count, uniqueCount: initialStats.count })
  })

  test('inline Chinese translation stays aligned after streaming characterData updates', async ({ context, page }) => {
    let [background] = context.serviceWorkers()
    if (!background) background = await context.waitForEvent('serviceworker')

    await background.evaluate(async () => {
      const result = await chrome.storage.sync.get(['settings_v2', 'settings'])
      const current = result.settings_v2?.data ?? result.settings_v2 ?? result.settings ?? {}
      await chrome.storage.sync.set({
        settings_v2: { data: { ...current, showCnTrans: true }, updatedAt: Date.now() }
      })
    })

    await loadLocalHTML(page)
    await expect
      .poll(async () => (await getUnknownHighlightStats(page, 'wonderland')).count, { timeout: 10000 })
      .toBeGreaterThan(0)

    await page.evaluate(async () => {
      const host = document.createElement('div')
      host.id = 'streaming-regression'
      host.style.position = 'fixed'
      host.style.top = '0'
      host.style.left = '0'
      host.style.background = '#fff'
      host.style.zIndex = '99999'

      const p = document.createElement('p')
      p.id = 'stream-p'
      p.append('那里')
      const strong = document.createElement('strong')
      strong.textContent = '批发大流量包'
      p.append(strong)

      const textNode = document.createTextNode('，自己套一层统一的 REST')
      p.append(textNode)
      host.append(p)
      document.body.prepend(host)

      // Allow MutationObserver microtask to process each streaming chunk before IntersectionObserver fires,
      // mutating nodeValue like a streaming markdown renderer (which resets live Ranges to offset 0).
      await Promise.resolve()
      textNode.nodeValue = '，自己套一层统一的 RESTful'
      await Promise.resolve()
      textNode.nodeValue = '，自己套一层统一的 RESTful API 和更好用的文档/SDK 卖'

      // Also verify multiple words in the same text node remain aligned.
      const multi = document.createElement('p')
      multi.id = 'multi-word-p'
      multi.textContent = '前缀 ephemeral 中间 mellifluous 后缀'
      host.append(multi)
    })

    const restfulMark = page.locator('#stream-p w-mark-t[data-word="restful"]')
    await expect(restfulMark).toHaveCount(1, { timeout: 5000 })
    await expect(page.locator('#stream-p w-mark-t[data-word="rest"]')).toHaveCount(0)

    const streamLayout = await page.evaluate(() => {
      const p = document.querySelector('#stream-p')!
      return Array.from(p.childNodes).map(node => {
        if (node.nodeType === Node.TEXT_NODE) return { type: 'text', value: node.nodeValue }
        const el = node as HTMLElement
        return { type: el.tagName.toLowerCase(), word: el.dataset.word ?? null, value: el.textContent }
      })
    })

    const markIndex = streamLayout.findIndex(item => item.type === 'w-mark-t' && item.word === 'restful')
    expect(markIndex).toBeGreaterThan(0)
    expect(streamLayout[markIndex - 1]).toEqual({
      type: 'text',
      value: '，自己套一层统一的 RESTful'
    })
    expect(streamLayout[markIndex + 1]).toEqual({
      type: 'text',
      value: ' API 和更好用的文档/SDK 卖'
    })

    // Ensure stale collapsed (0, 0) ranges are not leaked in CSS.highlights
    const restfulHighlightStats = await page.evaluate(() => {
      const hl = CSS.highlights.get('wh-unknown')
      if (!hl) return { matching: 0, collapsed: 0 }
      let matching = 0
      let collapsed = 0
      hl.forEach(range => {
        if (range.collapsed) collapsed++
        if (range.toString().toLowerCase() === 'restful') matching++
      })
      return { matching, collapsed }
    })
    expect(restfulHighlightStats).toEqual({ matching: 1, collapsed: 0 })

    // Verify multiple words in one text node both get aligned translations
    await expect(page.locator('#multi-word-p w-mark-t[data-word="ephemeral"]')).toHaveCount(1, { timeout: 5000 })
    await expect(page.locator('#multi-word-p w-mark-t[data-word="mellifluous"]')).toHaveCount(1, { timeout: 5000 })
    const multiTextNodes = await page.evaluate(() => {
      const p = document.querySelector('#multi-word-p')!
      return Array.from(p.childNodes).map(n =>
        n.nodeType === Node.TEXT_NODE ? n.nodeValue : `<${(n as HTMLElement).dataset.word}>`
      )
    })
    expect(multiTextNodes).toEqual(['前缀 ephemeral', '<ephemeral>', ' 中间 mellifluous', '<mellifluous>', ' 后缀'])
  })

  test('stores OpenAI API key and proxy locally, rejects insecure proxy, and omits both from sync', async ({
    page,
    extensionId
  }) => {
    await page.goto(`chrome-extension://${extensionId}/src/options.html`)
    const openaiToggle = page.locator('#openai')
    await openaiToggle.check()

    const keyInput = page.locator('input[placeholder="input your openai apikey"]')
    await expect(keyInput).toHaveAttribute('type', 'password')
    await keyInput.fill('sk-test-local-only-key')

    const proxyInput = page.locator('input[placeholder="custom openai api proxy"]')
    const saveProxyBtn = proxyInput.locator('xpath=following-sibling::button')
    await proxyInput.fill('http://evil.example/v1/chat/completions')
    await saveProxyBtn.click()
    await expect(page.getByText(/must use https:\/\//i)).toBeVisible()

    await proxyInput.fill('https://proxy.example.com/v1/chat/completions')
    await saveProxyBtn.click()

    await expect
      .poll(async () => {
        return page.evaluate(async () => {
          const local = await chrome.storage.local.get(['openai_api_key', 'openai_api_proxy'])
          const sync = await chrome.storage.sync.get(['settings_v2', 'settings'])
          const v2Data = sync.settings_v2?.data ?? sync.settings_v2
          return {
            localKey: local.openai_api_key ?? '',
            localProxy: local.openai_api_proxy ?? '',
            hasSyncKeyField: Boolean(
              (v2Data?.openai && 'apiKey' in v2Data.openai) ||
                (sync.settings?.openai && 'apiKey' in sync.settings.openai)
            ),
            hasSyncProxyField: Boolean(
              (v2Data?.openai && 'apiProxy' in v2Data.openai) ||
                (sync.settings?.openai && 'apiProxy' in sync.settings.openai)
            )
          }
        })
      })
      .toEqual({
        localKey: 'sk-test-local-only-key',
        localProxy: 'https://proxy.example.com/v1/chat/completions',
        hasSyncKeyField: false,
        hasSyncProxyField: false
      })

    const toggleBtn = keyInput.locator('xpath=following-sibling::button')
    await toggleBtn.click()
    await expect(keyInput).toHaveAttribute('type', 'text')
  })

  test('card does not swallow unbound keys and Zen mode toggles word exclusion cleanly', async ({ context, page }) => {
    await loadLocalHTML(page)
    await expect
      .poll(async () => (await getUnknownHighlightStats(page, 'wonderland')).count, { timeout: 10000 })
      .toBeGreaterThan(0)

    const point = await getWordPoint(page, '#pg-title-no-subtitle', 'wonderland')
    const card = page.locator('css=wh-root .word_card')
    await page.mouse.move(point.x, point.y)
    await expect(card).toHaveClass(/card_visible/)

    // Save-context icon should use un-filled star before saving
    const saveImg = page.locator('css=wh-root .word_card .toolbar button[title="save context"] img')
    await expect(saveImg).toHaveAttribute('src', /icons\/star\.png$/)

    // Unbound keys (Space / j) AND global Tab outside card focus must NOT be prevented
    const prevented = await page.evaluate(() => {
      let spacePrevented = true
      let jPrevented = true
      let tabPrevented = true
      const onKey = (e: KeyboardEvent) => {
        if (e.key === ' ') spacePrevented = e.defaultPrevented
        if (e.key === 'j') jPrevented = e.defaultPrevented
        if (e.key === 'Tab') tabPrevented = e.defaultPrevented
      }
      document.addEventListener('keydown', onKey)
      document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true, bubbles: true }))
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', cancelable: true, bubbles: true }))
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true, bubbles: true }))
      document.removeEventListener('keydown', onKey)
      return { spacePrevented, jPrevented, tabPrevented }
    })
    expect(prevented).toEqual({ spacePrevented: false, jPrevented: false, tabPrevented: false })

    // Save context and verify icon switches to filled-star.png
    await page.keyboard.press('s')
    await expect(saveImg).toHaveAttribute('src', /icons\/filled-star\.png$/)

    // Close card and test Zen mode Cmd/Ctrl+Click toggle on & off
    await page.keyboard.press('Escape')
    await expect(card).not.toHaveClass(/card_visible/)

    let [background] = context.serviceWorkers()
    if (!background) background = await context.waitForEvent('serviceworker')
    await background.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (!tab?.id) throw new Error('Missing active tab')
      await chrome.tabs.sendMessage(tab.id, { action: 'toggle_zen_mode' })
    })
    const zenWord = page.locator('css=wh-root .__zen_mode .zen_words span').first()
    await expect(zenWord).toBeVisible()
    await zenWord.click({ modifiers: ['Control'] })
    await expect(zenWord).toHaveClass(/__excluded/)
    await zenWord.click({ modifiers: ['Control'] })
    await expect(zenWord).not.toHaveClass(/__excluded/)
  })

  test('toggling site blacklist disables and re-enables highlighting immediately without reload', async ({
    context,
    page
  }) => {
    await page.route('https://reflow-test.example/article', async route => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body><p>The ephemeral mellifluous wonderland persisted.</p></body></html>'
      })
    })

    await page.goto('https://reflow-test.example/article')
    await expect
      .poll(async () => (await getUnknownHighlightStats(page, 'ephemeral')).count, { timeout: 10000 })
      .toBeGreaterThan(0)
    await expect(page.locator('w-mark-t[data-word="ephemeral"]')).toHaveCount(1, { timeout: 5000 })

    let [background] = context.serviceWorkers()
    if (!background) background = await context.waitForEvent('serviceworker')

    await background.evaluate(async () => {
      const { settings_v2, settings } = await chrome.storage.sync.get(['settings_v2', 'settings'])
      const current = settings_v2?.data ?? settings_v2 ?? settings ?? {}
      await chrome.storage.sync.set({
        settings_v2: { data: { ...current, blacklist: ['reflow-test.example'] }, updatedAt: Date.now() }
      })
    })

    await expect.poll(async () => (await getUnknownHighlightStats(page, 'ephemeral')).count).toBe(0)
    await expect(page.locator('w-mark-t')).toHaveCount(0)

    // Zen mode message must NOT bypass site blacklist
    await background.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (!tab?.id) throw new Error('Missing active tab')
      await chrome.tabs.sendMessage(tab.id, { action: 'toggle_zen_mode' })
    })
    await expect(page.locator('css=wh-root .__zen_mode')).toHaveCount(0)

    await background.evaluate(async () => {
      const { settings_v2, settings } = await chrome.storage.sync.get(['settings_v2', 'settings'])
      const current = settings_v2?.data ?? settings_v2 ?? settings ?? {}
      await chrome.storage.sync.set({
        settings_v2: { data: { ...current, blacklist: [] }, updatedAt: Date.now() }
      })
    })

    await expect
      .poll(async () => (await getUnknownHighlightStats(page, 'ephemeral')).count, { timeout: 10000 })
      .toBeGreaterThan(0)
    await expect(page.locator('w-mark-t[data-word="ephemeral"]')).toHaveCount(1, { timeout: 5000 })

    // Replacing textContent of a still-connected paragraph must clear stale collapsed ranges
    // AND re-annotate repeated words whose previous <w-mark-t> node was removed
    await page.evaluate(() => {
      const p = document.querySelector('p')!
      p.textContent = 'A completely new ephemeral serendipity sentence.'
    })
    await expect
      .poll(async () => {
        return page.evaluate(() => {
          const hl = CSS.highlights.get('wh-unknown')
          if (!hl) return { collapsed: -1, ephemeral: -1, serendipity: -1 }
          let collapsed = 0
          let ephemeral = 0
          let serendipity = 0
          hl.forEach(r => {
            if (r.collapsed) collapsed++
            const w = r.toString().toLowerCase()
            if (w === 'ephemeral') ephemeral++
            if (w === 'serendipity') serendipity++
          })
          return { collapsed, ephemeral, serendipity }
        })
      })
      .toEqual({ collapsed: 0, ephemeral: 1, serendipity: 1 })
    await expect(page.locator('w-mark-t[data-word="ephemeral"]')).toHaveCount(1, { timeout: 5000 })
    await expect(page.locator('w-mark-t[data-word="serendipity"]')).toHaveCount(1, { timeout: 5000 })
  })
})
