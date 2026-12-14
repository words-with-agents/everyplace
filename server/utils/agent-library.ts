import { and, eq, inArray, ne } from "drizzle-orm"
import { HTTPError } from "h3"
import * as v from "valibot"
import { everyplaceItems as items, everyplaceWorkspaces as spaces } from "../databases/default/everyplace.ts"
import { type Db, ownWorkspace, saveItem } from "./everyplace.ts"
import { skillLibrary } from "./skill-library.ts"
import type { SkillFolder } from "../../shared/skill-releases.ts"
import { ItemBody } from "./everyplace-schemas.ts"

type Access = typeof spaces.$inferSelect.agentAccess

export async function setAgentAccess(db: Db, userId: string, id: string, access: Access) {
  const [updated] = await db.update(spaces).set({ agentAccess: access })
    .where(and(eq(spaces.id, id), eq(spaces.userId, userId)))
    .returning({ access: spaces.agentAccess })
  if (!updated) throw new HTTPError({ status: 404, message: "No workspace with that id." })
  return updated
}

export function agentLibrary(db: Db, userId: string) {
  const visible = and(eq(spaces.userId, userId), ne(spaces.agentAccess, "off"))
  const summary = { id: items.id, kind: items.kind, name: items.name, version: items.version }
  const inSpace = (id: string) => and(visible, eq(spaces.id, id))
  async function proposalLibrary(id: string) {
    const workspace = await ownWorkspace(db, userId, id)
    if (workspace.agentAccess !== "publish") throw new HTTPError({ status: 403, message: "Publishing is disabled." })
    return skillLibrary(db, userId, id)
  }
  return {
    workspaces: () => db.select({ id: spaces.id, name: spaces.name, access: spaces.agentAccess })
      .from(spaces).where(visible),
    list: (id: string, kind: "content" | "connections") => db.select(summary)
      .from(items).innerJoin(spaces, eq(spaces.id, items.workspaceId))
      .where(and(inSpace(id), kind === "connections" ? eq(items.kind, "connection") : inArray(items.kind, ["skill", "instruction"])))
      .orderBy(items.name),
    async read(id: string, itemId: string) {
      const [item] = await db.select({ ...summary, body: items.body, files: items.files }).from(items)
        .innerJoin(spaces, eq(spaces.id, items.workspaceId))
        .where(and(inSpace(id), eq(items.id, itemId), inArray(items.kind, ["skill", "instruction"])))
      return item && { ...item, files: item.files ?? {} }
    },
    proposalBase: async (id: string, itemId: string) => (await proposalLibrary(id)).proposalBase(itemId),
    propose: async (id: string, proposal: SkillFolder & { itemId: string; version: number }) =>
      (await proposalLibrary(id)).run({ ...proposal, action: "propose" }),
    async publish(id: string, name: string, body: string, edit?: { itemId: string; version: number }, files?: Record<string, string>) {
      // Supporting files make a skill a release folder, the same record the web upload and the CLI publish write.
      if (files) {
        const library = await proposalLibrary(id)
        const { itemId } = await library.run({ action: "publish", name, body, files, ...edit && { itemId: edit.itemId, version: edit.version } })
        return { id: itemId, name, version: edit ? edit.version + 1 : 1 }
      }
      const workspace = await ownWorkspace(db, userId, id)
      if (workspace.agentAccess !== "publish") throw new HTTPError({ status: 403, message: "Publishing is disabled." })
      const input = v.parse(ItemBody, { kind: "skill", name, body, id: edit?.itemId, version: edit?.version })
      if (edit) {
        const [skill] = await db.select({ source: items.source }).from(items)
          .where(and(eq(items.workspaceId, id), eq(items.id, edit.itemId), eq(items.kind, "skill")))
        if (!skill) throw new HTTPError({ status: 404, message: "Skill unavailable." })
        input.source = skill.source
      }
      const saved = await saveItem(db, userId, id, input)
      return { id: saved.id, name: saved.name, version: saved.version }
    },
  }
}
