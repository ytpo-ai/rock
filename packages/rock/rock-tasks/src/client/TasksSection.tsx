/** Rock task-management panel: board/list dual view over the employee-visible queue, with run/submit/continue and task details. */
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import {
  Button, Checkbox, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular,
  IconWarningTriangleOutlineRegular, Input, Menu, Modal, SegmentedTabs, StateDot, Tag, Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { StateDotState, TagTone } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TaskBot, TaskHistoryEntry, TaskSummary } from '@ytpo-ai/rock-tasks/types'
import type { RockTasksKey } from './locales.ts'
import { STATUS_ORDER, statusLabel } from './status.ts'
import { botSelectionBlock } from '../project-token.ts'
import css from './rock-tasks.module.css'

/** Host operations injected into the Cordis-free task panel. */
export interface TasksSectionInjected {
  remote: {
    listTasks(): Promise<RemoteResult<TaskSummary[]>>
    listBots(): Promise<RemoteResult<TaskBot[]>>
    listProjects(): Promise<RemoteResult<Array<{ id: string; name: string; slug?: string }>>>
    runTask(taskId: string, botId: string): Promise<RemoteResult<TaskSummary>>
    submitTask(taskId: string, botId: string): Promise<RemoteResult<TaskSummary>>
    continueTask(taskId: string, botId: string): Promise<RemoteResult<TaskSummary>>
    reviewTask(taskId: string, resolution: 'accepted' | 'rejected', reason: string): Promise<RemoteResult<TaskSummary>>
  }
}

export type TasksSectionProps =
  PropsRuntime<'main'> & PropsLocale<'rock-tasks'> & InjectFace<TasksSectionInjected>

/** Ordering applied within the list view. */
type Sort = 'newest' | 'oldest' | 'due'

/** Which panel is shown: the kanban board or the list. */
type View = 'board' | 'list'

/** Which task-detail tab is shown. */
type DetailTab = 'basic' | 'tracking'

/** Background queue refresh cadence. */
const REFRESH_INTERVAL_MS = 15_000

/** Sentinel id for the "all" option in a filter menu. */
const FILTER_ALL = '__all__'

/** Statuses the backend allows `run` from. */
const RUNNABLE = new Set(['pending', 'in-progress', 'bot-completed'])

/** Board status columns, in order (after the leading pool column). */
const BOARD_STATUSES = ['pending', 'in-progress', 'bot-completed', 'awaiting-review', 'done'] as const

/** Locale keys for execution backend brand names. */
const TOOL_TYPE_KEYS: Readonly<Record<string, RockTasksKey>> = {
  codex: 'tool.codex',
  dsh: 'tool.dsh',
  opencode: 'tool.opencode',
  pi: 'tool.pi',
  acp: 'tool.acp',
  'claude-code': 'tool.claude-code',
}

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** Format an ISO-8601 timestamp as a compact local date + time, or '' when unparseable. */
function formatDateTime(iso: string): string {
  const ms = Date.parse(iso)
  return Number.isNaN(ms) ? '' : dateTimeFormatter.format(ms)
}

/** One board column (pool or a status group). */
interface BoardColumn {
  key: string
  title: string
  tasks: TaskSummary[]
}

/** Tag tone for one work-queue status. */
function statusTone(status: string): TagTone {
  switch (status) {
    case 'done': return 'success'
    case 'awaiting-review': return 'violet'
    case 'bot-completed': return 'warning'
    case 'in-progress': return 'info'
    case 'cancelled': return 'quiet'
    default: return 'neutral'
  }
}

/** State dot for one work-queue status. */
function statusDot(status: string): StateDotState {
  switch (status) {
    case 'done': return 'done'
    case 'blocked':
    case 'awaiting-review':
    case 'bot-completed': return 'warning'
    case 'in-progress': return 'ongoing'
    default: return 'idle'
  }
}

/** Localized label for one task kind, falling back to the raw kind. */
function typeLabel(t: (key: RockTasksKey) => string, type: string): string {
  if (type === 'requirement') return t('type.requirement')
  if (type === 'task') return t('type.task')
  return type
}

/** Tag tone for one task kind. */
function typeTone(type: string): TagTone {
  return type === 'requirement' ? 'info' : 'neutral'
}

/** Localized label for one priority, falling back to the raw value. */
function priorityLabel(t: (key: RockTasksKey) => string, priority: string): string {
  if (priority === 'low') return t('priority.low')
  if (priority === 'medium') return t('priority.medium')
  if (priority === 'high') return t('priority.high')
  return priority
}

/** Tag tone for one priority. */
function priorityTone(priority: string): TagTone {
  if (priority === 'high') return 'danger'
  if (priority === 'medium') return 'warning'
  return 'neutral'
}

/** Localized brand name for an execution backend, falling back to the raw value. */
function toolTypeLabel(t: (key: RockTasksKey) => string, toolType: string): string {
  const key = TOOL_TYPE_KEYS[toolType]
  return key === undefined ? toolType : t(key)
}

/** Locale keys for status-transition actions. */
const HISTORY_ACTION_KEYS: Readonly<Record<string, RockTasksKey>> = {
  created: 'history.action.created',
  claimed: 'history.action.claimed',
  assigned: 'history.action.assigned',
  handoff: 'history.action.handoff',
  submitted: 'history.action.submitted',
  'bot-completed': 'history.action.bot-completed',
  accepted: 'history.action.accepted',
  rejected: 'history.action.rejected',
  continued: 'history.action.continued',
  blocked: 'history.action.blocked',
  unblocked: 'history.action.unblocked',
  cancelled: 'history.action.cancelled',
  'stalled-reassign': 'history.action.stalled-reassign',
}

/** Localized label for a status-transition action, falling back to the raw action. */
function historyActionLabel(t: (key: RockTasksKey) => string, action: string): string {
  const key = HISTORY_ACTION_KEYS[action]
  return key === undefined ? action : t(key)
}

