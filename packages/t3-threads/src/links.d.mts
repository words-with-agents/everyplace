export interface ThreadRef {
  environmentId?: string
  threadId: string
}
export function parseThread(id: string): ThreadRef | null
export function threadLink(ref: ThreadRef): string
