/** Words With Agents' own Everyplace. Self-hosted builds put their VITEHUB_PUBLIC_URL wherever this appears. */
export const HOSTED_ORIGIN = "https://everyplace.dev"
export const LEGACY_HOSTED_ORIGIN = "https://loadout.wordswithagents.com"

/** @param {string} origin */
export const isHostedOrigin = (origin) => origin === HOSTED_ORIGIN || origin === LEGACY_HOSTED_ORIGIN

export function pairingOrigin(server) {
  const { origin } = new URL(server)
  return isHostedOrigin(origin) ? HOSTED_ORIGIN : origin
}
