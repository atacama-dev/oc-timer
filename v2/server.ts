import { Plugin } from "@opencode/plugin"
import { Schema } from "effect"
import { createHash } from "node:crypto"
import { chmodSync, lstatSync, mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { Scheduler, type Timer } from "./scheduler"

// Constructor-only controls for isolated tests. Plugin options never disable polling.
export function createTimerPlugin(control?: {
  stateRoot: string
  polling?: boolean
  now?: () => number
  onOpen?: (scheduler: Scheduler) => void
}) {
  return Plugin.define({
    id: "oc-timer",
    async setup(ctx) {
      const namespace = ctx.options.namespace
      if (typeof namespace !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(namespace))
        throw new Error("oc-timer V2 requires a stable, unique per-server namespace option")
      const location = ctx.location
      // The stock public session.get response strips workspaceID, so a non-default
      // workspace cannot be checked against this location without a private host API.
      if (location.workspaceID !== undefined || !isAbsolute(location.directory) ||
          !isAbsolute(location.project.directory) || !isAbsolute(location.project.canonical))
        throw new Error("oc-timer V2 requires an absolute default-workspace Location")
      const root = control?.stateRoot ?? join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "oc-timer-v2")
      mkdirSync(root, { recursive: true, mode: 0o700 })
      if (!lstatSync(root).isDirectory()) throw new Error("Timer state root must be a real directory")
      chmodSync(root, 0o700)
      const key = JSON.stringify([namespace, location.project.id, location.project.directory, location.project.canonical, location.directory])
      const file = join(root, `${createHash("sha256").update(key).digest("hex")}.sqlite`)
      const controller = new AbortController()
      const requestSignal = (signal?: AbortSignal) => AbortSignal.any([
        controller.signal, AbortSignal.timeout(15_000), ...(signal ? [signal] : []),
      ])
      const owner = async (sessionID: string, agent: string, signal?: AbortSignal) => {
        signal?.throwIfAborted()
        controller.signal.throwIfAborted()
        const session = await ctx.session.get({ sessionID }, { signal: requestSignal(signal) })
        controller.signal.throwIfAborted()
        signal?.throwIfAborted()
        if (session.id !== sessionID || session.location.directory !== location.directory ||
            session.projectID !== location.project.id || session.revert)
          throw new Error("Session placement or execution agent changed/unavailable")
        if (session.agent !== undefined) {
          if (session.agent !== agent) throw new Error("Session execution agent changed/unavailable")
        } else {
          // Agent.Service.list puts the selected default first in stock 2.3.2.
          // An implicit session must match that selectable agent, not any agent in the list.
          const agents = await ctx.agent.list({ location: { directory: location.directory } }, { signal: requestSignal(signal) })
          controller.signal.throwIfAborted()
          signal?.throwIfAborted()
          const selected = agents.data[0]
          if (agents.location.directory !== location.directory || !selected || selected.id !== agent ||
              selected.mode === "subagent" || selected.hidden)
            throw new Error("Session default execution agent changed/unavailable")
        }
        return session
      }
      const host = {
        eligible: async (timer: Timer) => {
          const session = await owner(timer.session, timer.agent)
          return !(session.time.busy !== undefined && session.time.busy > (session.time.idle ?? -Infinity))
        },
        admit: async (timer: Timer) => {
          if (!timer.messageID || !timer.text) throw new Error("Frozen admission missing")
          await owner(timer.session, timer.agent)
          return ctx.session.synthetic({ sessionID: timer.session, id: timer.messageID, text: timer.text,
            description: "Previously requested one-shot reminder", delivery: "queue", resume: true,
            metadata: { timerID: timer.id, namespace, agent: timer.agent } }, { signal: requestSignal() })
        },
        stop: () => controller.abort(new Error("Timer plugin unloaded")),
      }
      const scheduler = new Scheduler(file, host, control?.now, namespace)
      chmodSync(file, 0o600)
      try {
        control?.onOpen?.(scheduler)
        const registration = await ctx.tool.transform(editor => {
          editor.add({ name: "wake_in", description: "Schedule a persistent, one-shot reminder for this session after 1–2592000 seconds. Requires native permission; the server and plugin must be running.",
            input: Schema.Struct({ delay_seconds: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 2592000 }))), reason: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(4000))) }),
            options: { codemode: false },
            execute: async (input, invocation) => {
              if (!input.reason.trim()) throw new Error("reason must contain non-whitespace text")
              await owner(invocation.sessionID, invocation.agent, invocation.signal)
              await ctx.permission.assert({ sessionID: invocation.sessionID, agent: invocation.agent,
                source: { type: "tool", messageID: invocation.messageID, id: invocation.id },
                action: "wake_in", resources: ["*"], save: ["*"],
                metadata: { delay_seconds: input.delay_seconds, reason: input.reason } })
              invocation.signal.throwIfAborted()
              await owner(invocation.sessionID, invocation.agent, invocation.signal)
              invocation.signal.throwIfAborted()
              return { content: JSON.stringify(scheduler.schedule(invocation.sessionID, location.directory, invocation.agent, input.delay_seconds, input.reason)) }
            },
          })
          editor.add({ name: "wake_list", description: "List this session's last 100 timers and delivery states.", input: Schema.Struct({}), options: { codemode: false },
            execute: async (_input, invocation) => {
              await owner(invocation.sessionID, invocation.agent, invocation.signal)
              return { content: JSON.stringify(scheduler.list(invocation.sessionID, location.directory)) }
            },
          })
          editor.add({ name: "wake_cancel", description: "Cancel a pending timer in this session; dispatched work cannot be recalled.",
            input: Schema.Struct({ timer_id: Schema.String.pipe(Schema.check(Schema.isUUID())) }), options: { codemode: false },
            execute: async (input, invocation) => {
              await owner(invocation.sessionID, invocation.agent, invocation.signal)
              invocation.signal.throwIfAborted()
              return { content: JSON.stringify({ cancelled: scheduler.cancel(input.timer_id, invocation.sessionID, location.directory) }) }
            },
          })
        })
        if (control?.polling !== false) scheduler.start()
        return async () => { try { await registration.dispose() } finally { await scheduler.close() } }
      } catch (error) { await scheduler.close(); throw error }
    },
  })
}

export default createTimerPlugin()
