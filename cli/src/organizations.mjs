import { SKILL_NAME } from "./files.mjs"

export const ORG_HELP = `Manage organizations with everyplace org <command> --workspace <id> [--server <url>] [--json]

  list                                 organizations and pending invitations
  create <slug>                        create an organization you own
  accept <invitation>                  join an organization
  members --org <slug>                 list members, pending invitations and agent tokens
  invite <email> [role] --org <slug>    invite a colleague (default role: member)
  cancel <invitation> --org <slug>     cancel an invitation
  role <member-id> <role> --org <slug> change a member's role
  remove <member-id> --org <slug>      remove a member

Roles are owner, admin and member. Use everyplace skills list --org <slug> for releases.
Set EVERYPLACE_ORG_TOKEN to an organization management token. EVERYPLACE_WORKSPACE
and EVERYPLACE_SERVER supply defaults. Preview changes locally, then repeat with --yes.`

export function organizationSlug(slug) {
  if (!SKILL_NAME.test(slug) || slug.length > 63) throw new Error("Use a lowercase organization slug with single hyphens.")
  return slug
}

export function organizationRequest(args, slug) {
  const [action, id, role] = args
  if (!slug) {
    if (action === "list" && args.length === 1) return { action }
    if (action === "create" && args.length === 2) return { action, slug: organizationSlug(id) }
    if (action === "accept" && args.length === 2) return { action, invitationId: id }
  } else {
    if (action === "members" && args.length === 1) return { action, slug }
    if (action === "remove" && args.length === 2) return { action, slug, memberId: id }
    if (action === "cancel" && args.length === 2) return { action, slug, invitationId: id }
    const validRole = ["owner", "admin", "member"].includes(role)
    if (action === "role" && args.length === 3 && validRole) return { action, slug, memberId: id, role }
    if (action === "invite" && (args.length === 2 || (args.length === 3 && validRole))) {
      return { action, slug, email: id, role: role ?? "member" }
    }
  }
  throw new Error("Check the command and organization with everyplace org --help.")
}

export function organizationInstall(args, { org, version }) {
  const [action, target] = args
  if (action !== "install" && action !== "update") return
  if (!org && target !== undefined && !target.includes("/")) return
  if (args.length > 2 || (action === "update" && version !== undefined)) {
    throw new Error("Use install <org>/<name> [--version N] or update [<org>/<name>].")
  }
  if (action === "update" && args.length === 1) return { action, slug: org }
  const [slug, name, extra] = org ? [org, target] : (target ?? "").split("/")
  if (!name || !SKILL_NAME.test(name) || name.length > 64 || extra !== undefined) throw new Error("Use an organization and skill name like quiver/review.")
  return { action, slug: organizationSlug(slug), name, version }
}

export function describeOrganization(action, result, print) {
  if (action === "list") {
    if (!result.organizations.length && !result.invitations.length) print("No organizations or invitations.")
    for (const org of result.organizations) print(`${org.slug} · ${org.role}`)
    for (const invite of result.invitations) print(`${invite.id}  Invitation to ${invite.slug} from ${invite.from} · ${invite.role}`)
  } else if (action === "members") {
    for (const member of result.members) print(`${member.id}  ${member.email} · ${member.role}${member.id === result.selfId ? " · you" : ""}`)
    for (const invite of result.invitations) print(`${invite.id}  Invited ${invite.email} · ${invite.role}`)
    for (const token of result.tokens) print(`${token.id}  ${token.name} · ${token.itemIds.join(", ")}`)
  } else if (action === "create") {
    print(`${result.slug} · ${result.role}`)
  } else if (action === "update") {
    if (!result.updated.length) print("No updates.")
    for (const row of result.updated) print(`${row.itemId}  ${row.slug}/${row.name} v${row.version}`)
  } else if (action === "install") {
    print(`${result.itemId}  Installed v${result.version}. Use everyplace skills target to select a computer and agent.`)
  } else {
    print("Saved.")
  }
}
