// Which chat a tapped notification opens (ADR-0068, #314): the worker tells an open Pigeon by a
// message, or opens it at `/?open=<chat>`, and the page opens that chat once the Messenger is up.
// The chat is a bell's `space` the worker's table held: a friend's chat id, or `space:<id>`.

/** The address query key that says which chat to open. */
export const OPEN_PARAM = 'open'
/** The `type` of the message the worker posts to an open Pigeon. */
export const OPEN_MESSAGE = 'pigeon-open'
/** The longest chat id a bell names (bell.ts). */
const MAX_CHAT = 128

const isChat = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_CHAT

/** The chat a notification's `data` names, if it names one. */
export function openOf(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { open } = data as Record<string, unknown>
  return isChat(open) ? open : undefined
}

export const openMessage = (chat: string) => ({ type: OPEN_MESSAGE, chat }) as const

/** The chat a message from the worker names, if it's one. */
export function chatOfMessage(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined
  const { type, chat } = data as Record<string, unknown>
  return type === OPEN_MESSAGE && isChat(chat) ? chat : undefined
}

export const openAddress = (chat: string) => `/?${OPEN_PARAM}=${encodeURIComponent(chat)}`
