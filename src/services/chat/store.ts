import { create } from 'zustand'
import { getAbortReason, throwIfAborted } from '../../utils/abort.js'
import { createId } from '../../utils/id.js'
import { ApiError, streamMessage } from '../api/client.js'
import type { ChatModel, CreateMessageRequest } from '../api/types.js'
import {
  classifyApiError,
  extractFileIds,
  getFileErrorCode,
  isRetryableApiError,
} from '../api/errors.js'
import {
  cancelUpload,
  checkImageFileIds,
  describeUploadError,
  uploadAttachment,
  useUploads,
} from '../attachments.js'
import { useSettings } from '../settings.js'
import {
  appendBranch,
  getAncestorPath,
  getMessageIndex,
  getVisibleMessages,
  normalizeSession,
  scopeLegacyReplyIds,
  selectNodePath,
  selectVersion,
} from './branches.js'
import { buildGraphTopology, reuseGraphTopology } from './graph.js'
import * as db from './db.js'
import {
  clearAllDrafts,
  clearDraft,
  clearSentDraft,
  getDraft,
  prepareDraftMessage,
} from './drafts.js'
import { createLatestReminder } from './latestReminder.js'
import {
  applyEvent,
  canContinueReply,
  getContextRounds,
  getMergedContextRounds,
  isUsableReply,
  settleReply,
  toMergedRequestMessages,
  toRequestMessages,
} from './reply.js'
import { generateGraphSummary, needsGraphSummary } from './summary.js'
import {
  toSessionSummary,
  type AssistantMessage,
  type FileAttachment,
  type Message,
  type NodePosition,
  type ReplyGraphSummary,
  type Session,
  type SessionSummary,
  type TextAnchor,
  type UserMessage,
} from './types.js'

/** deepseek-flash 同时支持深度思考与图片输入 */
const MODEL: ChatModel = 'deepseek-flash'
/** 所有生成请求统一携带的助手身份说明 */
const SYSTEM_PROMPT = '该助手为DeepSeek，由深度求索公司创造。'
/** 保留最近打开的详情；当前会话、生成中及尚未成功保存的会话不淘汰。 */
const SESSION_CACHE_LIMIT = 5
/** 安全审核固定开启，所有请求都走扩展模式 */
const SAFETY_CHECK = { level: 'high' } as const
/** 服务端判定 file_id 失效后，重新补传并重发的最多次数（不含首次请求） */
const FILE_RETRY_LIMIT = 2
/** 退避基数，第 n 次重试等待 2^n 倍；连续失败达到上限就放弃，把原始报错展示出来 */
const FILE_RETRY_BASE_DELAY = 1000
/** 批量补全历史图谱摘要的最大并发请求数，避免触发限流 */
const SUMMARY_BATCH_CONCURRENCY = 3

/** 阅读链接始终开启，智能搜索开关控制是否另行声明搜索工具（含边想边搜）。 */
const serverTools = (search: boolean): CreateMessageRequest['tools'] => {
  const tools: CreateMessageRequest['tools'] = [
    { type: 'deepseek_read_url', name: 'deepseek_read_url' },
  ]
  if (search) {
    tools.push({ type: 'deepseek_web_search', name: 'deepseek_web_search' })
  }
  return tools
}

/** 允许自动补标题的请求；手动重命名后取消本轮标题写入，包含主动清空标题的情况。 */
const titleRequests = new Map<AbortController, string>()

export type ChatState = {
  ready: boolean
  initError: boolean
  /** 历史导入或全部删除期间锁定交互，提交成功前仍展示原有记录。 */
  importingHistory: boolean
  /** 仅列表元数据，按 updatedAt 降序；流式消息更新不会改变此数组。 */
  sessions: SessionSummary[]
  sessionCache: Record<string, Session>
  sessionLoadErrors: Record<string, boolean>
  sessionSaveErrors: Record<string, boolean>
  /** null 表示新对话（欢迎页） */
  activeId: string | null
  /** 正在生成的回复，以回复消息 ID 为键。 */
  streaming: Record<string, { sessionId: string; controller: AbortController }>
  /** 正在后台提炼图谱摘要的回复，以回复消息 ID 为键。 */
  summarizing: Record<string, { sessionId: string; controller: AbortController }>
  /** 最近一次图谱摘要提炼失败的回复 ID（仅本次内存态，用于卡片展示重试）。 */
  summaryErrors: Record<string, boolean>
  /** 会话级批量补全摘要的进度，以会话 ID 为键。 */
  summaryBatches: Record<string, { total: number; done: number }>
}

export const useChatStore = create<ChatState>(() => ({
  ready: false,
  initError: false,
  importingHistory: false,
  sessions: [],
  sessionCache: {},
  sessionLoadErrors: {},
  sessionSaveErrors: {},
  activeId: null,
  streaming: {},
  summarizing: {},
  summaryErrors: {},
  summaryBatches: {},
}))

const { getState: get, setState: set } = useChatStore

const sortSessions = (sessions: SessionSummary[]) =>
  [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)

const getSession = (id: string) => {
  const cache = get().sessionCache
  return Object.hasOwn(cache, id) ? cache[id] : undefined
}

export const isReplyStreaming = (state: ChatState, replyId: string | null | undefined) =>
  replyId != null && Object.hasOwn(state.streaming, replyId)

export const isSessionStreaming = (state: ChatState, sessionId: string | null | undefined) =>
  sessionId != null &&
  Object.values(state.streaming).some((stream) => stream.sessionId === sessionId)

export const isReplySummarizing = (state: ChatState, replyId: string | null | undefined) =>
  replyId != null && Object.hasOwn(state.summarizing, replyId)

export const isSessionSummarizing = (state: ChatState, sessionId: string | null | undefined) =>
  sessionId != null &&
  (Object.hasOwn(state.summaryBatches, sessionId) ||
    Object.values(state.summarizing).some((entry) => entry.sessionId === sessionId))

export const isReplySummaryError = (state: ChatState, replyId: string | null | undefined) =>
  replyId != null && Object.hasOwn(state.summaryErrors, replyId)

export const getMissingSummaryReplyIds = (state: ChatState, sessionId: string): string[] => {
  const session = state.sessionCache[sessionId]
  if (!session) {
    return []
  }
  const byId = getMessageIndex(session)
  const missing: string[] = []
  for (const node of buildGraphTopology(session).nodes) {
    if (
      node.replyId === null ||
      isReplyStreaming(state, node.replyId) ||
      isReplySummarizing(state, node.replyId)
    ) {
      continue
    }
    const question = byId.get(node.questionId)
    const reply = byId.get(node.replyId)
    if (
      question?.role === 'user' &&
      reply?.role === 'assistant' &&
      !reply.graphSummary &&
      needsGraphSummary(question, reply)
    ) {
      missing.push(reply.id)
    }
  }
  return missing
}

