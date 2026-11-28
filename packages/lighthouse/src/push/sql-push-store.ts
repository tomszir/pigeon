// A PushStore over SQL, on the same SqlDatabase as the mail store, in tables of its own: one row
// per subscription, and one per tag print it hears about, so a put finds its subscriptions by
// index. Every method runs its statements with no await between them.
import type { SqlDatabase, SqlValue } from '../store/sql-store.ts'
import type { PushStore, PushToken, StoredPush } from './push-store.ts'

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    key TEXT NOT NULL,
    tokens TEXT NOT NULL,
    drop_hash TEXT NOT NULL UNIQUE,
    until INTEGER NOT NULL,
    tag_count INTEGER NOT NULL,
    failures INTEGER NOT NULL DEFAULT 0
  )`,
  'CREATE INDEX IF NOT EXISTS push_subscriptions_by_until ON push_subscriptions (until)',
  `CREATE TABLE IF NOT EXISTS push_tags (
    print TEXT NOT NULL,
    endpoint TEXT NOT NULL,
    PRIMARY KEY (print, endpoint)
  )`,
  'CREATE INDEX IF NOT EXISTS push_tags_by_endpoint ON push_tags (endpoint)',
]

type Row = Readonly<Record<string, SqlValue>>

const num = (value: SqlValue | undefined): number => Number(value ?? 0)
const text = (value: SqlValue | undefined): string => String(value ?? '')

export function createSqlPushStore(db: SqlDatabase): PushStore {
  for (const statement of SCHEMA) db.exec(statement)
  const tagsOf = (endpoint: string) =>
    db
      .exec('SELECT print FROM push_tags WHERE endpoint = ? ORDER BY print', endpoint)
      .rows.map((row) => text(row['print']))
  const toPush = (row: Row): StoredPush => {
    const endpoint = text(row['endpoint'])
    return {
      endpoint,
      p256dh: text(row['p256dh']),
      auth: text(row['auth']),
      key: text(row['key']),
      tokens: JSON.parse(text(row['tokens'])) as PushToken[],
      drop: text(row['drop_hash']),
      until: num(row['until']),
      tags: tagsOf(endpoint),
      failures: num(row['failures']),
    }
  }
  const remove = (endpoint: string) => {
    db.exec('DELETE FROM push_tags WHERE endpoint = ?', endpoint)
    return db.exec('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint).changes > 0
  }

  return {
    async get(endpoint, now) {
      const row = db.exec(
        'SELECT * FROM push_subscriptions WHERE endpoint = ? AND until > ?',
        endpoint,
        now,
      ).rows[0]
      return row === undefined ? undefined : toPush(row)
    },
    async byDrop(drop, now) {
      const row = db.exec(
        'SELECT * FROM push_subscriptions WHERE drop_hash = ? AND until > ?',
        drop,
        now,
      ).rows[0]
      return row === undefined ? undefined : toPush(row)
    },
    async set(push) {
      remove(push.endpoint)
      const other = db.exec(
        'SELECT endpoint FROM push_subscriptions WHERE drop_hash = ?',
        push.drop,
      ).rows[0]
      if (other !== undefined) remove(text(other['endpoint']))
      db.exec(
        'INSERT INTO push_subscriptions (endpoint, p256dh, auth, key, tokens, drop_hash, until, tag_count, failures) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        push.endpoint,
        push.p256dh,
        push.auth,
        push.key,
        JSON.stringify(push.tokens),
        push.drop,
        push.until,
        push.tags.length,
        push.failures,
      )
      // One statement for every print: one write, never half a set.
      db.exec(
        'INSERT INTO push_tags (print, endpoint) SELECT DISTINCT value, ? FROM json_each(?)',
        push.endpoint,
        JSON.stringify(push.tags),
      )
    },
    async remove(endpoint) {
      return remove(endpoint)
    },
    async on(print, now) {
      return db
        .exec(
          'SELECT s.* FROM push_tags t JOIN push_subscriptions s ON s.endpoint = t.endpoint WHERE t.print = ? AND s.until > ? ORDER BY s.endpoint',
          print,
          now,
        )
        .rows.map(toPush)
    },
    async setFailures(endpoint, failures) {
      db.exec('UPDATE push_subscriptions SET failures = ? WHERE endpoint = ?', failures, endpoint)
    },
    async tags(now) {
      return num(
        db.exec(
          'SELECT COALESCE(SUM(tag_count), 0) AS n FROM push_subscriptions WHERE until > ?',
          now,
        ).rows[0]?.['n'],
      )
    },
    async expire(now) {
      db.exec(
        'DELETE FROM push_tags WHERE endpoint IN (SELECT endpoint FROM push_subscriptions WHERE until <= ?)',
        now,
      )
      return db.exec('DELETE FROM push_subscriptions WHERE until <= ?', now).changes
    },
  }
}
