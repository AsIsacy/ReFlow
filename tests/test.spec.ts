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
    // waiting for word highlight
    await new Promise(resolve => setTimeout(resolve, 2000))
    await page.getByText(' wonderland ').first().hover()

    const containerElement = page.locator('css=wh-root .word_card')
    await expect(containerElement).toBeVisible()
    expect(await containerElement.evaluate(containerElement => containerElement?.className)).toContain('card_visible')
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

    await expect(card).toHaveClass(/card_visible/, { timeout: 100 })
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

    await expect(card).toHaveClass(/card_visible/, { timeout: 100 })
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
})