export const getVisibleStreamingReplyId = (state: ChatState, session: Session | undefined) => {
  if (!session || !isSessionStreaming(state, session.id)) {
    return null
  }
  const tail = getVisibleMessages(session).at(-1)
  return tail?.role === 'assistant' && state.streaming[tail.id]?.sessionId === session.id
    ? tail.id
    : null
}

const sameSummary = (a: SessionSummary, b: SessionSummary) =>
  a.title === b.title && a.createdAt === b.createdAt && a.updatedAt === b.updatedAt

const sessionAccess = new Map<string, number>()
const unsavedSessions = new Set<string>()
/** 保存失败时保留原件，重试成功后才释放。 */
const pendingFiles = new Map<string, db.StoredFile[]>()
const deletingSessions = new Set<string>()
const deletionTasks = new Set<Promise<boolean>>()
const streamFlushes = new Map<string, { sessionId: string; flush: () => void }>()
const sessionSummaryBatches = new Map<string, AbortController>()
let accessSequence = 0
let historyEpoch = 0
let initTask: Promise<void> | undefined
const sessionLoads = new Map<string, { promise: Promise<void> }>()

const touchSession = (id: string) => sessionAccess.set(id, ++accessSequence)

const trimSessionCache = () => {
  const state = get()
  const ids = Object.keys(state.sessionCache)
  if (ids.length <= SESSION_CACHE_LIMIT) {
    return
  }
  const removable = ids
    .filter(
      (id) =>
        id !== state.activeId &&
        !isSessionStreaming(state, id) &&
        !isSessionSummarizing(state, id) &&
        !unsavedSessions.has(id) &&
        !deletingSessions.has(id)
    )
    .sort((a, b) => (sessionAccess.get(a) ?? 0) - (sessionAccess.get(b) ?? 0))
  const evicted = new Set(removable.slice(0, ids.length - SESSION_CACHE_LIMIT))
  for (const id of evicted) {
    sessionAccess.delete(id)
  }
  if (evicted.size > 0) {
    set({
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([id]) => !evicted.has(id))
      ),
    })
  }
}

const updateSession = (id: string, update: (session: Session) => Session) =>
  set((state) => {
    const previous = Object.hasOwn(state.sessionCache, id) ? state.sessionCache[id] : undefined
    if (!previous) {
      return state
    }
    const next = update(previous)
    const session =
      next.messages === previous.messages &&
      next.rootMessageId === previous.rootMessageId &&
      next.nodeLayouts === previous.nodeLayouts
        ? reuseGraphTopology(previous, next)
        : next
    if (session === previous) {
      return state
    }
    return {
      sessionCache: { ...state.sessionCache, [id]: session },
      sessions: sameSummary(previous, session)
        ? state.sessions
        : sortSessions(
            state.sessions.map((summary) =>
              summary.id === id ? toSessionSummary(session) : summary
            )
          ),
    }
  })

const updateReply = (sessionId: string, reply: AssistantMessage) =>
  updateSession(sessionId, (session) =>
    reuseGraphTopology(session, {
      ...session,
      messages: session.messages.map((message) =>
        message.id === reply.id
          ? { ...reply, parentId: message.parentId, selectedChildId: message.selectedChildId }
          : message
      ),
    })
  )

const persist = (sessionId: string) => {
  const session = getSession(sessionId)
  if (session) {
    unsavedSessions.add(sessionId)
    if (deletingSessions.has(sessionId)) {
      return
    }
    const epoch = historyEpoch
    const files = pendingFiles.get(sessionId)
    void db
      .saveSession(session, files)
      .then(() => {
        if (epoch !== historyEpoch || !getSession(sessionId)) {
          return
        }
        if (pendingFiles.get(sessionId) === files) {
          pendingFiles.delete(sessionId)
        }
        if (getSession(sessionId) === session) {
          unsavedSessions.delete(sessionId)
          set((state) => ({
            sessionSaveErrors: Object.fromEntries(
              Object.entries(state.sessionSaveErrors).filter(([id]) => id !== sessionId)
            ),
          }))
          trimSessionCache()
        }
      })
      .catch((error: unknown) => {
        db.reportStorageError('save session')(error)
        if (epoch === historyEpoch && getSession(sessionId)) {
          set((state) => ({
            sessionSaveErrors: { ...state.sessionSaveErrors, [sessionId]: true },
          }))
        }
      })
  }
}

export const retrySaveSessions = () => {
  if (!get().importingHistory) {
    unsavedSessions.forEach(persist)
  }
}

/** 离开前先合并尚未绘制的增量；隐藏期间浏览器可能暂停动画帧。 */
export const bindChatPersistence = () => {
  const save = () => {
    if (get().importingHistory) {
      return
    }
    const dirty = new Set(unsavedSessions)
    for (const { sessionId, flush } of streamFlushes.values()) {
      flush()
      dirty.add(sessionId)
    }
    dirty.forEach(persist)
  }
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden') {
      save()
    }
  }
  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('pagehide', save)
  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('pagehide', save)
  }
}

/** 按当前开关创建回复：深度思考对应 thinking，智能搜索控制 deepseek_web_search。 */
const createReply = (): AssistantMessage => {
  const { thinking, search } = useSettings.getState()
  return {
    id: createId(),
    role: 'assistant',
    createdAt: Date.now(),
    model: MODEL,
    thinking,
    search,
    prefix: true,
    status: 'pending',
    blocks: [],
  }
}

/** 仍在生成中的回复（页面关闭或导出时未结束）按「已停止」处理 */
const settleInterrupted = (session: Session): Session => {
  if (
    !session.messages.some(
      (m) => m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
    )
  ) {
    return session
  }
  return {
    ...session,
    messages: session.messages.map((m) =>
      m.role === 'assistant' && (m.status === 'pending' || m.status === 'streaming')
        ? settleReply(m, 'stopped', session.updatedAt)
        : m
    ),
  }
}

