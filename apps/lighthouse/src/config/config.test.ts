import { DEFAULT_LIMITS, DEFAULT_PUSH_SERVICES } from '@pigeon/lighthouse'
import { describe, expect, it } from 'vitest'
import { parseConfig } from './config.ts'

describe('the config', () => {
  it('needs a name and a URL, and fills in the rest', () => {
    expect(parseConfig('{"name":" Attic ","url":"wss://h.example.ts.net/"}', '/srv')).toEqual({
      name: 'Attic',
      url: 'wss://h.example.ts.net/',
      host: '0.0.0.0',
      port: 8787,
      keyFile: '/srv/lighthouse.key',
      database: '/srv/lighthouse.sqlite',
      pass: undefined,
      trustForwardedFor: false,
      limits: DEFAULT_LIMITS,
      pushServices: DEFAULT_PUSH_SERVICES,
    })
  })

  it('takes a list of push services, and an empty one turns push off', () => {
    const base = '"name":"A","url":"wss://a.example/"'
    expect(parseConfig(`{${base},"pushServices":["*.push.apple.com"]}`, '/').pushServices).toEqual([
      '*.push.apple.com',
    ])
    expect(parseConfig(`{${base},"pushServices":[]}`, '/').pushServices).toEqual([])
  })

  it('says which field is wrong, never guessing', () => {
    for (const [json, field] of [
      ['{"url":"wss://a.example/"}', '"name"'],
      ['{"name":"A"}', '"url"'],
      ['{"name":"A","url":"https://a.example/"}', '"url"'],
      ['{"name":"A","url":"wss://a.example/","port":70000}', '"port"'],
      ['{"name":"A","url":"wss://a.example/","limits":{"maxBytes":-1}}', '"maxBytes"'],
      ['{"name":"A","url":"wss://a.example/","pass":""}', '"pass"'],
      ['{"name":"A","url":"wss://a.example/","pushServices":"*"}', '"pushServices"'],
      ['{"name":"A","url":"wss://a.example/","pushServices":["10.0.0.1:80"]}', '"pushServices"'],
      ['{"name":"A","url":"wss://a.example/","pushServices":["*"]}', '"pushServices"'],
    ] as const)
      expect(() => parseConfig(json, '/')).toThrow(field)
  })
})
