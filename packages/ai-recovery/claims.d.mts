export function openQuotaClaims(home: string, now?: number): {
  held(thread: string): boolean
  claim(run: string, thread?: string): boolean
  release(run: string): void
  close(): void
}