/** Localized label for a status-transition actor, resolving bot and current-employee ids. */
function historyActorLabel(
  t: (key: RockTasksKey) => string,
  entry: TaskHistoryEntry,
  task: TaskSummary,
  botName: (botId: string) => string,
): string {
  if (entry.actorType === 'bot') {
    return entry.actorId !== undefined && entry.actorId !== '' ? botName(entry.actorId) : t('history.actor.bot')
  }
  if (entry.actorType === 'human') {
    if (entry.actorId === undefined || entry.actorId === '') return t('history.actor.human')
    return entry.actorId === task.assignee ? t('task.you') : entry.actorId
  }
  if (entry.actorType === 'system') return t('history.actor.system')
  return entry.actorId !== undefined && entry.actorId !== '' ? entry.actorId : t('history.actor.unknown')
}

/** Status after one history operation, inferring older entries that carry no `status`. */
function historyStatusAfter(entry: TaskHistoryEntry): string {
  if (entry.status !== undefined && entry.status !== '') return entry.status
  switch (entry.action) {
    case 'created':
    case 'stalled-reassign': return 'pending'
    case 'claimed':
    case 'continued': return 'in-progress'
    case 'submitted': return 'awaiting-review'
    case 'bot-completed': return 'bot-completed'
    case 'accepted':
    case 'rejected': return 'done'
    case 'cancelled': return 'cancelled'
    default: return ''
  }
}

/** Latest completion note: the newest `bot-completed` history entry with a non-empty note. */
function completionNote(task: TaskSummary): string {
  for (const entry of [...(task.history ?? [])].reverse()) {
    if (entry.action === 'bot-completed' && entry.note !== undefined && entry.note.trim() !== '') {
      return entry.note
    }
  }
  return ''
}

/** Epoch ms for a task's creation time; 0 when absent or unparseable. */
function createdMs(task: TaskSummary): number {
  if (task.createdAt === undefined) return 0
  const ms = Date.parse(task.createdAt)
  return Number.isNaN(ms) ? 0 : ms
}

/** Epoch ms for a task's due time; Infinity when absent (sorts last). */
function dueMs(task: TaskSummary): number {
  if (task.dueAt === undefined) return Number.POSITIVE_INFINITY
  const ms = Date.parse(task.dueAt)
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms
}

/** Whether a task is due within the hour (or overdue): red card highlight. */
function dueSoon(dueAt: string): boolean {
  const ms = Date.parse(dueAt)
  if (Number.isNaN(ms)) return false
  return ms - Date.now() < 60 * 60 * 1000
}

/** Compare two tasks by the active ordering. */
function compareTasks(a: TaskSummary, b: TaskSummary, sort: Sort): number {
  if (sort === 'due') {
    const delta = dueMs(a) - dueMs(b)
    if (delta !== 0) return delta
    return createdMs(b) - createdMs(a)
  }
  const delta = createdMs(a) - createdMs(b)
  return sort === 'oldest' ? delta : -delta
}