export const initChat = (): Promise<void> => {
  if (get().ready) {
    return Promise.resolve()
  }
  if (initTask) {
    return initTask
  }
  const epoch = historyEpoch
  set({ initError: false })
  initTask = (async () => {
    try {
      const summaries = await db.loadSessionSummaries()
      if (epoch === historyEpoch) {
        set({ ready: true, sessions: sortSessions(summaries) })
      }
    } catch (error) {
      if (epoch === historyEpoch) {
        set({ initError: true })
        db.reportStorageError('read local sessions')(error)
      }
    } finally {
      if (epoch === historyEpoch) {
        initTask = undefined
      }
    }
  })()
  return initTask
}

/** 同一会话合并并发读取；切换只改变 activeId，旧请求不会把界面切回去。 */
const ensureSessionLoaded = (id: string): Promise<void> => {
  if (getSession(id)) {
    return Promise.resolve()
  }
  const pending = sessionLoads.get(id)
  if (pending) {
    return pending.promise
  }
  const epoch = historyEpoch
  set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: false } }))
  const load = { promise: Promise.resolve() }
  sessionLoads.set(id, load)
  load.promise = (async () => {
    try {
      const stored = await db.loadSession(id)
      if (epoch !== historyEpoch || sessionLoads.get(id) !== load) {
        return
      }
      const summary = get().sessions.find((session) => session.id === id)
      if (!summary) {
        return
      }
      if (!stored) {
        throw new Error(`Session ${id} is missing from local storage`)
      }
      const settled = settleInterrupted(scopeLegacyReplyIds(normalizeSession(stored)))
      // 读取期间可能已在列表重命名，保留最新元数据，不能让旧读取覆盖它。
      const session = sameSummary(settled, summary) ? settled : { ...settled, ...summary }
      touchSession(id)
      set((state) => ({ sessionCache: { ...state.sessionCache, [id]: session } }))
      if (session !== stored) {
        persist(id)
      }
      trimSessionCache()
    } catch (error) {
      if (epoch === historyEpoch && sessionLoads.get(id) === load) {
        set((state) => ({ sessionLoadErrors: { ...state.sessionLoadErrors, [id]: true } }))
        db.reportStorageError('read session')(error)
      }
    } finally {
      if (sessionLoads.get(id) === load) {
        sessionLoads.delete(id)
      }
    }
  })()
  return load.promise
}

/** 等所有回复与后台摘要的收尾（落盘）完成 */
const waitForIdle = (sessionId?: string) =>
  new Promise<void>((resolve) => {
    const isIdle = (state: ChatState) =>
      sessionId === undefined
        ? Object.keys(state.streaming).length === 0 &&
          Object.keys(state.summarizing).length === 0 &&
          Object.keys(state.summaryBatches).length === 0
        : !isSessionStreaming(state, sessionId) && !isSessionSummarizing(state, sessionId)
    if (isIdle(get())) {
      resolve()
      return
    }
    const unsubscribe = useChatStore.subscribe((state) => {
      if (isIdle(state)) {
        unsubscribe()
        resolve()
      }
    })
  })

/**
 * 替换历史对话：先写入暂存，成功后原子替换旧记录；写入为空即删除全部会话与附件。
 * 期间停止生成并禁止修改会话；失败时清除暂存，保留原有记录。
 */
export const replaceHistory = async (write: () => Promise<void>): Promise<number> => {
  if (get().importingHistory) {
    throw new Error('History replacement is already in progress')
  }
  set({ importingHistory: true })
  try {
    for (const { controller } of Object.values(get().streaming)) {
      controller.abort()
    }
    for (const controller of sessionSummaryBatches.values()) {
      controller.abort()
    }
    for (const { controller } of Object.values(get().summarizing)) {
      controller.abort()
    }
    // 已开始的单条删除先同步到内存，避免本次替换失败后列表残留已被删除的记录。
    await Promise.all(deletionTasks)
    historyEpoch += 1
    initTask = undefined
    sessionLoads.clear()
    await waitForIdle()
    await db.clearStaging()
    let summaries: SessionSummary[]
    try {
      await write()
      summaries = await db.commitStaging()
    } catch (error) {
      await db.clearStaging().catch(db.reportStorageError('clear unfinished history replacement'))
      throw error
    }
    sessionAccess.clear()
    unsavedSessions.clear()
    pendingFiles.clear()
    clearAllDrafts()
    set({
      ready: true,
      initError: false,
      sessions: sortSessions(summaries),
      sessionCache: {},
      sessionLoadErrors: {},
      sessionSaveErrors: {},
      activeId: null,
      summaryErrors: {},
      summaryBatches: {},
    })
    return summaries.length
  } finally {
    set({ importingHistory: false })
    retrySaveSessions()
    const { activeId, ready } = get()
    // 替换失败时恢复被取消的详情读取，原有记录继续可用。
    if (activeId !== null) {
      void ensureSessionLoaded(activeId)
    } else if (!ready) {
      void initChat()
    }
  }
}

export const newChat = () => {
  if (!get().importingHistory) {
    set({ activeId: null })
    trimSessionCache()
  }
}

export const selectSession = (id: string) => {
  if (!get().importingHistory && get().sessions.some((session) => session.id === id)) {
    touchSession(id)
    set({ activeId: id })
    void ensureSessionLoaded(id)
    trimSessionCache()
  }
}

export const renameSession = (id: string, title: string) => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return
  }
  for (const [controller, sessionId] of titleRequests) {
    if (sessionId === id) {
      titleRequests.delete(controller)
    }
  }
  if (getSession(id)) {
    updateSession(id, (session) => ({ ...session, title }))
    persist(id)
  } else {
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, title } : session
      ),
    }))
    void db.renameSession(id, title).catch(db.reportStorageError('rename session'))
  }
}

/**
 * 删除会话；本地原件仅在没有其他会话引用时清理。远端文件不删：导入、编辑、重新生成都会复用同一个附件，
 * 同一服务端文件可能被多个会话引用，不维护引用计数。
 */
export const removeSession = (id: string): Promise<boolean> => {
  const task = removeSessionData(id).finally(() => deletionTasks.delete(task))
  deletionTasks.add(task)
  return task
}

