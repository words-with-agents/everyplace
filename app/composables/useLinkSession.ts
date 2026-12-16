import type { StreamCursor } from "fleetlink/stream"
import { sendRefusal } from "../utils/link-status"
import { applyStream, emptyTranscript, unsettled, type PendingSend } from "../utils/link-transcript"
import { useLinkMachines, type LinkFailure } from "./useLinkMachines"

export interface SessionTarget { machineId: string, sessionId: string }

/** One session's transcript, live: the tail, then each new message once, and sends that wait for their echo. */
export function useLinkSession(target: Ref<SessionTarget | null>) {
  const link = useLinkMachines()
  const transcript = shallowRef(emptyTranscript())
  const waiting = ref<PendingSend[]>([])

  // A reconnect replaces the connection; the new one resumes the same session after the last event shown.
  let resume: { key: string, cursor: StreamCursor | null } | null = null
  watch([target, () => link.connection(target.value?.machineId)], ([next, connection], _, onCleanup) => {
    const key = next && `${next.machineId}/${next.sessionId}`
    const cursor = resume?.key === key ? resume.cursor : null
    if (!cursor) {
      transcript.value = emptyTranscript()
      waiting.value = []
    }
    if (!next || !connection) return
    const topic = `session:${next.sessionId}`
    const stop = connection.subscribe(topic, (message) => {
      transcript.value = applyStream(transcript.value, message, Date.now())
      // Drop answered sends for good: a snapshot after a gap brings their lines back without the trace id.
      if (message.kind === "event") waiting.value = unsettled(waiting.value, transcript.value.entries)
      link.answered(next.machineId)
      const shown = message.kind === "event" ? transcript.value.entries.at(-1)?.writtenToShownMs : undefined
      if (shown !== undefined) link.checks.writtenToShownMs = [...link.checks.writtenToShownMs.slice(-19), shown]
    }, { cursor })
    onCleanup(() => {
      resume = { key: key!, cursor: connection.cursor(topic) }
      stop()
    })
  }, { immediate: true })

  /** Resolves with the failure when the machine refused, so the caller can keep the text. */
  async function send(text: string): Promise<LinkFailure | null> {
    const at = target.value
    if (!at) return null
    const id = crypto.randomUUID()
    const settle = (patch: Partial<PendingSend>) => {
      waiting.value = waiting.value.map(item => item.id === id ? { ...item, ...patch } : item)
    }
    try {
      const { result } = await link.request<{ accepted: true, via: string }>(at.machineId, "session.send", { id: at.sessionId, text }, {
        name: "page.send",
        started: traceId => void (waiting.value = [...waiting.value, { id, text, traceId, state: "pending" }]),
      })
      settle({ via: result.via })
      return null
    } catch (error) {
      const failure = error as LinkFailure
      settle({ state: "failed", code: failure.code, ...(failure.host && { reason: sendRefusal(failure.code) ?? failure.message }) })
      return failure
    }
  }

  return { transcript, waiting, send }
}
