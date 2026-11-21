import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { Scheduler, type Host, type Timer } from "../scheduler"

const roots: string[] = []
const opened: Scheduler[] = []
afterEach(async () => {
  for (const scheduler of opened.splice(0)) await scheduler.close()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true })
})

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "timer-v2-"))
  roots.push(root)
  let now = 10_000
  const sent: Timer[] = []
  const host: Host = {
    eligible: async () => true,
    admit: async timer => { sent.push(timer); return { id: timer.messageID!, sessionID: timer.session, delivery: "queue", type: "synthetic", payload: { text: timer.text!, description: "Previously requested one-shot reminder", metadata: { timerID: timer.id, namespace: "", agent: timer.agent } } } },
  }
  const path = join(root, "store.sqlite")
  const open = () => { const scheduler = new Scheduler(path, host, () => now); opened.push(scheduler); return scheduler }
  return { scheduler: open(), open, host, sent, path, advance: (ms = 2000) => { now += ms } }
}

test("deadline, durable recovery, one-shot delivery and exact queue acknowledgement", async () => {
  const f = fixture()
  const t = f.scheduler.schedule("s", "/p", "build", 1, "review")
  await f.scheduler.tick()
  expect(f.sent).toHaveLength(0)
  await f.scheduler.close()
  f.advance()
  const next = f.open()
  await next.tick()
  await next.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].messageID).toStartWith("msg_")
  expect(f.sent[0].text).toContain(t.id)
  expect(next.list("s", "/p")[0].state).toBe("accepted")
})

test("status failures, busy sessions and moved/deleted sessions do not admit", async () => {
  const f = fixture()
  f.scheduler.schedule("s", "/p", "build", 1, "review")
  f.advance()
  f.host.eligible = async () => false
  await f.scheduler.tick()
  f.advance(6000)
  f.host.eligible = async () => { throw new Error("offline or moved") }
  await f.scheduler.tick()
  expect(f.sent).toHaveLength(0)
  f.advance(6000)
  f.host.eligible = async () => true
  await f.scheduler.tick()
  expect(f.sent).toHaveLength(1)
})

test("an acknowledgement lost after durable admission remains uncertain and never replays", async () => {
  const f = fixture()
  f.scheduler.schedule("s", "/p", "build", 1, "review")
  f.host.admit = async timer => { f.sent.push(timer); throw new Error("connection lost after commit") }
  f.advance()
  await f.scheduler.tick()
  await f.scheduler.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.scheduler.list("s", "/p")[0].state).toBe("uncertain")
})

test("incorrect or steer acknowledgements cannot be called accepted", async () => {
  const f = fixture()
  f.scheduler.schedule("s", "/p", "build", 1, "review")
  f.host.admit = async timer => ({ id: timer.messageID!, sessionID: timer.session, type: "synthetic", delivery: "steer", payload: { text: timer.text! } })
  f.advance()
  await f.scheduler.tick()
  expect(f.scheduler.list("s", "/p")[0].state).toBe("uncertain")
})

test("matching text with mismatched metadata remains uncertain", async () => {
  const f = fixture()
  f.scheduler.schedule("s", "/p", "build", 1, "review")
  f.host.admit = async timer => ({ id: timer.messageID!, sessionID: timer.session, type: "synthetic", delivery: "queue", payload: { text: timer.text!, metadata: { timerID: "wrong" } } })
  f.advance()
  await f.scheduler.tick()
  expect(f.scheduler.list("s", "/p")[0].state).toBe("uncertain")
})

test("close aborts a blocked eligibility check without admission and is idempotent", async () => {
  const f = fixture()
  f.scheduler.schedule("s", "/p", "build", 1, "review")
  f.advance()
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  f.host.eligible = async () => { await blocked; return true }
  const running = f.scheduler.tick()
  const closing = f.scheduler.close()
  release()
  await Promise.all([running, closing, f.scheduler.close()])
  expect(f.sent).toHaveLength(0)
})