const removeSessionData = async (id: string): Promise<boolean> => {
  if (get().importingHistory || deletingSessions.has(id)) {
    return false
  }
  const epoch = historyEpoch
  deletingSessions.add(id)
  try {
    for (const { sessionId, controller } of Object.values(get().streaming)) {
      if (sessionId === id) {
        controller.abort()
      }
    }
    stopSessionSummaries(id)
    // 等本会话的流与后台摘要收尾，避免删除之后又被收尾保存写回来。
    await waitForIdle(id)
    if (epoch !== historyEpoch) {
      return false
    }
    await db.deleteSession(id)
    if (epoch !== historyEpoch) {
      return true
    }
    sessionLoads.delete(id)
    sessionAccess.delete(id)
    unsavedSessions.delete(id)
    pendingFiles.delete(id)
    clearDraft(id)
    const removedReplyIds = new Set(
      getSession(id)?.messages.flatMap((message) =>
        message.role === 'assistant' ? [message.id] : []
      ) ?? []
    )
    set((state) => ({
      sessions: state.sessions.filter((session) => session.id !== id),
      sessionCache: Object.fromEntries(
        Object.entries(state.sessionCache).filter(([key]) => key !== id)
      ),
      sessionLoadErrors: Object.fromEntries(
        Object.entries(state.sessionLoadErrors).filter(([key]) => key !== id)
      ),
      sessionSaveErrors: Object.fromEntries(
        Object.entries(state.sessionSaveErrors).filter(([key]) => key !== id)
      ),
      summaryErrors:
        removedReplyIds.size > 0
          ? Object.fromEntries(
              Object.entries(state.summaryErrors).filter(([key]) => !removedReplyIds.has(key))
            )
          : state.summaryErrors,
      summaryBatches: Object.hasOwn(state.summaryBatches, id)
        ? Object.fromEntries(Object.entries(state.summaryBatches).filter(([key]) => key !== id))
        : state.summaryBatches,
      activeId: state.activeId === id ? null : state.activeId,
    }))
    return true
  } catch (error) {
    db.reportStorageError('delete session')(error)
    return false
  } finally {
    deletingSessions.delete(id)
    // 删除失败时保留会话，并保存停止生成后的最新状态。
    if (getSession(id)) {
      if (get().importingHistory) {
        unsavedSessions.add(id)
      } else {
        persist(id)
      }
    }
  }
}

export const stopReplyById = (replyId: string) => {
  const state = get()
  if (isReplyStreaming(state, replyId)) {
    state.streaming[replyId].controller.abort()
  }
}

export const stopReply = (sessionId: string) => {
  const state = get()
  const session = getSession(sessionId)
  const visible =
    session &&
    getVisibleMessages(session).findLast(
      (message) => state.streaming[message.id]?.sessionId === sessionId
    )
  if (visible) {
    stopReplyById(visible.id)
  } else {
    Object.values(state.streaming)
      .find((stream) => stream.sessionId === sessionId)
      ?.controller.abort()
  }
}

/**
 * 提交指定会话的最新草稿；null 表示新建会话。
 * 同步接收成功才清空草稿，附件原件由会话接管；保存失败仍通过保存入口重试。
 */
export const sendMessage = (targetSessionId: string | null) => {
  if (get().importingHistory || !get().ready) {
    return false
  }
  const prepared = prepareDraftMessage(getDraft(targetSessionId), useUploads.getState().tasks)
  if (!prepared) {
    return false
  }
  const { text, files } = prepared
  const now = Date.now()
  let sessionId = targetSessionId
  if (
    sessionId !== null &&
    (deletingSessions.has(sessionId) ||
      !getSession(sessionId) ||
      getVisibleStreamingReplyId(get(), getSession(sessionId)) !== null)
  ) {
    return false
  }
  if (sessionId === null) {
    const session: Session = {
      id: createId(),
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      rootMessageId: null,
    }
    sessionId = session.id
    touchSession(session.id)
    set((state) => ({
      sessions: [toSessionSummary(session), ...state.sessions],
      sessionCache: { ...state.sessionCache, [session.id]: session },
      activeId: session.id,
    }))
  }
  const current = getSession(sessionId)
  if (!current) {
    return false
  }
  const history = getVisibleMessages(current)
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: files.map(({ id, serverId, name, size, isImage, mimeType }) => ({
      id,
      serverId,
      // 草稿附件已上传成功，每张图片都在上传前检查过长边，超限的已缩小。
      imageSizeChecked: isImage,
      name,
      size,
      isImage,
      mimeType,
    })),
    createdAt: now,
  }
  const reply = createReply()
  updateSession(sessionId, (session) => ({
    ...appendBranch(session, history.at(-1)?.id ?? null, [question, reply]),
    updatedAt: now,
  }))
  if (files.length > 0) {
    pendingFiles.set(sessionId, [
      ...(pendingFiles.get(sessionId) ?? []),
      ...files.map(({ id, blob }) => ({ id, blob })),
    ])
  }
  persist(sessionId)
  clearSentDraft(targetSessionId)
  void streamReply(sessionId, reply, { history, question })
  return true
}

const spawnQuestion = (
  session: Session,
  parentId: string,
  content: string,
  switchToBranch: boolean,
  extras: Pick<UserMessage, 'anchor' | 'mergeParentIds'>
) => {
  const question: UserMessage = {
    ...extras,
    id: createId(),
    role: 'user',
    content,
    files: [],
    createdAt: Date.now(),
  }
  const reply = createReply()
  const history = getAncestorPath(session, parentId)
  updateSession(session.id, (current) => {
    const next = appendBranch(current, parentId, [question, reply], { select: switchToBranch })
    return {
      ...(switchToBranch ? selectNodePath(next, question.id) : next),
      updatedAt: question.createdAt,
    }
  })
  persist(session.id)
  void streamReply(session.id, reply, {
    history,
    question,
    mergeParentIds: question.mergeParentIds,
  })
  return question.id
}

export const sendBranchQuestion = (
  sessionId: string,
  parentAssistantId: string,
  content: string,
  options?: { anchor?: TextAnchor; switchToBranch?: boolean }
): string | null => {
  const session = getSession(sessionId)
  const text = content.trim()
  if (
    !session ||
    !text ||
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    getMessageIndex(session).get(parentAssistantId)?.role !== 'assistant'
  ) {
    return null
  }
  return spawnQuestion(session, parentAssistantId, text, options?.switchToBranch ?? false, {
    anchor: options?.anchor,
  })
}

export const sendMergedQuestion = (
  sessionId: string,
  parentAssistantIds: string[],
  content: string,
  options?: { switchToBranch?: boolean }
): string | null => {
  const session = getSession(sessionId)
  const text = content.trim()
  if (!session || !text || get().importingHistory || deletingSessions.has(sessionId)) {
    return null
  }
  const messages = getMessageIndex(session)
  const validParentIds = [...new Set(parentAssistantIds)].filter(
    (id) => isUsableReply(messages.get(id)) && !isReplyStreaming(get(), id)
  )
  if (validParentIds.length < 2) {
    return null
  }
  return spawnQuestion(session, validParentIds[0], text, options?.switchToBranch ?? true, {
    mergeParentIds: validParentIds,
  })
}