/** Countdown text and tone for a due date: overdue red, <1h soon, otherwise normal. */
function dueCountdown(t: (key: RockTasksKey) => string, dueAt?: string): { text: string; tone: 'overdue' | 'soon' | 'normal' } {
  if (dueAt === undefined) return { text: '', tone: 'normal' }
  const due = Date.parse(dueAt)
  if (Number.isNaN(due)) return { text: '', tone: 'normal' }
  const diff = due - Date.now()
  const abs = Math.abs(diff)
  const totalMin = Math.floor(abs / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  const parts: string[] = []
  if (days > 0) parts.push(`${days}d`)
  if (hours > 0 || days > 0) parts.push(`${hours}h`)
  parts.push(`${mins}m`)
  const time = parts.join(' ')
  const tone = diff < 0 ? 'overdue' : diff < 3_600_000 ? 'soon' : 'normal'
  const text = diff < 0
    ? t('task.dueCountdown.overdue').replace('{time}', time)
    : t('task.dueCountdown.remaining').replace('{time}', time)
  return { text, tone }
}

/** Countdown class for one tone. */
function countdownClass(tone: 'overdue' | 'soon' | 'normal'): string | undefined {
  if (tone === 'overdue') return css.countdownOverdue
  if (tone === 'soon') return css.countdownSoon
  return css.countdown
}

/** A filter dropdown: an outline button anchored to a Menu, with a leading "all" row. */
function FilterMenu({ label, value, items, onChange }: {
  label: string
  value: string
  items: Array<{ id: string; label: string }>
  onChange: (value: string) => void
}): ReactElement {
  const [open, setOpen] = useState(false)
  const selected = items.some(item => item.id === value) ? value : FILTER_ALL
  const rows = [{ id: FILTER_ALL, label }, ...items]
  return (
    <Menu
      open={open}
      anchor={(
        <Button size="sm" variant="outline" onClick={() => { setOpen(!open) }}>
          {rows.find(row => row.id === selected)?.label ?? label}
        </Button>
      )}
      items={rows}
      selectedId={selected}
      onSelect={(id) => { onChange(id === FILTER_ALL ? '' : id); setOpen(false) }}
      onClose={() => { setOpen(false) }}
    />
  )
}

/** One board card, laid out as header / content / footer. */
function BoardCard({ task, t, botName, projectName, onDetail, onRun, onSubmit, onReview, acting }: {
  task: TaskSummary
  t: (key: RockTasksKey) => string
  botName: (botId: string) => string
  projectName: (projectId?: string) => string | undefined
  onDetail: () => void
  onRun: () => void
  onSubmit: () => void
  onReview: () => void
  acting: boolean
}): ReactElement {
  const danger = task.isBlocked === true || (task.dueAt !== undefined && dueSoon(task.dueAt))
  const countdown = dueCountdown(t, task.dueAt)
  return (
    <li className={danger ? `${css.card} ${css.cardDanger}` : css.card}>
      {/* header: kind + priority + blocked/resolution + due countdown */}
      <div className={css.cardHeader}>
        <div className={css.cardBadges}>
          <Tag tone={typeTone(task.type)}>{typeLabel(t, task.type)}</Tag>
          {task.priority !== undefined && <Tag tone={priorityTone(task.priority)}>{priorityLabel(t, task.priority)}</Tag>}
          {task.isBlocked === true && <Tag tone="danger">{t('status.blocked')}</Tag>}
          {task.status === 'done' && task.resolution !== undefined && (
            <Tag tone={task.resolution === 'accepted' ? 'success' : 'danger'}>
              {task.resolution === 'accepted' ? t('resolution.accepted') : t('resolution.rejected')}
            </Tag>
          )}
        </div>
        {task.dueAt !== undefined && (
          <span className={countdownClass(countdown.tone)}>{countdown.text}</span>
        )}
      </div>

      {/* content: title -> project -> assignee -> executor bot */}
      <button type="button" className={css.cardTitle} onClick={onDetail} title={t('detail.open')}>
        {task.title || task.id}
      </button>
      <div className={css.cardFields}>
        <div className={css.cardField}>
          <span className={css.cardFieldLabel}>{t('task.project')}</span>
          <span className={css.cardFieldValue}>{projectName(task.projectId) ?? t('task.global')}</span>
        </div>
        <div className={css.cardField}>
          <span className={css.cardFieldLabel}>{t('task.assignee')}</span>
          <span className={css.cardFieldValue}>{task.assignee !== undefined && task.assignee !== '' ? t('task.you') : t('task.unassigned')}</span>
        </div>
        <div className={css.cardField}>
          <span className={css.cardFieldLabel}>{t('task.executor')}</span>
          <span className={css.cardFieldValue}>{task.executorId.length > 0 ? botName(task.executorId) : t('task.unassigned')}</span>
        </div>
      </div>
      {task.skills !== undefined && task.skills.length > 0 && (
        <div className={css.cardSkills}>
          {task.skills.map(skill => <span key={skill.id} className={css.cardSkill}>{skill.name}</span>)}
        </div>
      )}

      {/* footer: created time + actions */}
      <div className={css.cardFooter}>
        <span className={css.cardCreated}>{task.createdAt !== undefined ? formatDateTime(task.createdAt) : ''}</span>
        <div className={css.cardActions}>
          {RUNNABLE.has(task.status) && (
            <Button size="sm" onClick={onRun}>{t('tasks.execute')}</Button>
          )}
          {task.status === 'bot-completed' && task.executorId.length > 0 && (
            <Button size="sm" variant="outline" disabled={acting} onClick={onSubmit}>{t('tasks.submit')}</Button>
          )}
          {task.status === 'awaiting-review' && (
            <Button size="sm" variant="outline" disabled={acting} onClick={onReview}>{t('review.open')}</Button>
          )}
        </div>
      </div>
    </li>
  )
}

/** One grid row in the list view. */
function TaskGridRow({ task, t, botName, projectName, onDetail, onRun, onSubmit, onReview, acting }: {
  task: TaskSummary
  t: (key: RockTasksKey) => string
  botName: (botId: string) => string
  projectName: (projectId?: string) => string | undefined
  onDetail: () => void
  onRun: () => void
  onSubmit: () => void
  onReview: () => void
  acting: boolean
}): ReactElement {
  const danger = task.isBlocked === true || (task.dueAt !== undefined && dueSoon(task.dueAt))
  const countdown = dueCountdown(t, task.dueAt)
  const hasSub = task.description !== '' || (task.skills !== undefined && task.skills.length > 0)
  return (
    <>
      <div role="row" className={danger ? `${css.listRow} ${css.listRowDanger}` : css.listRow}>
        <div role="cell" className={css.colTitle}>
          <div className={css.titleLine}>
            <Tag tone={typeTone(task.type)}>{typeLabel(t, task.type)}</Tag>
            <button type="button" className={css.titleButton} onClick={onDetail} title={t('detail.open')}>
              {task.title || task.id}
            </button>
          </div>
        </div>
        <div role="cell" className={css.colStatus}>
          <Tag tone={statusTone(task.status)}>{statusLabel(t, task.status)}</Tag>
          {task.isBlocked === true && <Tag tone="danger">{t('status.blocked')}</Tag>}
        </div>
        <div role="cell" className={css.colPriority}>
          {task.priority !== undefined
            ? <Tag tone={priorityTone(task.priority)}>{priorityLabel(t, task.priority)}</Tag>
            : <span className={css.cellEmpty}>—</span>}
        </div>
        <div role="cell" className={css.colProject} title={projectName(task.projectId) ?? t('task.global')}>
          {projectName(task.projectId) ?? t('task.global')}
        </div>
        <div role="cell" className={css.colExecutor} title={task.executorId.length > 0 ? botName(task.executorId) : t('task.unassigned')}>
          {task.executorId.length > 0 ? botName(task.executorId) : t('task.unassigned')}
        </div>
        <div role="cell" className={css.colCreatedDue}>
          <span className={css.createdLine}>{task.createdAt !== undefined ? formatDateTime(task.createdAt) : '—'}</span>
          {task.dueAt !== undefined
            ? <span className={countdownClass(countdown.tone)}>{countdown.text}</span>
            : <span className={css.cellEmpty}>—</span>}
        </div>
        <div role="cell" className={css.colActions}>
          <Button size="sm" variant="outline" onClick={onDetail}>{t('detail.open')}</Button>
          {RUNNABLE.has(task.status) && <Button size="sm" onClick={onRun}>{t('tasks.execute')}</Button>}
          {task.status === 'bot-completed' && task.executorId.length > 0 && (
            <Button size="sm" variant="outline" disabled={acting} onClick={onSubmit}>{t('tasks.submit')}</Button>
          )}
          {task.status === 'awaiting-review' && (
            <Button size="sm" variant="outline" disabled={acting} onClick={onReview}>{t('review.open')}</Button>
          )}
        </div>
      </div>
      {hasSub && (
        <div role="row" className={css.listSubRow}>
          <div role="cell" className={css.subRowCell}>
            {task.skills !== undefined && task.skills.length > 0 && (
              <div className={css.subRowLine}>
                <span className={css.subRowLabel}>{t('task.skills')}</span>
                <span className={css.subRowValue}>{task.skills.map(skill => skill.name).join('、')}</span>
              </div>
            )}
            {task.description !== '' && <p className={css.subRowDesc}>{task.description}</p>}
          </div>
        </div>
      )}
    </>
  )
}

/** Render the employee-visible queue: a board/list dual view over cloud tasks. */
export function TasksSection({ t, remote }: TasksSectionProps): ReactElement {
  const [tasks, setTasks] = useState<TaskSummary[]>([])
  const [bots, setBots] = useState<TaskBot[]>([])
  const [projects, setProjects] = useState<Array<{ id: string; name: string; slug?: string }>>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [view, setView] = useState<View>('board')
  const [search, setSearch] = useState('')
  const [typeFilter, setTypeFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [projectFilter, setProjectFilter] = useState('')
  const [sort, setSort] = useState<Sort>('newest')
  const [page, setPage] = useState(1)
  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(new Set())
  const [columnMenu, setColumnMenu] = useState(false)
  const [columnLimits, setColumnLimits] = useState<Record<string, number>>({})
  const [collapsedColumns, setCollapsedColumns] = useState<Record<string, boolean>>({})
  const [runTarget, setRunTarget] = useState<TaskSummary | null>(null)
  const [selectedBot, setSelectedBot] = useState('')
  const [running, setRunning] = useState(false)
  const [acting, setActing] = useState(false)
  const [detailTarget, setDetailTarget] = useState<TaskSummary | null>(null)
  const [detailTab, setDetailTab] = useState<DetailTab>('basic')
  const [reviewTarget, setReviewTarget] = useState<TaskSummary | null>(null)
  const [reviewReason, setReviewReason] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [toast, setToast] = useState<{ text: string; key: number; success: boolean } | null>(null)

  /** Silent background refresh (polling, mutations, manual): never flips the page skeleton. */
  const refresh = (): void => {
    void remote.listTasks().then((result) => {
      if (result.ok) { setTasks(result.value); setLoadFailed(false) }
    })
    void remote.listBots().then((result) => { if (result.ok) setBots(result.value) })
    void remote.listProjects().then((result) => { if (result.ok) setProjects(result.value) })
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadFailed(false)
    void remote.listTasks().then((result) => {
      setLoading(false)
      if (cancelled) return
      if (result.ok) setTasks(result.value)
      else setLoadFailed(true)
    })
    void remote.listBots().then((result) => {
      if (!cancelled && result.ok) setBots(result.value)
    })
    void remote.listProjects().then((result) => {
      if (!cancelled && result.ok) setProjects(result.value)
    })
    return () => { cancelled = true }
  }, [remote])

  // Poll the queue so newly pushed cloud tasks surface without a manual reload.
  useEffect(() => {
    const timer = setInterval(refresh, REFRESH_INTERVAL_MS)
    return () => { clearInterval(timer) }
  }, [remote])

  // Filter/search/sort changes reset the list to the first page.
  useEffect(() => {
    setPage(1)
  }, [search, typeFilter, statusFilter, projectFilter, sort, view])

  const retryLoad = (): void => {
    setLoading(true)
    setLoadFailed(false)
    void remote.listTasks().then((result) => {
      setLoading(false)
      if (result.ok) setTasks(result.value)
      else setLoadFailed(true)
    })
    void remote.listBots().then((result) => { if (result.ok) setBots(result.value) })
    void remote.listProjects().then((result) => { if (result.ok) setProjects(result.value) })
  }

  const botName = (botId: string): string => bots.find(bot => bot.id === botId)?.name ?? botId
  const projectName = (projectId?: string): string | undefined =>
    projectId === undefined ? undefined : projects.find(project => project.id === projectId)?.name

  /** Board columns: pool + statuses, client-grouped and filtered by search/type/project. */
  const boardColumns = useMemo<BoardColumn[]>(() => {
    const pool: TaskSummary[] = []
    const byStatus = new Map<string, TaskSummary[]>()
    for (const task of tasks) {
      if (search.trim() !== '') {
        const q = search.trim().toLowerCase()
        const haystack = `${task.title}\n${task.description}\n${task.type}`.toLowerCase()
        if (!haystack.includes(q)) continue
      }
      if (typeFilter !== '' && task.type !== typeFilter) continue
      if (projectFilter !== '' && task.projectId !== projectFilter) continue
      const unassigned = task.assignee === undefined || task.assignee === ''
      if (task.type === 'task' && task.executorId.length === 0 && unassigned) {
        pool.push(task)
        continue
      }
      const list = byStatus.get(task.status) ?? []
      list.push(task)
      byStatus.set(task.status, list)
    }
    for (const list of byStatus.values()) list.sort((a, b) => compareTasks(a, b, 'newest'))
    pool.sort((a, b) => compareTasks(a, b, 'newest'))
    return [
      { key: 'pool', title: t('tasks.pool'), tasks: pool },
      ...BOARD_STATUSES.map(status => ({ key: status, title: statusLabel(t, status), tasks: byStatus.get(status) ?? [] })),
    ]
  }, [tasks, search, typeFilter, projectFilter, t])

  /** List rows: filtered, sorted, client-side paginated. */
  const listRows = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rows = tasks.filter((task) => {
      if (typeFilter !== '' && task.type !== typeFilter) return false
      if (statusFilter !== '' && task.status !== statusFilter) return false
      if (projectFilter !== '' && task.projectId !== projectFilter) return false
      if (q !== '') {
        const haystack = `${task.title}\n${task.description}\n${task.type}`.toLowerCase()
        if (!haystack.includes(q)) return false
      }
      return true
    })
    rows.sort((a, b) => compareTasks(a, b, sort))
    return rows
  }, [tasks, search, typeFilter, statusFilter, projectFilter, sort])

  const pageSize = 20
  const totalPages = Math.max(1, Math.ceil(listRows.length / pageSize))
  const safePage = Math.min(page, totalPages)
  const pageItems = listRows.slice((safePage - 1) * pageSize, safePage * pageSize)

  const visibleBoardColumns = boardColumns.filter(column => !hiddenColumns.has(column.key))

  /** Whether a board column is collapsed; empty columns collapse by default until toggled. */
  const columnCollapsed = (key: string, count: number): boolean =>
    key in collapsedColumns ? collapsedColumns[key] === true : count === 0
  const toggleColumnCollapse = (key: string, count: number): void => {
    setCollapsedColumns(prev => ({ ...prev, [key]: !(key in prev ? prev[key] === true : count === 0) }))
  }

  const openRun = (task: TaskSummary): void => {
    setRunTarget(task)
    setSelectedBot(task.executorId.length > 0 ? task.executorId : '')
  }

  const openDetail = (task: TaskSummary): void => {
    setDetailTarget(task)
    setDetailTab('basic')
  }

  const submitRun = (): void => {
    if (runTarget === null || selectedBot.length === 0) return
    setRunning(true)
    void remote.runTask(runTarget.id, selectedBot).then((result) => {
      setRunning(false)
      if (!result.ok) {
        const launchFailed = result.error.code === 'rockTasks/launchFailed'
        setToast({ text: t(launchFailed ? 'toast.run.launchFailed' : 'toast.run.failed'), key: Date.now(), success: false })
        return
      }
      setToast({ text: t('toast.run.success'), key: Date.now(), success: true })
      setRunTarget(null)
      refresh()
    })
  }

  const submitTask = (task: TaskSummary): void => {
    setActing(true)
    void remote.submitTask(task.id, task.executorId).then((result) => {
      setActing(false)
      if (!result.ok) {
        setToast({ text: t('toast.submit.failed'), key: Date.now(), success: false })
        return
      }
      setToast({ text: t('toast.submit.success'), key: Date.now(), success: true })
      refresh()
    })
  }

  const openReview = (task: TaskSummary): void => {
    setReviewTarget(task)
    setReviewReason('')
  }

  const submitReview = (resolution: 'accepted' | 'rejected' | 'continue'): void => {
    if (reviewTarget === null) return
    setReviewing(true)
    const isContinue = resolution === 'continue'
    const action = isContinue
      ? remote.continueTask(reviewTarget.id, reviewTarget.executorId)
      : remote.reviewTask(reviewTarget.id, resolution, reviewReason)
    void action.then((result) => {
      setReviewing(false)
      if (!result.ok) {
        setToast({ text: t(isContinue ? 'toast.continue.failed' : 'toast.review.failed'), key: Date.now(), success: false })
        return
      }
      setToast({ text: t(isContinue ? 'toast.continue.success' : 'toast.review.success'), key: Date.now(), success: true })
      setReviewTarget(null)
      refresh()
    })
  }

  const toggleColumn = (key: string): void => {
    setHiddenColumns((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const columnLimit = (key: string): number => columnLimits[key] ?? 20
  const showMore = (key: string): void => {
    setColumnLimits(prev => ({ ...prev, [key]: (prev[key] ?? 20) + 20 }))
  }

  const typeItems = [
    { id: 'requirement', label: t('type.requirement') },
    { id: 'task', label: t('type.task') },
  ]
  const statusItems = STATUS_ORDER.map(status => ({ id: status, label: statusLabel(t, status) }))
  const projectItems = projects.map(project => ({ id: project.id, label: project.name }))
  const sortItems = [
    { id: 'newest', label: t('tasks.sort.newest') },
    { id: 'oldest', label: t('tasks.sort.oldest') },
    { id: 'due', label: t('tasks.sort.due') },
  ]

  const detailTitle = detailTarget === null
    ? ''
    : (detailTarget.number !== undefined && detailTarget.number !== '' ? detailTarget.number : (detailTarget.title || detailTarget.id))
  const detailCompletionNote = detailTarget === null ? '' : completionNote(detailTarget)

  return (
    <div className={css.root}>
      <div className={css.toolbar}>
        <div className={css.toolbarPrimary}>
          <SegmentedTabs
            items={[
              { value: 'board', label: t('tasks.view.board'), id: 'tasks-view-board', panelId: 'tasks-view-board-panel' },
              { value: 'list', label: t('tasks.view.list'), id: 'tasks-view-list', panelId: 'tasks-view-list-panel' },
            ]}
            value={view}
            onChange={(next) => { setView(next) }}
            label={t('tasks.tabs.label')}
            size="sm"
          />
        </div>
        <div className={css.toolbarSecondary}>
          <div className={css.search}>
            <Input
              value={search}
              onChange={(event) => { setSearch(event.target.value) }}
              placeholder={t('tasks.search')}
              aria-label={t('tasks.search')}
            />
          </div>
          <FilterMenu
            label={t('tasks.filter.allTypes')}
            value={typeFilter}
            items={typeItems}
            onChange={setTypeFilter}
          />
          <FilterMenu
            label={t('tasks.filter.allProjects')}
            value={projectFilter}
            items={projectItems}
            onChange={setProjectFilter}
          />
          {view === 'list' && (
            <FilterMenu
              label={t('tasks.filter.allStatuses')}
              value={statusFilter}
              items={statusItems}
              onChange={setStatusFilter}
            />
          )}
          {view === 'list' && (
            <FilterMenu
              label={t('tasks.filter.sort')}
              value={sort}
              items={sortItems}
              onChange={(next) => { setSort(next as Sort) }}
            />
          )}
          {view === 'board' && (
            <div className={css.columnMenu}>
              <Button size="sm" variant="outline" onClick={() => { setColumnMenu(!columnMenu) }}>
                {t('tasks.columns')}
              </Button>
              {columnMenu && (
                <div className={css.columnMenuPanel}>
                  {boardColumns.map(column => (
                    <Checkbox
                      key={column.key}
                      checked={!hiddenColumns.has(column.key)}
                      onChange={() => { toggleColumn(column.key) }}
                      label={column.title}
                      className={css.columnCheckbox}
                    />
                  ))}
                </div>
              )}
            </div>
          )}
          <Button size="sm" variant="outline" onClick={refresh}>{t('tasks.refresh')}</Button>
        </div>
      </div>

      {loading ? (
        <div className={css.board}>
          <div className={css.skeletonCard} />
          <div className={css.skeletonCard} />
        </div>
      ) : loadFailed ? (
        <div className={css.loadError} role="alert">
          <span>{t('load.failed')}</span>
          <Button variant="ghost" size="sm" onClick={retryLoad}>{t('load.retry')}</Button>
        </div>
      ) : view === 'board' ? (
        visibleBoardColumns.length === 0 ? (
          <div className={css.emptyState}>
            <p className={css.empty}>{t('tasks.empty')}</p>
            <Button variant="ghost" size="sm" onClick={refresh}>{t('tasks.refresh')}</Button>
          </div>
        ) : (
          <div className={css.board}>
            {visibleBoardColumns.map((column) => {
              const collapsed = columnCollapsed(column.key, column.tasks.length)
              return (
                <section key={column.key} className={collapsed ? `${css.boardColumn} ${css.boardColumnCollapsed}` : css.boardColumn}>
                  <header className={css.statusHeader}>
                    <button
                      type="button"
                      className={css.columnHeaderButton}
                      aria-expanded={!collapsed}
                      aria-label={collapsed ? t('tasks.expandColumn') : t('tasks.collapseColumn')}
                      onClick={() => { toggleColumnCollapse(column.key, column.tasks.length) }}
                    >
                      {collapsed ? <IconChevronRightOutlineRegular /> : <IconChevronDownOutlineRegular />}
                    </button>
                    <StateDot state={column.key === 'pool' ? 'idle' : statusDot(column.key)} />
                    <span className={css.statusTitle}>{column.title}</span>
                    <Tag tone={column.key === 'pool' ? 'neutral' : statusTone(column.key)}>{column.tasks.length}</Tag>
                  </header>
                  {!collapsed && (
                    <>
                      <div className={css.boardColumnBody}>
                        <ul className={css.cards}>
                          {column.tasks.slice(0, columnLimit(column.key)).map(task => (
                            <BoardCard
                              key={task.id}
                              task={task}
                              t={t}
                              botName={botName}
                              projectName={projectName}
                              acting={acting}
                              onDetail={() => { openDetail(task) }}
                              onRun={() => { openRun(task) }}
                              onSubmit={() => { submitTask(task) }}
                              onReview={() => { openReview(task) }}
                            />
                          ))}
                        </ul>
                      </div>
                      {column.tasks.length > columnLimit(column.key) && (
                        <Button size="sm" variant="ghost" onClick={() => { showMore(column.key) }}>{t('tasks.more')}</Button>
                      )}
                    </>
                  )}
                </section>
              )
            })}
          </div>
        )
      ) : (
        <>
          <div className={css.listSummary}>
            <span>{listRows.length} {t('tasks.listCount')}</span>
          </div>
          {listRows.length === 0 ? (
            <div className={css.emptyState}>
              <p className={css.empty}>{t('tasks.emptyList')}</p>
            </div>
          ) : (
            <div className={css.listTable}>
              <div className={css.listGrid} role="table" aria-label={t('tasks.listLabel')}>
                <div className={css.listHead} role="row">
                  <span role="columnheader" className={css.colTitle}>{t('task.title')}</span>
                  <span role="columnheader" className={css.colStatus}>{t('task.status')}</span>
                  <span role="columnheader" className={css.colPriority}>{t('task.priority')}</span>
                  <span role="columnheader" className={css.colProject}>{t('task.project')}</span>
                  <span role="columnheader" className={css.colExecutor}>{t('task.executor')}</span>
                  <span role="columnheader" className={css.colCreatedDue}>{t('task.createdDue')}</span>
                  <span role="columnheader" className={css.colActions}>
                    <span className={css.visuallyHidden}>{t('task.actions')}</span>
                  </span>
                </div>
                {pageItems.map(task => (
                  <TaskGridRow
                    key={task.id}
                    task={task}
                    t={t}
                    botName={botName}
                    projectName={projectName}
                    acting={acting}
                    onDetail={() => { openDetail(task) }}
                    onRun={() => { openRun(task) }}
                    onSubmit={() => { submitTask(task) }}
                    onReview={() => { openReview(task) }}
                  />
                ))}
              </div>
            </div>
          )}
          {totalPages > 1 && (
            <div className={css.listPager}>
              <Button size="sm" variant="outline" disabled={safePage <= 1} onClick={() => { setPage(safePage - 1) }}>{t('list.prev')}</Button>
              <span className={css.listPagerMeta}>{safePage} / {totalPages}</span>
              <Button size="sm" variant="outline" disabled={safePage >= totalPages} onClick={() => { setPage(safePage + 1) }}>{t('list.next')}</Button>
            </div>
          )}
        </>
      )}

      {runTarget !== null && (
        <Modal
          open
          onClose={() => { if (!running) setRunTarget(null) }}
          title={t('run.title')}
          description={t('run.description')}
          closeLabel={t('run.cancel')}
          className={css.runModal ?? ''}
          contentClassName={css.runModalContent ?? ''}
          footer={(
            <>
              <Button variant="ghost" disabled={running} onClick={() => { setRunTarget(null) }}>{t('run.cancel')}</Button>
              <Button variant="primary" disabled={running || selectedBot.length === 0} onClick={submitRun}>{t('run.run')}</Button>
            </>
          )}
        >
          <div className={css.runDialog}>
            <div className={css.runTaskTitle}>{runTarget.title || runTarget.id}</div>
            {runTarget.executorId.length > 0 && (
              <div className={css.runCurrent}>
                {t('run.current')}: {botName(runTarget.executorId)}
              </div>
            )}
            {bots.length === 0 ? (
              <p className={css.noBot}>{t('run.noBot')}</p>
            ) : (
              <ul className={css.botList} role="listbox" aria-label={t('run.bot')}>
                {bots.map((bot) => {
                  const reason = botSelectionBlock(bot, runTarget.projectId)
                  const selected = selectedBot === bot.id
                  const rowClass = selected
                    ? `${css.botRow} ${css.botRowSelected}`
                    : reason !== undefined ? `${css.botRow} ${css.botRowDisabled}` : css.botRow
                  return (
                    <li key={bot.id}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={selected}
                        disabled={reason !== undefined}
                        className={rowClass}
                        onClick={() => { setSelectedBot(bot.id) }}
                      >
                        <span className={css.botRowIdentity}>{bot.name}-{bot.no ?? bot.id}</span>
                        {bot.toolType !== undefined && <Tag tone="info">{toolTypeLabel(t, bot.toolType)}</Tag>}
                        {bot.model !== undefined && bot.model !== '' && (
                          <span className={css.botRowModel}>{bot.model}</span>
                        )}
                        {reason !== undefined && (
                          <Tag tone={reason === 'unbound' ? 'neutral' : 'warning'} className={css.botRowBlock}>
                            {reason === 'unbound' ? t('run.reason.unbound') : t('run.reason.otherProject')}
                          </Tag>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </Modal>
      )}

      {detailTarget !== null && (
        <Modal
          open
          onClose={() => { setDetailTarget(null) }}
          title={detailTitle}
          headless
          className={css.detailDrawer ?? ''}
        >
          <header className={css.drawerHeader}>
            <h2 className={css.drawerTitle}>{detailTitle}</h2>
            <Button
              size="sm"
              variant="ghost"
              icon={<IconCloseOutlineRegular size={14} />}
              onClick={() => { setDetailTarget(null) }}
              aria-label={t('detail.close')}
            >
              {t('detail.close')}
            </Button>
          </header>
          <div className={css.drawerTabs}>
            <SegmentedTabs
              items={[
                { value: 'basic', label: t('detail.tab.basic'), id: 'detail-tab-basic', panelId: 'detail-panel-basic' },
                { value: 'tracking', label: t('detail.tab.tracking'), id: 'detail-tab-tracking', panelId: 'detail-panel-tracking' },
              ]}
              value={detailTab}
              onChange={(next) => { setDetailTab(next) }}
              label={t('detail.tabs.label')}
              size="sm"
            />
          </div>
          <div className={css.drawerBody}>
            {detailTab === 'basic' ? (
              <div
                role="tabpanel"
                id="detail-panel-basic"
                aria-labelledby="detail-tab-basic"
                className={css.detailPanel}
              >
                <div className={css.detailBadges}>
                  <Tag tone={typeTone(detailTarget.type)}>{typeLabel(t, detailTarget.type)}</Tag>
                  <Tag tone={statusTone(detailTarget.status)}>{statusLabel(t, detailTarget.status)}</Tag>
                  {detailTarget.isBlocked === true && <Tag tone="danger">{t('status.blocked')}</Tag>}
                  {detailTarget.status === 'done' && detailTarget.resolution !== undefined && (
                    <Tag tone={detailTarget.resolution === 'accepted' ? 'success' : 'danger'}>
                      {detailTarget.resolution === 'accepted' ? t('resolution.accepted') : t('resolution.rejected')}
                    </Tag>
                  )}
                </div>
                <div className={css.detailGrid}>
                  <div className={css.detailField}>
                    <span className={css.detailFieldLabel}>{t('task.id')}</span>
                    <span className={css.detailFieldValue}>{detailTarget.id}</span>
                  </div>
                  <div className={css.detailField}>
                    <span className={css.detailFieldLabel}>{t('task.number')}</span>
                    <span className={css.detailFieldValue}>
                      {detailTarget.number !== undefined && detailTarget.number !== ''
                        ? detailTarget.number
                        : t('task.unspecified')}
                    </span>
                  </div>
                  <div className={css.detailField}>
                    <span className={css.detailFieldLabel}>{t('task.assignee')}</span>
                    <span className={css.detailFieldValue}>
                      {detailTarget.assignee !== undefined && detailTarget.assignee !== ''
                        ? t('task.you')
                        : t('task.unassigned')}
                    </span>
                  </div>
                  <div className={css.detailField}>
                    <span className={css.detailFieldLabel}>{t('task.executor')}</span>
                    <span className={css.detailFieldValue}>
                      {detailTarget.executorId.length > 0 ? botName(detailTarget.executorId) : t('task.unassigned')}
                    </span>
                  </div>
                  <div className={css.detailField}>
                    <span className={css.detailFieldLabel}>{t('task.project')}</span>
                    <span className={css.detailFieldValue}>{projectName(detailTarget.projectId) ?? t('task.global')}</span>
                  </div>
                  <div className={css.detailField}>
                    <span className={css.detailFieldLabel}>{t('task.priority')}</span>
                    <span className={css.detailFieldValue}>
                      {detailTarget.priority !== undefined
                        ? <Tag tone={priorityTone(detailTarget.priority)}>{priorityLabel(t, detailTarget.priority)}</Tag>
                        : t('task.unspecified')}
                    </span>
                  </div>
                  <div className={css.detailField}>
                    <span className={css.detailFieldLabel}>{t('task.tags')}</span>
                    <span className={css.detailFieldTags}>
                      {detailTarget.tags !== undefined && detailTarget.tags.length > 0
                        ? detailTarget.tags.map((tag, index) => (
                          <Tag key={`${tag}-${index}`} tone="neutral">{tag}</Tag>
                        ))
                        : <span className={css.detailFieldValue}>{t('task.unspecified')}</span>}
                    </span>
                  </div>
                  {detailTarget.dueAt !== undefined && (
                    <div className={css.detailField}>
                      <span className={css.detailFieldLabel}>{t('task.due')}</span>
                      <span className={css.detailFieldValue}>{formatDateTime(detailTarget.dueAt)}</span>
                    </div>
                  )}
                  {detailTarget.isBlocked === true && detailTarget.blockReason !== undefined && (
                    <div className={css.detailField}>
                      <span className={css.detailFieldLabel}>{t('task.blockReason')}</span>
                      <span className={css.detailFieldValue}>{detailTarget.blockReason}</span>
                    </div>
                  )}
                </div>
                <h3 className={css.detailTitle}>{detailTarget.title || detailTarget.id}</h3>
                <p className={css.detailDesc}>
                  {detailTarget.description !== '' ? detailTarget.description : t('detail.noDescription')}
                </p>
                {detailTarget.skills !== undefined && detailTarget.skills.length > 0 && (
                  <div className={css.detailSkills}>
                    <span className={css.detailFieldLabel}>{t('task.skills')}</span>
                    <span className={css.cardSkills}>
                      {detailTarget.skills.map(skill => (
                        <span key={skill.id} className={css.cardSkill}>{skill.name}</span>
                      ))}
                    </span>
                  </div>
                )}
                {detailCompletionNote !== '' && (
                  <div className={css.detailCompletion}>
                    <h3 className={css.detailCompletionTitle}>{t('detail.completionNote')}</h3>
                    <p className={css.detailCompletionBody}>{detailCompletionNote}</p>
                  </div>
                )}
              </div>
            ) : (
              <div
                role="tabpanel"
                id="detail-panel-tracking"
                aria-labelledby="detail-tab-tracking"
                className={css.detailPanel}
              >
                {detailTarget.history === undefined || detailTarget.history.length === 0 ? (
                  <p className={css.empty}>{t('detail.tracking.empty')}</p>
                ) : (
                  <div className={css.history} role="table" aria-label={t('detail.tracking.label')}>
                    <div className={css.historyHead} role="row">
                      <span role="columnheader">{t('detail.tracking.operation')}</span>
                      <span role="columnheader">{t('detail.tracking.statusAfter')}</span>
                      <span role="columnheader">{t('detail.tracking.time')}</span>
                    </div>
                    <ol className={css.historyList} role="rowgroup">
                      {[...detailTarget.history].reverse().map((entry, index) => {
                        const statusAfter = historyStatusAfter(entry)
                        const note = entry.note ?? ''
                        return (
                          <li key={`${entry.at}-${index}`} className={css.historyRow} role="row">
                            <span role="cell" className={css.historyOperation}>
                              <span className={css.historyActor}>
                                {historyActorLabel(t, entry, detailTarget, botName)}
                              </span>
                              <span className={css.historyAction}>
                                {historyActionLabel(t, entry.action)}
                              </span>
                            </span>
                            <span role="cell" className={css.historyStatus}>
                              {statusAfter !== ''
                                ? <Tag tone={statusTone(statusAfter)}>{statusLabel(t, statusAfter)}</Tag>
                                : t('task.unspecified')}
                            </span>
                            <span role="cell" className={css.historyTime}>
                              {formatDateTime(entry.at) || '—'}
                            </span>
                            {note !== '' && (
                              <span role="cell" className={css.historyNote}>
                                <span className={css.historyNoteLabel}>{t('detail.tracking.note')}</span>
                                {note}
                              </span>
                            )}
                          </li>
                        )
                      })}
                    </ol>
                  </div>
                )}
              </div>
            )}
          </div>
        </Modal>
      )}

      {reviewTarget !== null && (
        <Modal
          open
          onClose={() => { if (!reviewing) setReviewTarget(null) }}
          title={t('review.title')}
          description={reviewTarget.title || reviewTarget.id}
          closeLabel={t('run.cancel')}
          footer={(
            <>
              <Button variant="ghost" disabled={reviewing} onClick={() => { setReviewTarget(null) }}>{t('run.cancel')}</Button>
              <Button variant="outline" disabled={reviewing} onClick={() => { submitReview('continue') }}>{t('tasks.continue')}</Button>
              <Button variant="outline" disabled={reviewing} onClick={() => { submitReview('rejected') }}>{t('review.reject')}</Button>
              <Button variant="primary" disabled={reviewing} onClick={() => { submitReview('accepted') }}>{t('review.accept')}</Button>
            </>
          )}
        >
          <div className={css.reviewDialog}>
            <p className={css.reviewDesc}>{t('review.description')}</p>
            <Input
              value={reviewReason}
              onChange={(event) => { setReviewReason(event.target.value) }}
              placeholder={t('review.reason')}
              aria-label={t('review.reason')}
            />
          </div>
        </Modal>
      )}

      {toast !== null && (
        <Toast
          key={toast.key}
          text={toast.text}
          {...toast.success ? { tone: 'success' as const } : { icon: <IconWarningTriangleOutlineRegular /> }}
          onDone={() => { setToast(null) }}
        />
      )}
    </div>
  )
}
