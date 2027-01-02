import type { StreamCursor } from "fleetlink/stream"
import { sendRefusal } from "../utils/link-status"
import { createTranscriptStream, type PendingSend, type Row, type Transcript } from "../utils/link-transcript"
import { useLinkMachines, type LinkFailure } from "./useLinkMachines"

export interface SessionTarget { machineId: string, sessionId: string }

/** One session's transcript, live: the tail, then each new message once, and sends that wait for their echo. */
export function useLinkSession(target: Ref<SessionTarget | null>) {
  const link = useLinkMachines()
  const stream = createTranscriptStream()
  const transcript = shallowRef<Transcript>(stream.state)
  const rows = shallowRef<{ items: readonly Row[] }>({ items: stream.rows })
  const waiting = ref<PendingSend[]>([])

  // A reconnect replaces the connection; the new one resumes the same session after the last event shown.
  let resume: { key: string, cursor: StreamCursor | null } | null = null
  watch([target, () => link.connection(target.value?.machineId)], ([next, connection], _, onCleanup) => {
    const key = next && `${next.machineId}/${next.sessionId}`
    const cursor = resume && resume.key === key ? resume.cursor : null
    if (!cursor) {
      stream.reset()
      transcript.value = stream.state
      rows.value = { items: stream.rows }
      waiting.value = []
      if (!next) resume = null
    }
    if (!next || !connection) return
    const topic = `session:${next.sessionId}`
    const stop = connection.subscribe(topic, (message) => {
      const update = stream.apply(message, Date.now())
      if (update.changed) transcript.value = stream.state
      if (update.rowsChanged) rows.value = { items: stream.rows }
      // Drop answered sends for good: a snapshot after a gap brings their lines back without the trace id.
      if (message.kind === "event" && waiting.value.length) {
        const nextWaiting = stream.unsettled(waiting.value)
        if (nextWaiting.length !== waiting.value.length) waiting.value = nextWaiting
      }
      link.answered(next.machineId)
      if (update.writtenToShownMs !== undefined) link.checks.writtenToShownMs = [...link.checks.writtenToShownMs.slice(-19), update.writtenToShownMs]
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

  return { transcript, rows, waiting, send }
}
