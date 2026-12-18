/** Words With Agents' own Everyplace. Self-hosted builds put their VITEHUB_PUBLIC_URL wherever this appears. */
export const HOSTED_ORIGIN = "https://everyplace.dev"

/** @param {string} origin */
export const isHostedOrigin = (origin) => origin === HOSTED_ORIGIN

export const pairingOrigin = (server) => new URL(server).origin
