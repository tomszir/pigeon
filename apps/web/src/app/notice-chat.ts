// The chat a tapped notification opens (ADR-0068, #314): named by the service worker in the
// address when it opened Pigeon (`/?open=<chat>`), or in a message to a Pigeon already open
// (sw/notice-open.ts). Read once, then taken out of the address, as an invite link is.
import { chatOfMessage, OPEN_PARAM } from '../sw/notice-open.ts'

/** The chat the address names, taken out of it. */
export function takeChatFromAddress(): string | undefined {
  const params = new URLSearchParams(location.search)
  const chat = params.get(OPEN_PARAM)
  if (chat === null) return undefined
  params.delete(OPEN_PARAM)
  const search = params.toString()
  history.replaceState(
    history.state,
    '',
    `${location.pathname}${search === '' ? '' : `?${search}`}${location.hash}`,
  )
  return chatOfMessage({ type: 'pigeon-open', chat })
}

/** Calls `open` for each chat the service worker names while Pigeon is open; returns a stop. */
export function listenForChats(open: (chat: string) => void): () => void {
  const container = typeof navigator === 'undefined' ? undefined : navigator.serviceWorker
  if (container === undefined) return () => undefined
  const heard = (event: MessageEvent) => {
    const chat = chatOfMessage(event.data)
    if (chat !== undefined) open(chat)
  }
  container.addEventListener('message', heard)
  return () => container.removeEventListener('message', heard)
}
