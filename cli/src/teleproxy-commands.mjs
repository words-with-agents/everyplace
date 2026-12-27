export const poolCommand = async (...args) => (await import("@everyplace/teleproxy/commands")).poolCommand(...args)
export const serve = async (...args) => (await import("@everyplace/teleproxy/serve")).serve(...args)
export const recoverT3 = () => import("@everyplace/teleproxy/t3-recover")
export const ensureClaudeLauncher = async (...args) => (await import("@everyplace/teleproxy/claude")).ensureClaudeLauncher(...args)
