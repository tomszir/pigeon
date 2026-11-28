// The switch for push while Pigeon is closed (ADR-0068), in a real browser under the site's
// Content Security Policy: off by default, it says what turning it on tells before the browser
// asks, and turning it on registers the service worker at /sw.js. Whether a push service then
// subscribes is the browser build's business: push-closed.spec.ts runs a real push.
import { expect, type Page, test } from '@playwright/test'

async function start(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Pigeon Messenger' }).first().dblclick()
  const messenger = page.getByRole('dialog', { name: 'Pigeon', exact: true })
  await messenger.getByRole('textbox', { name: 'Your name:' }).fill('Mika')
  await messenger.getByRole('button', { name: 'OK' }).click()
  await page
    .getByRole('dialog', { name: 'Make a Recovery Key' })
    .getByRole('button', { name: 'Later' })
    .click()
}

async function openConnection(page: Page) {
  await page.getByRole('button', { name: 'Network' }).first().dblclick()
  const network = page.getByRole('dialog', { name: 'Network' })
  await network.getByRole('tab', { name: 'Connection' }).click()
  return network
}

test('push while closed is off, says what it tells, and registers the worker', async ({
  browser,
}) => {
  const context = await browser.newContext({ permissions: ['notifications'] })
  const page = await context.newPage()
  const refused: string[] = []
  page.on('console', (message) => {
    if (/Content Security Policy|Refused to/i.test(message.text())) refused.push(message.text())
  })
  await start(page)
  const network = await openConnection(page)
  const notify = network.getByRole('checkbox', { name: 'Notify me while Pigeon is closed' })
  await expect(notify).not.toBeChecked()
  await expect(network).toContainText('Off. Pigeon finds your mail when you open it.')
  // No worker until push is turned on.
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistration('/'))).toBeUndefined()

  await network.getByText('Notify me while Pigeon is closed').click()
  const dialog = page.getByRole('dialog', { name: 'Notify While Closed' })
  await expect(dialog).toContainText('learns when this device gets a message')
  await expect(dialog).toContainText('Never what was written, who wrote, or in which chat')
  await dialog.getByRole('button', { name: 'Turn On' }).click()
  await expect(dialog).toBeHidden()
  // The worker is registered under the site's policy, whatever the push service then says.
  await expect
    .poll(() =>
      page.evaluate(
        async () => (await navigator.serviceWorker.getRegistration('/'))?.active?.scriptURL ?? '',
      ),
    )
    .toMatch(/\/sw\.js$/)
  expect(refused).toEqual([])
  await context.close()
})
