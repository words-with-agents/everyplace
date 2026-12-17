export type Protocol = "messages" | "responses" | "gemini" | "pi"
export type Payload = Record<string, unknown>

export interface TranslateOptions {
  /** Fallback when a request or stream carries its model outside the payload. */
  model?: string
  /** API and provider metadata for Pi assistant messages. */
  pi?: { api: string, provider: string }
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