test("atomic claims, session ownership, cancellation races and validation", async () => {
  const f = fixture()
  const t = f.scheduler.schedule("s", "/p", "build", 1, "review")
  expect(f.scheduler.cancel(t.id, "other", "/p")).toBe(false)
  expect(f.scheduler.list("s", "/other")).toEqual([])
  const other = f.open()
  f.advance()
  await Promise.all([other.tick(), f.scheduler.tick()])
  expect(f.sent).toHaveLength(1)
  expect(f.scheduler.cancel(t.id, "s", "/p")).toBe(false)
  const pending = f.scheduler.schedule("s", "/p", "build", 1, "cancel")
  f.host.eligible = async () => { f.scheduler.cancel(pending.id, "s", "/p"); return true }
  f.advance(6000)
  await other.tick()
  expect(f.sent).toHaveLength(1)
  for (const delay of [0, -1, 0.1, NaN, 2592001]) expect(() => f.scheduler.schedule("s", "/p", "build", delay, "ok")).toThrow()
  for (const reason of ["", "  ", "x".repeat(4001)]) expect(() => f.scheduler.schedule("s", "/p", "build", 1, reason)).toThrow()
})

test("an interrupted dispatch stays uncertain across restart, not pending", async () => {
  const f = fixture()
  const t = f.scheduler.schedule("s", "/p", "build", 1, "review")
  const db = new Database(f.path)
  db.query("UPDATE timers SET state = 'dispatching', updated = -200000 WHERE id = ?").run(t.id)
  db.close()
  f.advance()
  await f.scheduler.tick()
  expect(f.scheduler.list("s", "/p")[0].state).toBe("uncertain")
  expect(f.sent).toHaveLength(0)
})

test("legacy V1 database is refused rather than silently upgraded or activated", () => {
  const root = mkdtempSync(join(tmpdir(), "timer-v2-legacy-"))
  roots.push(root)
  const path = join(root, "legacy.sqlite")
  const db = new Database(path, { create: true })
  db.exec("CREATE TABLE timers (id TEXT PRIMARY KEY, state TEXT NOT NULL)")
  db.close()
  expect(() => new Scheduler(path, { eligible: async () => true, admit: async () => { throw new Error("never") } })).toThrow("no automatic V1 migration")
  const check = new Database(path)
  expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(0)
  check.close()
})

test("interrupted schema initialization rolls back timers and permits recovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "timer-v2-init-"))
  roots.push(root)
  const path = join(root, "store.sqlite")
  const host: Host = { eligible: async () => true, admit: async () => { throw new Error("not due") } }
  const original = Database.prototype.exec
  let interrupted = false
  Database.prototype.exec = function (...args: Parameters<Database["exec"]>) {
    if (!interrupted && String(args[0]).includes("CREATE TABLE IF NOT EXISTS timers")) {
      interrupted = true
      original.call(this, "CREATE TABLE timers (id TEXT PRIMARY KEY)")
      throw new Error("simulated crash after timers table")
    }
    return original.apply(this, args)
  }
  try {
    expect(() => new Scheduler(path, host)).toThrow("simulated crash")
  } finally {
    Database.prototype.exec = original
  }
  expect(interrupted).toBe(true)
  const check = new Database(path)
  expect(check.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'timers'").get()).toBeNull()
  expect(check.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(0)
  check.close()
  const recovered = new Scheduler(path, host)
  opened.push(recovered)
  expect(recovered.schedule("session", "/p", "build", 1, "resume").state).toBe("pending")
  const post = new Database(path)
  expect(post.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBe(2)
  post.close()
})

test("active quota and blocked-batch rotation leave later sessions eligible", async () => {
  const f = fixture()
  for (let i = 0; i < 20; i++) f.scheduler.schedule("quota", "/p", "build", 1, "review")
  expect(() => f.scheduler.schedule("quota", "/p", "build", 1, "review")).toThrow("20")
  for (let i = 0; i < 101; i++) f.scheduler.schedule(`blocked-${i}`, "/p", "build", 1, "review")
  f.host.eligible = async timer => timer.session === "blocked-100"
  f.advance()
  await f.scheduler.tick()
  await f.scheduler.tick()
  expect(f.sent.map(timer => timer.session)).toEqual(["blocked-100"])
})

test("same-session timers are serialized across scheduler instances", async () => {
  const f = fixture()
  f.scheduler.schedule("s", "/p", "build", 1, "first")
  f.scheduler.schedule("s", "/p", "build", 1, "second")
  const next = f.open()
  f.advance()
  await Promise.all([f.scheduler.tick(), next.tick()])
  expect(f.sent).toHaveLength(1)
  f.advance(6000)
  await next.tick()
  expect(f.sent).toHaveLength(2)
})
