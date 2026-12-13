export function parseSkillRef(pin: string): { organization: string, name: string, version: number }

export function readSkill(pin: string, options?: {
  token?: string
  signal?: AbortSignal
}): Promise<{ revision: string, files: Record<string, string> }>