export const selectConversationNode = (sessionId: string, messageId: string): void => {
  if (!get().importingHistory && !deletingSessions.has(sessionId)) {
    updateSession(sessionId, (session) => selectNodePath(session, messageId))
    persist(sessionId)
  }
}

export const updateNodeLayout = (
  sessionId: string,
  questionId: string,
  position: NodePosition
): void => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y)
  ) {
    return
  }
  const session = getSession(sessionId)
  const previous = session?.nodeLayouts?.[questionId]
  if (
    !session ||
    getMessageIndex(session).get(questionId)?.role !== 'user' ||
    (previous?.x === position.x && previous.y === position.y)
  ) {
    return
  }
  updateSession(sessionId, (current) => ({
    ...current,
    nodeLayouts: { ...current.nodeLayouts, [questionId]: { ...position } },
  }))
  persist(sessionId)
}

export const resetNodeLayouts = (sessionId: string): void => {
  if (
    get().importingHistory ||
    deletingSessions.has(sessionId) ||
    !getSession(sessionId)?.nodeLayouts
  ) {
    return
  }
  updateSession(sessionId, (current) => ({ ...current, nodeLayouts: undefined }))
  persist(sessionId)
}

/** 在原问题下新增回答版本。后台节点重试时保留正在阅读的分支。 */
export const regenerateReply = (sessionId: string, messageId?: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session) {
    return
  }
  const visible = getVisibleMessages(session)
  const path = messageId === undefined ? visible : getAncestorPath(session, messageId)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    isReplyStreaming(get(), previous.id)
  ) {
    return
  }
  const history = path.slice(0, -2)
  const reply = createReply()
  const select = visible.some((message) => message.id === previous.id)
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, question.id, [reply], {
      select: select || question.selectedChildId === previous.id,
    }),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history, question })
}

/** 编辑提问后新增同父版本，保留原文件；旧问题的所有回答与后续对话仍可切回。 */
export const editMessage = (sessionId: string, messageId: string, content: string): boolean => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return false
  }
  const session = getSession(sessionId)
  if (!session) {
    return false
  }
  const path = getAncestorPath(session, messageId)
  const previous = path.at(-1)
  const text = content.trim()
  if (previous?.role !== 'user' || (!text && previous.files.length === 0)) {
    return false
  }
  const nextReply =
    previous.selectedChildId ??
    session.messages.findLast(
      (message) => message.role === 'assistant' && message.parentId === messageId
    )?.id
  if (isReplyStreaming(get(), nextReply)) {
    return false
  }
  const question: UserMessage = {
    id: createId(),
    role: 'user',
    content: text,
    files: previous.files,
    createdAt: Date.now(),
    anchor: previous.anchor,
    mergeParentIds: previous.mergeParentIds,
  }
  const reply = createReply()
  const select = getVisibleMessages(session).some((message) => message.id === messageId)
  updateSession(sessionId, (s) => ({
    ...appendBranch(s, path.at(-2)?.id ?? null, [question, reply], { select }),
    updatedAt: Date.now(),
  }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -1), question })
  return true
}

export const selectMessageVersion = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  updateSession(sessionId, (session) => selectVersion(session, messageId))
  persist(sessionId)
}

/** 继续最后一条未完成的回答：保留原消息与开关，仅将新流的内容追加到原块之后。 */
export const continueReply = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || isReplyStreaming(get(), messageId)) {
    return
  }
  const path = getAncestorPath(session, messageId)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (question?.role !== 'user' || previous?.role !== 'assistant' || !canContinueReply(previous)) {
    return
  }
  const { thinking, search } = useSettings.getState()
  stopReplySummary(messageId)
  const reply: AssistantMessage = {
    ...previous,
    // 未记录请求配置的回复，续写时使用默认模型和当前开关。
    model: previous.model ?? MODEL,
    thinking: previous.thinking ?? thinking,
    search: previous.search ?? search,
    status: 'pending',
    graphSummary: undefined,
    stopReason: undefined,
    stopDetails: undefined,
    error: undefined,
  }
  set((state) =>
    Object.hasOwn(state.summaryErrors, messageId)
      ? {
          summaryErrors: Object.fromEntries(
            Object.entries(state.summaryErrors).filter(([key]) => key !== messageId)
          ),
        }
      : state
  )
  updateReply(sessionId, reply)
  updateSession(sessionId, (s) => ({ ...s, updatedAt: Date.now() }))
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question, prefix: previous })
}

/** 附件补传失败后重试：保留原回答位置，重新补传并请求 */
export const retryUpload = (sessionId: string, messageId: string) => {
  if (get().importingHistory || deletingSessions.has(sessionId)) {
    return
  }
  const session = getSession(sessionId)
  if (!session || isReplyStreaming(get(), messageId)) {
    return
  }
  const path = getAncestorPath(session, messageId)
  const question = path.at(-2)
  const previous = path.at(-1)
  if (
    question?.role !== 'user' ||
    previous?.role !== 'assistant' ||
    previous.error?.kind !== 'upload'
  ) {
    return
  }
  const reply: AssistantMessage = { ...previous, status: 'pending', error: undefined }
  updateReply(sessionId, reply)
  persist(sessionId)
  void streamReply(sessionId, reply, { history: path.slice(0, -2), question })
}

type Request = {
  history: Message[]
  question: UserMessage
  prefix?: AssistantMessage
  mergeParentIds?: string[]
  mergeSession?: Session
}

const getRequestRounds = (request: Request) =>
  request.mergeSession && request.mergeParentIds
    ? getMergedContextRounds(request.mergeSession, request.mergeParentIds).flat()
    : getContextRounds(request.history)

/**
 * 将 serverId 写回所有引用同一附件的消息。传入 null 会清除超限旧图的 ID，触发补传。
 * 尺寸标记随有效 ID 保存，因为本地保留的是原图，刷新后可以直接复用已检查的上传副本。
 */
const saveServerIds = (
  sessionId: string,
  serverIds: ReadonlyMap<string, string | null>,
  checkedIds?: ReadonlyMap<string, string | null>
) => {
  if (serverIds.size === 0) {
    return
  }
  updateSession(sessionId, (session) =>
    reuseGraphTopology(session, {
      ...session,
      messages: session.messages.map((message) =>
        message.role === 'user' && message.files.some((file) => serverIds.has(file.id))
          ? {
              ...message,
              files: message.files.map((file) => {
                const serverId = serverIds.get(file.id)
                return serverId === undefined ||
                  (checkedIds && checkedIds.get(file.id) !== file.serverId)
                  ? file
                  : { ...file, serverId, imageSizeChecked: file.isImage && serverId !== null }
              }),
            }
          : message
      ),
    })
  )
  persist(sessionId)
}

