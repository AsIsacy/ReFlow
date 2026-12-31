import path from 'node:path'
import { chromium, test as base, type BrowserContext } from '@playwright/test'

export const test = base.extend<{
  context: BrowserContext
  extensionId: string
}>({
  context: async ({}, use) => {
    const dirname = import.meta.dirname
    const pathToExtension = path.join(dirname, '../build')
    const browserContext = await chromium.launchPersistentContext('', {
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
      headless: false,
      args: [
        `--disable-extensions-except=${pathToExtension}`,
        `--load-extension=${pathToExtension}`,
        '--headless=chromium'
      ],
      ignoreDefaultArgs: ['--disable-component-extensions-with-background-pages']
    })

    try {
      let [background] = browserContext.serviceWorkers()
      if (!background) background = await browserContext.waitForEvent('serviceworker', { timeout: 20000 })
      await expect
        .poll(
          async () => {
            return background.evaluate(async () => {
              if (!globalThis.chrome?.storage?.local) return false
              const bytes = await chrome.storage.local.getBytesInUse('dict')
              return bytes > 0
            })
          },
          { intervals: [250, 500, 1000], timeout: 20000 }
        )
        .toBe(true)

      await use(browserContext)
    } finally {
      await browserContext.close()
    }
  },
  extensionId: async ({ context }, use) => {
    let [background] = context.serviceWorkers()
    if (!background) background = await context.waitForEvent('serviceworker', { timeout: 20000 })

    const extensionId = background.url().split('/')[2]
    await use(extensionId)
  }
})
export const expect = test.expect
