export type Protocol = "messages" | "responses"
export type Payload = Record<string, unknown>

export interface TranslateOptions {
  maxTokens?: number
  messagesThinking?: "adaptive" | "manual"
  onDropped?: (path: string) => void
}

export class UnsupportedFeatureError extends Error {
  readonly path: string

  constructor(path: string) {
    super(`Unsupported protocol feature: ${path}`)
    this.name = "UnsupportedFeatureError"
    this.path = path
  }
}
