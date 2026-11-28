// One person's devices, in three browser contexts over the public relays: Rook, already
// friends with Mika, links a second device by code; Mika still sees one Rook, and a message sent
// from the second device shows on Rook's first device too. A friend added after linking reaches
// the other device through the self mailbox.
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

test('a second device is the same Rook, and its messages reach the first', async ({ browser }) => {
  const laptop = await (
    await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
  ).newPage()
  await laptop.goto('/')
  const laptopMessenger = await openMessenger(laptop)
  await laptopMessenger.getByRole('textbox', { name: 'Your name:' }).fill('Rook')
  await laptopMessenger.getByRole('button', { name: 'OK' }).click()
  // The recovery key is offered once a new Pigeon has its name: later.
  await laptop
    .getByRole('dialog', { name: 'Make a Recovery Key' })
    .getByRole('button', { name: 'Later' })
    .click()

  // Mika and Rook become friends first, so the phone gets Mika when it's linked.
  await laptopMessenger.getByRole('button', { name: 'Add a Friend' }).click()
  const addFriend = laptop.getByRole('dialog', { name: 'Add a Friend' })
  await addFriend.getByRole('tab', { name: 'Quick code' }).click()
  const invite =
    (await addFriend.locator('[data-invite-link]').getAttribute('data-invite-link')) ?? ''
  const mika = await (await browser.newContext()).newPage()
  await mika.goto(invite.slice(invite.indexOf('/#') + 1))
  const mikaAdd = mika.getByRole('dialog', { name: 'Add a Friend' })
  await mikaAdd.getByRole('textbox', { name: 'Your name:' }).fill('Mika')
  await mikaAdd.getByRole('button', { name: 'OK' }).click()
  await mikaAdd.getByRole('button', { name: 'Ask to be friends' }).click()
  // Rook sees Mika asking, with her fingerprint and bird, and adds her.
  await addFriend.getByRole('button', { name: 'Add', exact: true }).click()
  const mikaChat = mika.getByRole('dialog', { name: 'Rook - Conversation' })
  await expect(mikaChat).toContainText('Mika and Rook became friends on')
  const laptopChat = laptop.getByRole('dialog', { name: 'Mika - Conversation' })
  await expect(laptopChat).toBeVisible()

  // The laptop shows a code; the phone, a fresh browser, types it.
  await fileMenu(laptop, 'Link a Device...')
  const linkWindow = laptop.getByRole('dialog', { name: 'Link a Device' })
  const code = await linkWindow.locator('[data-link-code]').textContent()
  expect(code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{3}-[A-Z2-7]{3}$/)

  const phone = await (await browser.newContext()).newPage()
  await phone.goto('/')
  await openMessenger(phone)
  await fileMenu(phone, 'Link to My Other Device...')
  const join = phone.getByRole('dialog', { name: 'Link to My Other Device' })
  await join.getByRole('textbox', { name: 'Code or link:' }).fill(code ?? '')
  await join.getByRole('button', { name: 'Link' }).click()
  // Typed, the phone shows whose Pigeon answered, to compare with the laptop's before it asks.
  await expect(join.locator('[data-identity-check]')).toHaveText(
    (await linkWindow.locator('[data-self-fingerprint]').textContent()) ?? '',
  )
  await join.getByRole('button', { name: 'Continue' }).click()

  // Both show the phone's fingerprint; confirming on the laptop links it, and it starts again.
  const phoneCheck = join.locator('[data-link-check]')
  await expect(phoneCheck).toHaveText(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/)
  await expect(linkWindow.locator('[data-link-check]')).toHaveText(
    (await phoneCheck.textContent()) ?? '',
  )
  await linkWindow.getByRole('button', { name: 'Link' }).click()
  await expect(linkWindow).toContainText('Linked.')
  await phone.waitForEvent('load')

  // The phone is Rook, with Mika on it.
  const phoneMessenger = await openMessenger(phone)
  await expect(phoneMessenger).toContainText('Rook')
  const mikaOnPhone = phoneMessenger.getByRole('button', { name: /Mika/ })
  await expect(mikaOnPhone).toBeVisible()
  await mikaOnPhone.dblclick()
  const phoneChat = phone.getByRole('dialog', { name: 'Mika - Conversation' })
  const draft = phoneChat.getByRole('textbox', { name: 'Message to Mika' })
  await draft.fill('this is my phone')
  await draft.press('Enter')

  // Mika gets it from Rook, still one Rook; the laptop shows it as Rook's own.
  await expect(mikaChat).toContainText('Rook says:')
  await expect(mikaChat).toContainText('this is my phone')
  const mikaMessenger = await openMessenger(mika)
  await expect(mikaMessenger.getByRole('button', { name: /Rook/ })).toHaveCount(1)
  await expect(laptopChat).toContainText('this is my phone')
  await expect(laptopChat).not.toContainText('Mika says:')
})

