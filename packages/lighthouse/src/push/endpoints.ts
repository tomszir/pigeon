// Which push endpoints a Lighthouse sends to (ADR-0068): https on the default port, at a host on
// its list of push services, written the one way the URL parser writes it. So a client can't aim
// a Lighthouse at an address on its own network, or at anything but a push service.

/**
 * The push services a Lighthouse sends to unless its config says otherwise. `*.` takes any host
 * under the domain. Desktop Chrome's subscriptions are at `jmt17.google.com` (checked in #308),
 * older and other Chromes' at `fcm.googleapis.com`.
 */
export const DEFAULT_PUSH_SERVICES: readonly string[] = [
  '*.push.apple.com',
  'fcm.googleapis.com',
  '*.google.com',
  'updates.push.services.mozilla.com',
  '*.notify.windows.com',
]

/**
 * An endpoint as it's taken: `https://`, a host name of lowercase labels with no port or user,
 * and a path of URL characters with no fragment or dot segment. Each endpoint has one spelling, so no two
 * spellings of one endpoint can be registered apart.
 */
const ENDPOINT =
  /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])(\/[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]*)$/

/** The endpoint's host, if it's written as an endpoint is taken. */
/** A `.` or `..` path segment, written plainly or percent-encoded, which a URL parser removes. */
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?=\/|\?|$)/i

const hostOf = (endpoint: string): string | undefined => {
  const match = ENDPOINT.exec(endpoint)
  return match === null || DOT_SEGMENT.test(match[2] ?? '') ? undefined : match[1]
}

/** The endpoint's origin, which its VAPID tokens' `aud` names. */
export const pushOrigin = (endpoint: string): string => `https://${hostOf(endpoint) ?? ''}`

/** Whether `host` is `pattern`, or under it for a `*.` pattern. */
function matches(host: string, pattern: string): boolean {
  const rule = pattern.toLowerCase()
  if (!rule.startsWith('*.')) return host === rule
  const domain = rule.slice(1)
  return host.endsWith(domain) && host.length > domain.length
}

/** Whether a Lighthouse with these push services may send to `endpoint`. */
export function pushEndpointAllowed(endpoint: string, services: readonly string[]): boolean {
  const host = hostOf(endpoint)
  return host !== undefined && services.some((service) => matches(host, service))
}
