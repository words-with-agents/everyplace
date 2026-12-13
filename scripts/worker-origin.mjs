// The hosted builds list the public domain first, then any aliases kept for existing clients.
export function workerOrigin({ routes }) {
  const domain = routes.find(route => route.custom_domain)
  if (!domain) throw new Error("The built Worker needs a custom domain to check MCP discovery.")
  return new URL(`https://${domain.pattern}`).origin
}