test('a friend added after linking shows on the other device, by mail', async ({ browser }) => {
  test.setTimeout(300_000)
  const laptop = await (await browser.newContext()).newPage()
  await laptop.goto('/')
  const laptopMessenger = await openMessenger(laptop)
  await laptopMessenger.getByRole('textbox', { name: 'Your name:' }).fill('Rook')
  await laptopMessenger.getByRole('button', { name: 'OK' }).click()
  await laptop
    .getByRole('dialog', { name: 'Make a Recovery Key' })
    .getByRole('button', { name: 'Later' })
    .click()

  // The phone is linked first, with no friends yet.
  await fileMenu(laptop, 'Link a Device...')
  const linkWindow = laptop.getByRole('dialog', { name: 'Link a Device' })
  const code = await linkWindow.locator('[data-link-code]').textContent()
  const phone = await (await browser.newContext()).newPage()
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
  await expect(await openMessenger(phone)).toContainText('Rook')

  // Then Mika becomes a friend on the laptop.
  await laptopMessenger.getByRole('button', { name: 'Add a Friend' }).click()
  const addFriend = laptop.getByRole('dialog', { name: 'Add a Friend' })
  await addFriend.getByRole('tab', { name: 'Quick code' }).click()
  const invite =
    (await addFriend.locator('[data-invite-link]').getAttribute('data-invite-link')) ?? ''
  const mika = await (await browser.newContext()).newPage()
  await mika.goto(invite.slice(invite.indexOf('/#') + 1))
  const mikaAdd = mika.getByRole('dialog', { name: 'Add a Friend' })
  await mikaAdd.getByRole('textbox', { name: 'Your name:' }).fill('Mika')
  await mikaAdd.getByRole('button', { name: 'OK' }).click()
  await mikaAdd.getByRole('button', { name: 'Ask to be friends' }).click()
  await addFriend.getByRole('button', { name: 'Add', exact: true }).click()
  const mikaChat = mika.getByRole('dialog', { name: 'Rook - Conversation' })
  await expect(mikaChat).toContainText('Mika and Rook became friends on')

  // Her pair secret reaches the phone only sealed to it, in the self mailbox. Each start looks
  // for mail: the phone asks for her card, the laptop sends it, and the phone takes it.
  await laptop.waitForTimeout(10_000)
  await phone.reload()
  await phone.waitForTimeout(25_000)
  await laptop.reload()
  await openMessenger(laptop)
  await laptop.waitForTimeout(25_000)
  await phone.reload()
  const phoneAgain = await openMessenger(phone)
  const mikaOnPhone = phoneAgain.getByRole('button', { name: /Mika/ })
  await expect(mikaOnPhone).toBeVisible()
  await mikaOnPhone.dblclick()
  const phoneChat = phone.getByRole('dialog', { name: 'Mika - Conversation' })
  const draft = phoneChat.getByRole('textbox', { name: 'Message to Mika' })
  await draft.fill('hello from the phone')
  await draft.press('Enter')
  await expect(mikaChat).toContainText('hello from the phone')

  // The phone closes. Mika answers while the laptop has the chat open, so it's read there; the
  // phone gets the answer by mail when it opens again, read as it was on the laptop.
  const phoneContext = phone.context()
  await phone.close()
  await messengerOf(laptop).getByRole('button', { name: /Mika/ }).dblclick()
  const mikaDraft = mikaChat.getByRole('textbox', { name: 'Message to Rook' })
  await mikaDraft.fill('answered while your phone slept')
  await mikaDraft.press('Enter')
  const laptopChat = laptop.getByRole('dialog', { name: 'Mika - Conversation' })
  await expect(laptopChat).toContainText('answered while your phone slept')
  // A chat change waits a minute before it's mailed, then a put to each Lighthouse.
  await laptop.waitForTimeout(80_000)
  const phoneBack = await phoneContext.newPage()
  await phoneBack.goto('/')
  const phoneBackMessenger = await openMessenger(phoneBack)
  const mikaBack = phoneBackMessenger.getByRole('button', { name: /Mika/ })
  await expect(mikaBack).toContainText('answered while your phone slept')
  await expect(mikaBack).not.toContainText('unread')
})