/**
 * 附件的服务端 id：已有直接用；正在上传的等待同一任务；否则读取本地原件补传。
 * 本地也没有原件（导入的文档附件只有元数据）时返回 null，该附件只展示、不进入请求。
 */
const ensureServerId = async (apiKey: string, file: FileAttachment): Promise<string | null> => {
  if (file.serverId) {
    return file.serverId
  }
  const task = useUploads.getState().tasks[file.id]
  if (task?.status === 'done') {
    return task.serverId
  }
  const blob = await db.loadFile(file.id)
  if (!blob) {
    return null
  }
  return uploadAttachment(apiKey, file.id, blob, file.name, file.isImage)
}

/** 用会话里的最新消息替换请求快照：重传前会重置附件的 serverId，快照必须跟着更新 */
const refreshRequest = (sessionId: string, request: Request): Request => {
  const session = getSession(sessionId)
  if (!session) {
    return request
  }
  const byId = getMessageIndex(session)
  const pick = <T extends Message>(message: T): T =>
    (byId.get(message.id) as T | undefined) ?? message
  // Preserve the ancestor replies captured at send time, including when a parent is still streaming.
  const refresh = (message: Message) => (message.role === 'user' ? pick(message) : message)
  return {
    ...request,
    history: request.history.map(refresh),
    question: pick(request.question),
    mergeSession: request.mergeSession && {
      ...request.mergeSession,
      messages: request.mergeSession.messages.map(refresh),
    },
  }
}

/**
 * 发送前补齐附件的 serverId。
 * - 本轮提问的附件并行补齐，任一失败则整体失败，已成功的照常写回，重试时复用成功结果；
 * - 历史轮次（仅进入上下文的）中没有 serverId 的附件，多为导入的图片：从最新的消息往前逐张补传，
 *   失败静默跳过，该附件不进入本次请求，下次发送时再试。
 */
const prepareFiles = async (sessionId: string, request: Request, signal: AbortSignal) => {
  const epoch = historyEpoch
  // 服务端判定 file_id 失效时会清掉会话里的 serverId，先用最新消息替换请求快照，
  // 否则快照里仍是旧 id，补传会直接复用它。
  request = refreshRequest(sessionId, request)
  const apiKey = useSettings.getState().apiKey ?? ''
  const serverIds = new Map<string, string>()
  // 停止生成立即生效；上传本身不取消（输入框与其他消息可能共用同一任务），完成后照常写回 serverId
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(getAbortReason(signal)), { once: true })
  })
  // 旧图片超限时先清除 ID，交给下方已有的附件补传流程。
  const files = [
    ...request.question.files,
    ...getRequestRounds(request).flatMap(([user]) => user.files),
  ]
  const checkedIds = new Map(files.map((file) => [file.id, file.serverId]))
  const checked = await Promise.race([checkImageFileIds(files, signal), aborted])
  if (checked.size > 0) {
    saveServerIds(sessionId, checked, checkedIds)
    request = refreshRequest(sessionId, request)
  }
  const uploads = Promise.allSettled(
    request.question.files.map(async (file) => {
      const serverId = await ensureServerId(apiKey, file)
      if (serverId && serverId !== file.serverId) {
        serverIds.set(file.id, serverId)
      }
    })
  )
  void uploads.then(() => {
    if (epoch === historyEpoch) {
      saveServerIds(sessionId, serverIds)
    }
  })
  const results = await Promise.race([uploads, aborted])
  const failed = results.find((result) => result.status === 'rejected')
  if (failed) {
    throw failed.reason
  }

  const pending = new Map<string, FileAttachment>()
  for (const [user] of getRequestRounds(request).reverse()) {
    for (const file of user.files) {
      if (!file.serverId && !serverIds.has(file.id) && !pending.has(file.id)) {
        pending.set(file.id, file)
      }
    }
  }
  for (const file of pending.values()) {
    throwIfAborted(signal)
    try {
      const serverId = await Promise.race([ensureServerId(apiKey, file), aborted])
      if (serverId && epoch === historyEpoch) {
        serverIds.set(file.id, serverId)
        saveServerIds(sessionId, new Map([[file.id, serverId]]))
      }
    } catch {
      throwIfAborted(signal)
    }
  }

  // 用补齐后的会话重新取历史与提问，保证请求里都是 serverId
  return refreshRequest(sessionId, request)
}

/** 本次请求实际会用到的服务端 file_id */
const collectServerFileIds = (request: Request): Set<string> => {
  const ids = new Set<string>()
  const add = (files: FileAttachment[]) => {
    for (const file of files) {
      if (file.serverId) {
        ids.add(file.serverId)
      }
    }
  }
  add(request.question.files)
  for (const [user] of getRequestRounds(request)) {
    add(user.files)
  }
  return ids
}

/**
 * 服务端判定 file_id 失效时，清掉对应附件的 serverId 并丢弃旧的上传任务，
 * 下一次补齐会重新读取本地原件上传。报错里点名了 file_id 就只重置这些，
 * 没点名（如 invalid file_id）则重置本次请求用到的全部附件。
 */
const reuploadInvalidatedFiles = (sessionId: string, request: Request, error: unknown): boolean => {
  if (!(error instanceof ApiError) || !getFileErrorCode(error)) {
    return false
  }
  const mentioned = extractFileIds(error.message)
  // 没点名时只重置失败请求实际发送的 ID，保留其他流刚补传的文件。
  const targets = mentioned.length > 0 ? new Set(mentioned) : collectServerFileIds(request)
  const session = getSession(sessionId)
  if (targets.size === 0 || !session) {
    return false
  }
  const localIds: string[] = []
  const messages = session.messages.map((message) => {
    if (message.role !== 'user') {
      return message
    }
    let changed = false
    const files = message.files.map((file) => {
      if (!file.serverId || !targets.has(file.serverId)) {
        return file
      }
      localIds.push(file.id)
      changed = true
      return { ...file, serverId: null }
    })
    return changed ? { ...message, files } : message
  })
  if (localIds.length === 0) {
    const sent = collectServerFileIds(request)
    const current = collectServerFileIds(refreshRequest(sessionId, request))
    return [...targets].some((id) => sent.has(id) && !current.has(id))
  }
  updateSession(sessionId, (current) => reuseGraphTopology(current, { ...current, messages }))
  // 上传任务里可能还留着同一个失效的 serverId，清掉后 ensureServerId 才会重新上传
  localIds.forEach(cancelUpload)
  persist(sessionId)
  return true
}

