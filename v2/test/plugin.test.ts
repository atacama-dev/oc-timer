import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { createTimerPlugin } from "../server"
import type { Scheduler } from "../scheduler"

const roots: string[] = []
const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true })
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "timer-adapter-"))
  roots.push(root)
  const tools = new Map<string, { input: Schema.Codec<any, any>; execute: (input: any, call: any) => Promise<{ content?: string }> }>()
  const approvals: unknown[] = []
  const admissions: any[] = []
  const agentListCalls: unknown[] = []
  let directory = "/project"
  let agent: string | undefined = "build"
  let defaultAgent = "build"
  let agentLocation = "/project"
  let selectedAvailable = true
  let selectedHidden = false
  let selectedMode: "primary" | "subagent" = "primary"
  let busy = false
  let now = 1000
  let scheduler!: Scheduler
  const session = {
    get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, projectID: "project", location: { directory }, agent,
      time: busy ? { busy: 100, idle: 50 } : { busy: 100, idle: 200 } }),
    synthetic: async (input: any) => {
      admissions.push(input)
      return { id: input.id, sessionID: input.sessionID, delivery: input.delivery, type: "synthetic",
        payload: { text: input.text, description: input.description, metadata: input.metadata }, time: { created: Date.now() } }
    },
  }
  const permission = { assert: async (input: unknown) => { approvals.push(input) } }
  const ctx = {
    options: { namespace: "isolated-test-server" },
    location: { directory: "/project", project: { id: "project", directory: "/project", canonical: "/project" } },
    session, permission,
    agent: { list: async (input: unknown) => { agentListCalls.push(input); return { location: { directory: agentLocation }, data: selectedAvailable ? [{ id: defaultAgent, mode: selectedMode, hidden: selectedHidden }] : [] } } },
    tool: { transform: async (register: (editor: any) => void) => {
      register({ add: (tool: any) => tools.set(tool.name, tool) })
      return { dispose: async () => {} }
    } },
  } as unknown as Parameters<Plugin.Plugin["setup"]>[0]
  const plugin = createTimerPlugin({ stateRoot: root, polling: false, now: () => now, onOpen: s => { scheduler = s } })
  const cleanup = await plugin.setup(ctx)
  if (cleanup) cleanups.push(cleanup)
  const call = { sessionID: "ses_1", agent: "build", messageID: "msg_1", id: "call_1", signal: new AbortController().signal }
  const run = async (name: string, input: any, context = call) => JSON.parse((await tools.get(name)!.execute(input, context)).content!)
  return { root, tools, run, approvals, admissions, agentListCalls, session, permission, call, scheduler, advance: (ms: number) => { now += ms }, setDirectory: (value: string) => { directory = value }, setAgent: (value: string | undefined) => { agent = value }, setDefault: (value: string) => { defaultAgent = value }, setAgentLocation: (value: string) => { agentLocation = value }, setSelectedAvailable: (value: boolean) => { selectedAvailable = value }, setSelectedHidden: (value: boolean) => { selectedHidden = value }, setSelectedMode: (value: "primary" | "subagent") => { selectedMode = value }, setBusy: (value: boolean) => { busy = value } }
}

test("implicit session agent verifies native invocation against the current selected default", async () => {
  const f = await fixture()
  f.setAgent(undefined)
  const timer = await f.run("wake_in", { delay_seconds: 1, reason: "default agent" })
  expect(timer.agent).toBe("build")
  expect(f.agentListCalls).toEqual([{ location: { directory: "/project" } }, { location: { directory: "/project" } }])
  expect(f.approvals).toHaveLength(1)
  expect((await f.run("wake_list", {}))[0].id).toBe(timer.id)
  f.advance(2000)
  await f.scheduler.tick()
  expect(f.admissions).toHaveLength(1)
  expect(f.admissions[0]).toMatchObject({ sessionID: "ses_1", delivery: "queue", resume: true })
  expect((await f.run("wake_list", {}))[0].state).toBe("accepted")
  const cancel = await f.run("wake_in", { delay_seconds: 60, reason: "cancel" })
  expect(await f.run("wake_cancel", { timer_id: cancel.id })).toEqual({ cancelled: true })
})

test("implicit agent rejects an invocation not matching the selected default before approval", async () => {
  const f = await fixture()
  f.setAgent(undefined)
  f.setDefault("reviewer")
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "wrong agent" })).rejects.toThrow("agent")
  expect(f.approvals).toHaveLength(0)
  expect(await f.run("wake_list", {}, { ...f.call, agent: "reviewer" })).toEqual([])
})

test("explicit persisted agent still rejects a mismatched native invocation", async () => {
  const f = await fixture()
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "wrong agent" }, { ...f.call, agent: "reviewer" })).rejects.toThrow("agent")
  expect(f.approvals).toHaveLength(0)
  expect(await f.run("wake_list", {})).toEqual([])
})

test("implicit agent fails closed without a selectable location-scoped default", async () => {
  const f = await fixture()
  f.setAgent(undefined)
  f.setSelectedAvailable(false)
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "missing" })).rejects.toThrow("default")
  f.setSelectedAvailable(true)
  f.setSelectedHidden(true)
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "hidden" })).rejects.toThrow("default")
  f.setSelectedHidden(false)
  f.setSelectedMode("subagent")
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "subagent" })).rejects.toThrow("default")
  expect(f.approvals).toHaveLength(0)
})

