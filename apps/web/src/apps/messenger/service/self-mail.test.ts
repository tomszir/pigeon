import { base32Encode, emptyDeviceLog, type LighthouseAddress } from '@pigeon/core'
import { fakeSigner } from '@pigeon/core/testing'
import { describe, expect, it } from 'vitest'
import { MAX_SHARED_REQUESTS, type OtherLink, SHARED_REQUESTS_BYTES } from './invite-links.ts'
import { MAX_SELF_INVITES, readSelfNews, selfNewsBody } from './self-mail.ts'

const rook = fakeSigner('rook').id
const address: LighthouseAddress = { id: fakeSigner('lh').id, name: 'Loft', url: 'wss://lh.test/' }

describe('self mail', () => {
  it('reads back what it wrote', () => {
    const news = {
      log: emptyDeviceLog(rook),
      keys: [],
      profile: { handle: 'Rook', message: 'hi', changedAt: 5 },
      lighthouses: { list: [address], changedAt: 7 },
    }
    expect(readSelfNews(rook, selfNewsBody(news))).toEqual(news)
  })

  it('takes nothing without a device log of your own identity', () => {
    expect(readSelfNews(rook, { keys: [] })).toBeUndefined()
    expect(readSelfNews(rook, { log: emptyDeviceLog(fakeSigner('mika').id), keys: [] })).toBe(
      undefined,
    )
    expect(readSelfNews(rook, [])).toBeUndefined()
  })

  it('leaves out a part that doesn’t hold, and keeps the rest', () => {
    const read = readSelfNews(rook, {
      log: emptyDeviceLog(rook),
      keys: [{ device: 1 }],
      profile: { handle: '  ', message: '', changedAt: 5 },
      lighthouses: { list: [address, address, address, address, address], changedAt: 7 },
    })
    expect(read).toEqual({
      log: emptyDeviceLog(rook),
      keys: [],
      profile: undefined,
      lighthouses: undefined,
    })
  })

  it('carries each invite link, and leaves out one that is not whole', () => {
    const link = {
      secret: base32Encode(new Uint8Array(16).fill(1)),
      owner: rook,
      expires: 9,
      uses: 5,
      used: 0,
      open: true,
      requests: [],
    }
    const news = { log: emptyDeviceLog(rook), keys: [], invites: [link] }
    expect(readSelfNews(rook, selfNewsBody(news))?.invites).toEqual([link])
    const off = { ...news, invites: [{ ...link, uses: 'five' }, link] }
    expect(readSelfNews(rook, selfNewsBody(off as never))?.invites).toEqual([link])
  })
})

describe('your links in the news', () => {
  it('fit one sealed letter with every link full of requests, within their budget', () => {
    const rook = fakeSigner('news:rook').id
    const asker = fakeSigner('news:asker').id
    const request = {
      identity: asker,
      name: 'n'.repeat(32),
      fingerprint: '7f3a 91c2 04be d817',
      at: 1_795_000_000_000,
      state: 'waiting' as const,
    }
    const perRequest = JSON.stringify(request).length + 1
    let budget = SHARED_REQUESTS_BYTES
    const invites: OtherLink[] = Array.from({ length: MAX_SELF_INVITES }, (_, i) => {
      const fits = Math.max(0, Math.min(MAX_SHARED_REQUESTS, Math.floor(budget / perRequest)))
      budget -= fits * perRequest
      return {
        secret: base32Encode(new Uint8Array(16).fill(i + 1)),
        owner: rook,
        expires: 1_795_000_000_000,
        uses: 25,
        used: 3,
        open: true,
        requests: Array.from({ length: fits }, (_, k) => ({ ...request, at: request.at + k })),
      }
    })
    const body = selfNewsBody({ log: emptyDeviceLog(rook), keys: [], invites })
    // A sealed letter takes about 44 KB of plaintext; the device log and keys need the rest.
    expect(JSON.stringify(body).length).toBeLessThan(32_000)
  })
})