/** 重传前的退避等待；停止生成时立即返回，由调用方按已停止收尾 */
const waitForRetry = (attempt: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    function onAbort() {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      FILE_RETRY_BASE_DELAY * 2 ** attempt
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 请求并消费流：先补齐附件的 serverId，再发请求；流式增量按动画帧刷新内存，完成、失败或停止后落盘。
 * 补传失败时回复记为 upload 错误，可重试。
 * 服务端判定 file_id 失效时重新补传后重发，退避重试且次数有上限，超过则按原始报错收尾。
 */
const streamReply = async (sessionId: string, initial: AssistantMessage, request: Request) => {
  const epoch = historyEpoch
  const controller = new AbortController()
  const session = getSession(sessionId)
  const mergeParentIds = request.mergeParentIds ?? request.question.mergeParentIds
  request = { ...request, mergeParentIds, mergeSession: mergeParentIds ? session : undefined }
  if (!session?.title) {
    titleRequests.set(controller, sessionId)
  }
  set((state) => ({
    streaming: { ...state.streaming, [initial.id]: { sessionId, controller } },
  }))
  let reply = initial
  let frame = 0
  const flush = () => {
    cancelAnimationFrame(frame)
    frame = 0
    updateReply(sessionId, reply)
  }
  streamFlushes.set(initial.id, { sessionId, flush })

  try {
    for (let attempt = 0; ; attempt += 1) {
      /** 附件补齐前出错属于上传失败，请求还没有发出 */
      let preparing = true
      let receivedContent = false
      let sentRequest = request
      try {
        const prepared = await prepareFiles(sessionId, request, controller.signal)
        throwIfAborted(controller.signal)
        sentRequest = prepared
        preparing = false
        // 附件就绪后获取本轮信息；续写沿用原回答快照，重新生成的快照独立保存。
        const latestReminder = prepared.prefix
          ? prepared.prefix.latestReminder
          : createLatestReminder(useSettings.getState())
        reply = { ...reply, latestReminder }
        updateReply(sessionId, reply)
        persist(sessionId)
        const messages =
          prepared.mergeSession && prepared.mergeParentIds
            ? toMergedRequestMessages(
                prepared.mergeSession,
                prepared.mergeParentIds,
                prepared.question,
                prepared.prefix,
                initial.thinking ?? false,
                latestReminder
              )
            : toRequestMessages(
                prepared.history,
                prepared.question,
                prepared.prefix,
                initial.thinking ?? false,
                latestReminder
              )
        const events = streamMessage(
          useSettings.getState().apiKey ?? '',
          {
            model: initial.model ?? MODEL,
            system: SYSTEM_PROMPT,
            messages,
            thinking: { type: initial.thinking ? 'enabled' : 'disabled' },
            safety_check: SAFETY_CHECK,
            tools: serverTools(initial.search ?? false),
            ...(titleRequests.has(controller) ? { title: { enabled: true } } : {}),
          },
          controller.signal
        )
        const blockIndexes = new Map<number, number>()
        for await (const event of events) {
          receivedContent ||= event.type === 'content_block_start'
          if (
            event.type === 'message_delta' &&
            (event.delta.stop_reason === 'end_turn' || event.delta.stop_reason === 'max_tokens') &&
            event.delta.title?.trim() &&
            titleRequests.has(controller) &&
            !controller.signal.aborted &&
            !get().importingHistory
          ) {
            const title = event.delta.title.trim()
            updateSession(sessionId, (session) => (session.title ? session : { ...session, title }))
            titleRequests.delete(controller)
          }
          reply = applyEvent(reply, event, Date.now(), blockIndexes)
          if (document.visibilityState === 'hidden') {
            flush()
          } else {
            frame ||= requestAnimationFrame(flush)
          }
        }
        reply = settleReply(reply, controller.signal.aborted ? 'stopped' : 'done', Date.now())
        break
      } catch (error) {
        if (controller.signal.aborted) {
          reply = settleReply(reply, 'stopped', Date.now())
          break
        }
        if (preparing) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'upload',
            message: '',
            localMessage: describeUploadError(error),
            retryable: isRetryableApiError(error),
          })
          break
        }
        // 附件失效：重新补传后重发。收到过内容块（含丢弃的客户端工具）后不自动重发。
        if (
          attempt < FILE_RETRY_LIMIT &&
          !receivedContent &&
          reuploadInvalidatedFiles(sessionId, sentRequest, error)
        ) {
          await waitForRetry(attempt, controller.signal)
          if (controller.signal.aborted) {
            reply = settleReply(reply, 'stopped', Date.now())
            break
          }
          continue
        }
        if (error instanceof ApiError && error.kind === 'interrupted' && reply.stopReason) {
          // 已收到 message_delta 的结束原因，只是缺了结尾的 message_stop
          reply = settleReply(reply, 'done', Date.now())
        } else if (error instanceof ApiError) {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: error.kind,
            message: error.message,
            status: error.status,
            localMessage: error.localMessage,
          })
        } else {
          reply = settleReply(reply, 'error', Date.now(), {
            kind: 'protocol',
            message: error instanceof Error ? error.message : String(error),
          })
        }
        break
      }
    }
  } finally {
    titleRequests.delete(controller)
    streamFlushes.delete(initial.id)
    cancelAnimationFrame(frame)
    updateReply(sessionId, reply)
    persist(sessionId)
    set((state) => ({
      streaming: Object.fromEntries(
        Object.entries(state.streaming).filter(([id]) => id !== initial.id)
      ),
    }))
    if (
      epoch === historyEpoch &&
      reply.status === 'done' &&
      !get().importingHistory &&
      !deletingSessions.has(sessionId) &&
      useSettings.getState().graphAutoSummary &&
      useSettings.getState().apiKey?.trim()
    ) {
      const latestSession = getSession(sessionId)
      const byId = latestSession ? getMessageIndex(latestSession) : undefined
      const latestReply = byId?.get(reply.id)
      const latestQuestion =
        latestReply?.role === 'assistant' && latestReply.parentId != null
          ? byId?.get(latestReply.parentId)
          : undefined
      if (
        latestQuestion?.role === 'user' &&
        latestReply?.role === 'assistant' &&
        needsGraphSummary(latestQuestion, latestReply)
      ) {
        void summarizeReply(sessionId, latestReply.id)
      }
    }
  }
}