test("implicit default change, agent selection and session move fail closed at both boundaries", async () => {
  const f = await fixture()
  f.setAgent(undefined)
  f.permission.assert = async () => { f.setDefault("reviewer") }
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "changed during approval" })).rejects.toThrow()
  expect(f.approvals).toHaveLength(0)
  f.setDefault("build")
  f.permission.assert = async () => {}
  const t = await f.run("wake_in", { delay_seconds: 1, reason: "defer on drift" })
  f.setDefault("reviewer")
  f.advance(2000)
  await f.scheduler.tick()
  expect(f.admissions).toHaveLength(0)
  expect((await f.run("wake_list", {}, { ...f.call, agent: "reviewer" }))[0].state).toBe("pending")
  f.setDefault("build")
  f.setAgent("reviewer")
  f.advance(6000)
  await f.scheduler.tick()
  expect(f.admissions).toHaveLength(0)
  f.setAgent(undefined)
  f.setDirectory("/moved")
  f.advance(6000)
  await f.scheduler.tick()
  expect(f.admissions).toHaveLength(0)
  f.setDirectory("/project")
  f.setAgentLocation("/other")
  f.advance(6000)
  await f.scheduler.tick()
  expect(f.admissions).toHaveLength(0)
  f.setAgentLocation("/project")
  f.advance(6000)
  await f.scheduler.tick()
  expect(f.admissions).toHaveLength(1)
  expect(f.admissions[0].metadata.timerID).toBe(t.id)
})

test("real package Promise tool contract registers native identity and permission source", async () => {
  const f = await fixture()
  const decode = Schema.decodeUnknownSync(f.tools.get("wake_in")!.input)
  expect(decode({ delay_seconds: 1, reason: "Review work" })).toMatchObject({ delay_seconds: 1 })
  for (const delay_seconds of [0, 2592001, 1.5])
    expect(() => decode({ delay_seconds, reason: "x" })).toThrow()
  expect(() => decode({ delay_seconds: 1, reason: "x".repeat(4001) })).toThrow()
  const timer = await f.run("wake_in", { delay_seconds: 1, reason: "Review work" })
  expect(timer.session).toBe("ses_1")
  expect(timer.directory).toBe("/project")
  expect(f.approvals).toEqual([{
    sessionID: "ses_1", agent: "build", source: { type: "tool", messageID: "msg_1", id: "call_1" },
    action: "wake_in", resources: ["*"], save: ["*"], metadata: { delay_seconds: 1, reason: "Review work" },
  }])
  expect((await f.run("wake_list", {})).map((item: any) => item.id)).toEqual([timer.id])
  expect(await f.run("wake_cancel", { timer_id: timer.id }, { ...f.call, sessionID: "ses_other" })).toEqual({ cancelled: false })
  expect(await f.run("wake_cancel", { timer_id: timer.id })).toEqual({ cancelled: true })
  expect(f.admissions).toEqual([])
})

test("deny, cancellation, agent drift and placement drift never schedule", async () => {
  const f = await fixture()
  f.permission.assert = async () => { throw new Error("denied") }
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "x" })).rejects.toThrow("denied")
  expect(await f.run("wake_list", {})).toEqual([])
  f.permission.assert = async () => { f.setDirectory("/moved") }
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "x" })).rejects.toThrow()
  f.setDirectory("/project")
  f.permission.assert = async () => { f.setAgent("reviewer") }
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "x" })).rejects.toThrow()
  f.setAgent("build")
  f.permission.assert = async () => {}
  const aborted = new AbortController()
  aborted.abort()
  await expect(f.run("wake_in", { delay_seconds: 1, reason: "x" }, { ...f.call, signal: aborted.signal })).rejects.toThrow()
  expect(await f.run("wake_list", {})).toEqual([])
})

test("busy defers, stock synthetic uses explicit queue and fixed id", async () => {
  const f = await fixture()
  const timer = await f.run("wake_in", { delay_seconds: 1, reason: "x" })
  f.setBusy(true)
  f.advance(2000)
  await f.scheduler.tick()
  expect(f.admissions).toEqual([])
  f.setBusy(false)
  f.advance(6000)
  await f.scheduler.tick()
  expect(f.admissions).toHaveLength(1)
  expect(f.admissions[0]).toMatchObject({ sessionID: "ses_1", delivery: "queue", resume: true })
  expect(f.admissions[0].id).toStartWith("msg_")
  expect(f.admissions[0].text).toContain(timer.id)
  expect((await f.run("wake_list", {}))[0].state).toBe("accepted")
})

test("stock context rejects unconfigured namespace and unverifiable workspaces", async () => {
  const root = mkdtempSync(join(tmpdir(), "timer-v2-gate-"))
  roots.push(root)
  const plugin = createTimerPlugin({ stateRoot: root, polling: false })
  const fake = { options: {}, location: { directory: "/p", project: { id: "p", directory: "/p", canonical: "/p" } } }
  await expect(plugin.setup(fake as any)).rejects.toThrow("namespace")
  await expect(plugin.setup({ ...fake, options: { namespace: "server" }, location: { ...fake.location, workspaceID: "w" } } as any)).rejects.toThrow("default-workspace")
})
