/**
 * Cloud task queue parsing: project the gateway `pollTasks` response body into
 * typed `TaskSummary` rows, dropping malformed entries. The gateway wraps its
 * body in the `{ code, message, data }` envelope, so the rows live under
 * `body.data.tasks`.
 *
 * @module @ytpo-ai/rock-tasks/tasks
 */
import type { TaskHistoryEntry, TaskSkill, TaskSummary } from './types.ts'

/** Project a parsed gateway body (`{ data: { tasks: [...] } }`) into typed summaries. */
export function tasksFrom(body: unknown): TaskSummary[] {
  if (typeof body !== 'object' || body === null) return []
  const envelope = (body as { data?: { tasks?: unknown } }).data
  const tasks = envelope?.tasks
  if (!Array.isArray(tasks)) return []
  const rows: TaskSummary[] = []
  for (const raw of tasks) {
    const row = summaryFrom(raw)
    if (row !== null) rows.push(row)
  }
  return rows
}

/** Project one gateway body (`{ data: { ...task } }`) into a summary, or null when malformed. */
export function taskFrom(body: unknown): TaskSummary | null {
  if (typeof body !== 'object' || body === null) return null
  const envelope = (body as { data?: unknown }).data
  return summaryFrom(envelope ?? body)
}

/** Project one task entry, or null when it lacks a string id. */
export function summaryFrom(raw: unknown): TaskSummary | null {
  if (typeof raw !== 'object' || raw === null) return null
  const t = raw as Record<string, unknown>
  const id = typeof t.id === 'string' ? t.id : ''
  if (id.length === 0) return null
  const skills = parseTaskSkills(t)
  const tags = parseTaskTags(t)
  const history = parseTaskHistory(t)
  return {
    id,
    type: typeof t.type === 'string' ? t.type : '',
    ...(typeof t.number === 'string' ? { number: t.number } : {}),
    title: typeof t.title === 'string' ? t.title : '',
    description: typeof t.description === 'string' ? t.description : '',
    status: typeof t.status === 'string' ? t.status : '',
    executorId: typeof t.executorId === 'string' ? t.executorId : '',
    ...(typeof t.resolution === 'string' ? { resolution: t.resolution } : {}),
    ...(typeof t.assignee === 'string' ? { assignee: t.assignee } : {}),
    ...(typeof t.projectId === 'string' ? { projectId: t.projectId } : {}),
    ...(typeof t.parentId === 'string' ? { parentId: t.parentId } : {}),
    ...(typeof t.planId === 'string' ? { planId: t.planId } : {}),
    ...(typeof t.groupSlug === 'string' ? { groupSlug: t.groupSlug } : {}),
    ...(typeof t.isBlocked === 'boolean' ? { isBlocked: t.isBlocked } : {}),
    ...(typeof t.blockReason === 'string' ? { blockReason: t.blockReason } : {}),
    ...(typeof t.priority === 'string' ? { priority: t.priority } : {}),
    ...(typeof t.dueAt === 'string' ? { dueAt: t.dueAt } : {}),
    ...(typeof t.createdAt === 'string' ? { createdAt: t.createdAt } : {}),
    ...(tags === undefined ? {} : { tags }),
    ...(history === undefined ? {} : { history }),
    ...(skills === undefined ? {} : { skills }),
  }
}

/** Project a parsed gateway body (`{ data: { projects: [...] } }`) into project rows. */
export function projectsFrom(body: unknown): Array<{ id: string; name: string; slug?: string }> {
  if (typeof body !== 'object' || body === null) return []
  const envelope = (body as { data?: { projects?: unknown } }).data
  const projects = envelope?.projects
  if (!Array.isArray(projects)) return []
  const rows: Array<{ id: string; name: string; slug?: string }> = []
  for (const raw of projects) {
    if (typeof raw !== 'object' || raw === null) continue
    const p = raw as Record<string, unknown>
    const id = typeof p.id === 'string' ? p.id : ''
    const name = typeof p.name === 'string' ? p.name : ''
    if (id.length === 0 || name.length === 0) continue
    rows.push({ id, name, ...(typeof p.slug === 'string' ? { slug: p.slug } : {}) })
  }
  return rows
}

/**
 * Parse skill entries from a raw task entry: a `skills` array of
 * id/name objects, or an array of string ids, or undefined.
 */
function parseTaskSkills(raw: Record<string, unknown>): TaskSkill[] | undefined {
  const skills = raw.skills
  if (!Array.isArray(skills) || skills.length === 0) return undefined
  const rows: TaskSkill[] = []
  for (const entry of skills) {
    if (typeof entry === 'object' && entry !== null) {
      const obj = entry as Record<string, unknown>
      const id = typeof obj.id === 'string' ? obj.id : ''
      const name = typeof obj.name === 'string' ? obj.name : id
      if (id.length > 0) rows.push({ id, name })
    } else if (typeof entry === 'string') {
      rows.push({ id: entry, name: entry })
    }
  }
  return rows.length > 0 ? rows : undefined
}

/** Parse string tags from a raw task entry, dropping non-string and empty entries. */
function parseTaskTags(raw: Record<string, unknown>): string[] | undefined {
  const tags = raw.tags
  if (!Array.isArray(tags)) return undefined
  const rows: string[] = []
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.length > 0) rows.push(tag)
  }
  return rows.length > 0 ? rows : undefined
}

/**
 * Parse status-transition history from a raw task entry. Entries without
 * string `from` / `to` / `action` / `at` are dropped; optional fields are
 * copied only when they are strings.
 */
function parseTaskHistory(raw: Record<string, unknown>): TaskHistoryEntry[] | undefined {
  const history = raw.history
  if (!Array.isArray(history)) return undefined
  const rows: TaskHistoryEntry[] = []
  for (const entry of history) {
    if (typeof entry !== 'object' || entry === null) continue
    const h = entry as Record<string, unknown>
    if (
      typeof h.from !== 'string'
      || typeof h.to !== 'string'
      || typeof h.action !== 'string'
      || typeof h.at !== 'string'
    ) continue
    rows.push({
      from: h.from,
      to: h.to,
      action: h.action,
      at: h.at,
      ...(typeof h.source === 'string' ? { source: h.source } : {}),
      ...(typeof h.actorType === 'string' ? { actorType: h.actorType } : {}),
      ...(typeof h.actorId === 'string' ? { actorId: h.actorId } : {}),
      ...(typeof h.note === 'string' ? { note: h.note } : {}),
      ...(typeof h.status === 'string' ? { status: h.status } : {}),
    })
  }
  return rows.length > 0 ? rows : undefined
}