const saveReplySummary = (sessionId: string, replyId: string, graphSummary: ReplyGraphSummary) => {
  updateSession(sessionId, (session) =>
    reuseGraphTopology(session, {
      ...session,
      messages: session.messages.map((message) =>
        message.id === replyId && message.role === 'assistant'
          ? { ...message, graphSummary }
          : message
      ),
    })
  )
  persist(sessionId)
}

export const stopReplySummary = (replyId: string) => {
  const state = get()
  if (isReplySummarizing(state, replyId)) {
    state.summarizing[replyId].controller.abort()
  }
}

export const stopSessionSummaries = (sessionId: string) => {
  sessionSummaryBatches.get(sessionId)?.abort()
  for (const entry of Object.values(get().summarizing)) {
    if (entry.sessionId === sessionId) {
      entry.controller.abort()
    }
  }
}

export type SummaryResult = { ok: true } | { ok: false; aborted?: boolean; error?: unknown }

/** 为单条回复后台提炼对话图谱摘要；不改变消息顺序、拓扑结构或会话更新时间。 */
export const summarizeReply = async (
  sessionId: string,
  replyId: string,
  options?: { force?: boolean; signal?: AbortSignal }
): Promise<SummaryResult> => {
  const state = get()
  if (
    state.importingHistory ||
    deletingSessions.has(sessionId) ||
    isReplyStreaming(state, replyId) ||
    isReplySummarizing(state, replyId)
  ) {
    return { ok: false }
  }
  const apiKey = useSettings.getState().apiKey?.trim()
  if (!apiKey) {
    return { ok: false }
  }
  const session = getSession(sessionId)
  if (!session) {
    return { ok: false }
  }
  const byId = getMessageIndex(session)
  const reply = byId.get(replyId)
  const question = reply?.parentId != null ? byId.get(reply.parentId) : undefined
  if (question?.role !== 'user' || reply?.role !== 'assistant' || !isUsableReply(reply)) {
    return { ok: false }
  }
  if (!options?.force && reply.graphSummary) {
    return { ok: true }
  }
  if (options?.signal?.aborted) {
    return { ok: false, aborted: true }
  }

  const epoch = historyEpoch
  const controller = new AbortController()
  const onParentAbort = () => controller.abort()
  options?.signal?.addEventListener('abort', onParentAbort, { once: true })

  set((current) => ({
    summarizing: { ...current.summarizing, [replyId]: { sessionId, controller } },
    summaryErrors: Object.hasOwn(current.summaryErrors, replyId)
      ? Object.fromEntries(Object.entries(current.summaryErrors).filter(([key]) => key !== replyId))
      : current.summaryErrors,
  }))

  try {
    const summary = await generateGraphSummary(apiKey, question, reply, controller.signal)
    if (
      epoch !== historyEpoch ||
      controller.signal.aborted ||
      get().importingHistory ||
      deletingSessions.has(sessionId) ||
      isReplyStreaming(get(), replyId)
    ) {
      return { ok: false, aborted: true }
    }
    const latestSession = getSession(sessionId)
    const latestReply = latestSession ? getMessageIndex(latestSession).get(replyId) : undefined
    if (latestReply?.role !== 'assistant') {
      return { ok: false }
    }
    saveReplySummary(sessionId, replyId, summary)
    return { ok: true }
  } catch (error) {
    if (controller.signal.aborted) {
      return { ok: false, aborted: true }
    }
    if (epoch === historyEpoch && !get().importingHistory && !deletingSessions.has(sessionId)) {
      set((current) => ({
        summaryErrors: { ...current.summaryErrors, [replyId]: true },
      }))
    }
    return { ok: false, error }
  } finally {
    options?.signal?.removeEventListener('abort', onParentAbort)
    set((current) => ({
      summarizing: Object.fromEntries(
        Object.entries(current.summarizing).filter(([id]) => id !== replyId)
      ),
    }))
    trimSessionCache()
  }
}

export type BatchSummaryResult = {
  summarized: number
  failed: number
  aborted: boolean
  fatalError?: unknown
}

/** 批量为当前会话中尚未摘要的历史长回复生成精简摘要（限并发、可随时中止）。 */
export const summarizeSession = async (sessionId: string): Promise<BatchSummaryResult> => {
  const state = get()
  if (
    state.importingHistory ||
    deletingSessions.has(sessionId) ||
    sessionSummaryBatches.has(sessionId)
  ) {
    return { summarized: 0, failed: 0, aborted: false }
  }
  const targets = getMissingSummaryReplyIds(state, sessionId)
  if (targets.length === 0) {
    return { summarized: 0, failed: 0, aborted: false }
  }

  const batchController = new AbortController()
  sessionSummaryBatches.set(sessionId, batchController)
  set((current) => ({
    summaryBatches: {
      ...current.summaryBatches,
      [sessionId]: { total: targets.length, done: 0 },
    },
  }))

  let cursor = 0
  let summarized = 0
  let failed = 0
  let fatalError: unknown

  const runWorker = async () => {
    while (!batchController.signal.aborted) {
      const index = cursor
      cursor += 1
      if (index >= targets.length) {
        return
      }
      const replyId = targets[index]
      const result = await summarizeReply(sessionId, replyId, { signal: batchController.signal })
      if (result.ok) {
        summarized += 1
      } else if (!result.aborted) {
        failed += 1
        const condition = classifyApiError(result.error)
        if (
          condition === 'unauthorized' ||
          condition === 'insufficientBalance' ||
          condition === 'rateLimited'
        ) {
          fatalError ??= result.error
          batchController.abort()
        }
      }
      set((current) => {
        const batch = current.summaryBatches[sessionId]
        return batch
          ? {
              summaryBatches: {
                ...current.summaryBatches,
                [sessionId]: { ...batch, done: Math.min(batch.total, batch.done + 1) },
              },
            }
          : current
      })
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(SUMMARY_BATCH_CONCURRENCY, targets.length) }, runWorker)
    )
    return { summarized, failed, aborted: batchController.signal.aborted, fatalError }
  } finally {
    if (sessionSummaryBatches.get(sessionId) === batchController) {
      sessionSummaryBatches.delete(sessionId)
    }
    set((current) =>
      Object.hasOwn(current.summaryBatches, sessionId)
        ? {
            summaryBatches: Object.fromEntries(
              Object.entries(current.summaryBatches).filter(([key]) => key !== sessionId)
            ),
          }
        : current
    )
    trimSessionCache()
  }
}
