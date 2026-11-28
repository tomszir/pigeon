// A link made on one device, a request through it answered on another, over the public relays
// and the official Lighthouses: Rook's phone makes a link, Mika asks through it, Rook says Add on
// his laptop, and the phone, which made the link, adds her.
import { expect, type Page, test } from '@playwright/test'

const messengerOf = (page: Page) => page.getByRole('dialog', { name: 'Pigeon', exact: true })

async function openMessenger(page: Page) {
  await page.getByRole('button', { name: 'Pigeon Messenger' }).first().dblclick()
  return messengerOf(page)
}

async function fileMenu(page: Page, item: string) {
  await messengerOf(page).getByRole('menuitem', { name: 'File' }).click()
  await page.getByRole('menuitem', { name: item }).click()
}

test('a request through the phone’s link, added from the laptop', async ({ browser }) => {
  test.setTimeout(360_000)
  const laptop = await (await browser.newContext()).newPage()
  await laptop.goto('/')
  const laptopMessenger = await openMessenger(laptop)
  await laptopMessenger.getByRole('textbox', { name: 'Your name:' }).fill('Rook')
  await laptopMessenger.getByRole('button', { name: 'OK' }).click()
  await laptop
    .getByRole('dialog', { name: 'Make a Recovery Key' })
    .getByRole('button', { name: 'Later' })
    .click()

  // The phone is linked to the laptop.
  await fileMenu(laptop, 'Link a Device...')
  const linkWindow = laptop.getByRole('dialog', { name: 'Link a Device' })
  const code = await linkWindow.locator('[data-link-code]').textContent()
  const phoneContext = await browser.newContext({
    permissions: ['clipboard-read', 'clipboard-write'],
  })
  const phone = await phoneContext.newPage()
  await phone.goto('/')
  await openMessenger(phone)
  await fileMenu(phone, 'Link to My Other Device...')
  const join = phone.getByRole('dialog', { name: 'Link to My Other Device' })
  await join.getByRole('textbox', { name: 'Code or link:' }).fill(code ?? '')
  await join.getByRole('button', { name: 'Link' }).click()
  await join.getByRole('button', { name: 'Continue' }).click()
  await expect(join.locator('[data-link-check]')).toHaveText(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/)
  await linkWindow.getByRole('button', { name: 'Link' }).click()
  await expect(linkWindow).toContainText('Linked.')
  await phone.waitForEvent('load')
  const phoneMessenger = await openMessenger(phone)

  // The phone makes a link; Mika asks through it.
  await phoneMessenger.getByRole('button', { name: 'Add a Friend' }).click()
  const phoneAdd = phone.getByRole('dialog', { name: 'Add a Friend' })
  await phoneAdd.getByRole('button', { name: 'Make link' }).click()
  await expect(phoneAdd.getByRole('list', { name: 'Your invite links' })).toBeVisible({
    timeout: 60_000,
  })
  const copied = String(await phone.evaluate('navigator.clipboard.readText()'))
  const link = copied.slice(copied.indexOf('\n') + 1)
  const mika = await (await browser.newContext()).newPage()
  await mika.goto(link.slice(link.indexOf('/#') + 1))
  const mikaAdd = mika.getByRole('dialog', { name: 'Add a Friend' })
  await mikaAdd.getByRole('textbox', { name: 'Your name:' }).fill('Mika')
  await mikaAdd.getByRole('button', { name: 'OK' }).click()
  await expect(mikaAdd).toContainText('This link is from Rook', { timeout: 60_000 })
  await mikaAdd.getByRole('button', { name: 'Ask to be friends' }).click()
  await expect(mikaAdd).toContainText('Your request is waiting for Rook', { timeout: 60_000 })
  await expect(phoneAdd).toContainText('Mika asks to be friends', { timeout: 90_000 })

  // The laptop hears of the request at its next look, and says Add.
  await laptop.waitForTimeout(20_000)
  let laptopAdd = laptop.getByRole('dialog', { name: 'Add a Friend' })
  for (let attempt = 0; attempt < 3; attempt++) {
    await laptop.goto('/')
    await (await openMessenger(laptop)).getByRole('button', { name: 'Add a Friend' }).click()
    laptopAdd = laptop.getByRole('dialog', { name: 'Add a Friend' })
    try {
      await expect(laptopAdd).toContainText('Mika asks to be friends', { timeout: 45_000 })
      break
    } catch (error) {
      if (attempt === 2) throw error
    }
  }
  await expect(laptopAdd).toContainText('Through a link made on')
  await laptopAdd.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(laptopAdd).toContainText('Adding: waiting for')

  // The phone, which made the link, adds her: she becomes Rook's friend.
  await expect(mika.getByRole('dialog', { name: 'Rook - Conversation' })).toBeVisible({
    timeout: 120_000,
  })
  await expect(messengerOf(phone).getByRole('button', { name: /Mika/ })).toBeVisible()
})
