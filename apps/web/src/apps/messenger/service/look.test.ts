// One look at one Lighthouse with more tags than one list takes, run through every case in
// `./look-cases.ts`: every small store over three tags in two lists, every way a sender can put
// while the look reads, and a Lighthouse that stops answering a list or a get partway.
import { describe, expect, it } from 'vitest'
import { MAX_LOOK_ITEMS, MAX_LOOK_PAGES, readLighthouse } from './look.ts'
import { checkLooks, FETCH_RULES, type LookWith, modelLook } from './look-cases.ts'

/**
 * The look the mailbox makes, through the model's Lighthouse: it gets every blob listed under its
 * tags, takes and drops what's its own, and stops at a blob it can't get.
 */
const implementation: LookWith = async (lighthouse, tags, cursor, taken, limits) => {
  const have = new Set(taken)
  const result = await readLighthouse(
    tags,
    cursor,
    async (chunk, from) => lighthouse.list(chunk, from),
    async (item) => {
      if (!tags.includes(item.tag)) return { kind: 'done' }
      const got = lighthouse.get(item.id)
      if (got === undefined) return { kind: 'failed' }
      if (got !== 'gone' && got.mine) {
        have.add(got.id)
        lighthouse.drop(got.id)
      }
      return { kind: 'done' }
    },
    {
      tagsPerList: limits.tagsPerList,
      ...(limits.maxPages === undefined ? {} : { maxPages: limits.maxPages }),
    },
  )
  return {
    taken: [...have].sort(),
    // The mailbox saves the cursor of a look that finished, or one that stopped at its cap.
    cursor: result.complete || result.capped ? result.cursor : cursor,
    complete: result.complete,
    // It moves a Lighthouse's days on only with a look that finished.
    movesDays: result.complete,
  }
}

describe('a look over several lists', () => {
  it('passes every case of the model’s look', async () => {
    const { found, cases } = await checkLooks(implementation)
    expect(found).toBeUndefined()
    expect(cases).toBeGreaterThan(400_000)
  }, 120_000)

  it('runs cases that tell the model’s planted defects from the design', async () => {
    for (const defect of [
      { savesLeast: false },
      { provesFinished: false },
      { stopsAtFailedGet: false },
      { keepsDaysWhenUnfinished: false },
      { savesAtCap: false },
      { settlesAtCap: false },
    ])
      expect((await checkLooks(modelLook({ ...FETCH_RULES, ...defect }))).found).toBeDefined()
  }, 120_000)

  it('saves nothing when a blob can’t be got, or one is left for the next look', async () => {
    for (const outcome of ['failed', 'held'] as const) {
      const result = await readLighthouse(
        ['a'],
        7,
        async () => ({ items: [{ id: 'b', tag: 'a', size: 1 }], cursor: 9, more: false }),
        async () => ({ kind: outcome }),
      )
      expect(result.complete).toBe(false)
    }
  })

  describe('a Lighthouse that lists without end', () => {
    it('is read to the item cap, and the rest is left for the next look', async () => {
      let next = 0
      let handled = 0
      const result = await readLighthouse(
        ['a'],
        0,
        async () => ({
          items: Array.from({ length: 256 }, () => ({ id: `b${++next}`, tag: 'a', size: 1 })),
          cursor: next,
          more: true,
        }),
        async () => {
          handled += 1
          return { kind: 'done' }
        },
      )
      // Checked after a page, so at most one page over; and it saves how far it read.
      expect(handled).toBeGreaterThanOrEqual(MAX_LOOK_ITEMS)
      expect(handled).toBeLessThan(MAX_LOOK_ITEMS + 256)
      expect(result).toMatchObject({ complete: false, capped: true, cursor: next })
    })

    it('is read to the page cap when it lists nothing and says there is more', async () => {
      let asked = 0
      const result = await readLighthouse(
        ['a'],
        0,
        async () => ({ items: [], cursor: ++asked, more: true }),
        async () => ({ kind: 'done' }),
      )
      expect(asked).toBe(MAX_LOOK_PAGES)
      expect(result).toMatchObject({ complete: false, capped: true, cursor: asked })
    })

    it('finishes a list of exactly the cap, which is not endless', async () => {
      const result = await readLighthouse(
        ['a'],
        0,
        async () => ({
          items: Array.from({ length: 4 }, (_, i) => ({ id: `b${i}`, tag: 'a', size: 1 })),
          cursor: 4,
          more: false,
        }),
        async () => ({ kind: 'done' }),
        { maxItems: 4 },
      )
      expect(result).toMatchObject({ complete: true, capped: false, cursor: 4 })
    })

    it('saves nothing past a blob that was left for later', async () => {
      const result = await readLighthouse(
        ['a'],
        3,
        async (_tags, from) => ({
          items: [{ id: `b${from}`, tag: 'a', size: 1 }],
          cursor: from + 1,
          more: true,
        }),
        async () => ({ kind: 'held' }),
        { maxPages: 2 },
      )
      expect(result).toMatchObject({ complete: false, capped: true, cursor: 3 })
    })

    it('goes on from where a capped look read, over blobs that stay listed', async () => {
      // 3000 blobs that stay listed after this device takes them, as when another device of the
      // same person hasn't dropped its copy: a look that saved nothing at its cap would read the
      // first 1000 every time.
      const total = 3000
      const all = Array.from({ length: total }, (_, i) => ({ id: `b${i + 1}`, tag: 'a', size: 1 }))
      let cursor = 0
      const got = new Set<string>()
      let looks = 0
      for (let done = false; !done && looks < 10; looks++) {
        const result = await readLighthouse(
          ['a'],
          cursor,
          async (_tags, from) => {
            const page = all.slice(from, from + 256)
            return { items: page, cursor: from + page.length, more: from + page.length < total }
          },
          async (one) => {
            got.add(one.id)
            return { kind: 'done' }
          },
        )
        cursor = result.cursor
        done = result.complete
      }
      expect(got.size).toBe(total)
      expect(looks).toBe(3)
    })
  })
})
