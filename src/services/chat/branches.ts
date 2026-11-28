import type { AssistantMessage, Message, Session, UserMessage } from './types.js'

const messageIndexes = new WeakMap<Message[], ReadonlyMap<string, Message>>()
const visiblePaths = new WeakMap<Session, Message[]>()

export const getMessageIndex = (session: Session): ReadonlyMap<string, Message> => {
  const existing = messageIndexes.get(session.messages)
  if (existing) {
    return existing
  }
  const index = new Map(session.messages.map((message) => [message.id, message]))
  messageIndexes.set(session.messages, index)
  return index
}

/** 将线性消息列表规范化为单分支，保留消息 ID、内容及时间。 */
export const normalizeSession = (session: Session): Session =>
  session.rootMessageId !== undefined
    ? session
    : {
        ...session,
        rootMessageId: session.messages[0]?.id ?? null,
        messages: session.messages.map((message, index, messages) => ({
          ...message,
          parentId: messages[index - 1]?.id ?? null,
          selectedChildId: messages[index + 1]?.id,
        })),
      }

/** Older ZIP imports used per-session numeric reply IDs. Reply streams use a global ID index. */
export const scopeLegacyReplyIds = (session: Session): Session => {
  const ids = new Map<string, string>()
  for (const message of session.messages) {
    if (message.role === 'assistant' && /^\d+$/.test(message.id)) {
      ids.set(message.id, `legacy:${session.id}:${message.id}`)
    }
  }
  if (ids.size === 0) {
    return session
  }
  const scoped = (id: string) => ids.get(id) ?? id
  return {
    ...session,
    rootMessageId:
      session.rootMessageId == null ? session.rootMessageId : scoped(session.rootMessageId),
    messages: session.messages.map((message) => {
      const links = {
        id: scoped(message.id),
        parentId: message.parentId == null ? message.parentId : scoped(message.parentId),
        selectedChildId:
          message.selectedChildId === undefined ? undefined : scoped(message.selectedChildId),
      }
      return message.role === 'user'
        ? {
            ...message,
            ...links,
            anchor: message.anchor && {
              ...message.anchor,
              parentMessageId: scoped(message.anchor.parentMessageId),
            },
            mergeParentIds: message.mergeParentIds?.map(scoped),
          }
        : { ...message, ...links }
    }),
  }
}

/** 展示内容与请求上下文共用当前选中的分支路径。 */
export const getVisibleMessages = (session: Session): Message[] => {
  if (session.rootMessageId === undefined) {
    return session.messages
  }
  const existing = visiblePaths.get(session)
  if (existing) {
    return existing
  }
  const byId = getMessageIndex(session)
  const visited = new Set<string>()
  const path: Message[] = []
  let id = session.rootMessageId
  while (id && !visited.has(id)) {
    const message = byId.get(id)
    if (!message) {
      break
    }
    path.push(message)
    visited.add(id)
    id = message.selectedChildId ?? null
  }
  visiblePaths.set(session, path)
  return path
}

export const getAncestorPath = (
  original: Session,
  messageId: string | null | undefined
): Message[] => {
  if (messageId == null) {
    return []
  }
  const session = normalizeSession(original)
  const byId = getMessageIndex(session)
  const visited = new Set<string>()
  const path: Message[] = []
  let id: string | null | undefined = messageId
  while (id != null && !visited.has(id)) {
    const message = byId.get(id)
    if (!message) {
      break
    }
    visited.add(id)
    path.push(message)
    id = message.parentId
  }
  return path.reverse()
}

export type MessageVersions = { ids: string[]; index: number }

/** 一次遍历收集兄弟版本；版本列表未变化时复用旧对象与索引，避免流式正文更新重绘历史消息。 */
export const buildMessageVersions = (
  session: Session,
  previous: ReadonlyMap<string, MessageVersions>
): ReadonlyMap<string, MessageVersions> => {
  const groups = new Map<string | null | undefined, string[]>()
  for (const message of session.messages) {
    const key = session.rootMessageId === undefined ? message.id : message.parentId
    const ids = groups.get(key)
    if (ids) {
      ids.push(message.id)
    } else {
      groups.set(key, [message.id])
    }
  }

  const versions = new Map<string, MessageVersions>()
  let unchanged = previous.size === session.messages.length
  for (const ids of groups.values()) {
    const cachedIds = previous.get(ids[0])?.ids
    const stableIds =
      cachedIds?.length === ids.length && ids.every((id, index) => id === cachedIds[index])
        ? cachedIds
        : ids
    ids.forEach((id, index) => {
      const cached = previous.get(id)
      const version =
        cached?.ids === stableIds && cached.index === index ? cached : { ids: stableIds, index }
      versions.set(id, version)
      if (version !== cached) {
        unchanged = false
      }
    })
  }
  return unchanged ? previous : versions
}

/** 新消息挂在指定父节点下，并选择新分支；原节点与其后续对话保持不变。 */
export const appendBranch = (
  original: Session,
  parentId: string | null,
  messages: Message[],
  { select = true }: { select?: boolean } = {}
): Session => {
  const session = normalizeSession(original)
  const first = messages[0]
  if (!first) {
    return session
  }
  return {
    ...session,
    rootMessageId:
      parentId === null && (select || session.rootMessageId === null)
        ? first.id
        : session.rootMessageId,
    messages: [
      ...(select && parentId !== null
        ? session.messages.map((message) =>
            message.id === parentId ? { ...message, selectedChildId: first.id } : message
          )
        : session.messages),
      ...messages.map((message, index) => ({
        ...message,
        parentId: messages[index - 1]?.id ?? parentId,
        selectedChildId: messages[index + 1]?.id,
      })),
    ],
  }
}

export const getSelectedReply = (
  question: UserMessage,
  replies: readonly AssistantMessage[]
): AssistantMessage | undefined =>
  replies.find((reply) => reply.id === question.selectedChildId) ?? replies.at(-1)

export const selectNodePath = (original: Session, targetMessageId: string): Session => {
  const session = normalizeSession(original)
  const path = getAncestorPath(session, targetMessageId)
  const root = path[0]
  const target = path.at(-1)
  if (!root || !target || root.parentId != null) {
    return original
  }
  const selection = new Map<string, string | undefined>()
  for (let i = 0; i + 1 < path.length; i++) {
    if (path[i].selectedChildId !== path[i + 1].id) {
      selection.set(path[i].id, path[i + 1].id)
    }
  }
  const selected = target.selectedChildId
    ? getMessageIndex(session).get(target.selectedChildId)
    : undefined
  if (selected?.parentId !== target.id) {
    const reply =
      target.role === 'user'
        ? session.messages.findLast(
            (message) => message.role === 'assistant' && message.parentId === target.id
          )
        : undefined
    if (reply?.id !== target.selectedChildId) {
      selection.set(target.id, reply?.id)
    }
  }
  if (selection.size === 0 && root.id === session.rootMessageId) {
    return session
  }
  return {
    ...session,
    rootMessageId: root.id,
    messages: session.messages.map((message) =>
      selection.has(message.id)
        ? { ...message, selectedChildId: selection.get(message.id) }
        : message
    ),
  }
}

export const indexReplies = (session: Session): Map<string, AssistantMessage[]> => {
  const replies = new Map<string, AssistantMessage[]>()
  for (const message of session.messages) {
    if (message.role !== 'assistant' || message.parentId == null) {
      continue
    }
    const siblings = replies.get(message.parentId)
    if (siblings) {
      siblings.push(message)
    } else {
      replies.set(message.parentId, [message])
    }
  }
  return replies
}

type DerivedBranch = {
  questionId: string
  question: UserMessage
  replyId: string | undefined
  status: AssistantMessage['status'] | undefined
  isMerge: boolean
  anchor: UserMessage['anchor']
}

const noBranches: readonly DerivedBranch[] = []
const derivedByMessages = new WeakMap<Message[], Map<string, DerivedBranch[]>>()
const derivedByQuestion = new WeakMap<UserMessage, DerivedBranch>()

export const getDerivedBranches = (
  original: Session,
  assistantMessageId: string
): readonly DerivedBranch[] => {
  const existing = derivedByMessages.get(original.messages)
  if (existing) {
    return existing.get(assistantMessageId) ?? noBranches
  }
  const session = normalizeSession(original)
  const replies = indexReplies(session)
  const byParent = new Map<string, DerivedBranch[]>()
  for (const question of session.messages) {
    if (question.role !== 'user') {
      continue
    }
    const parents = new Set(question.mergeParentIds)
    if (question.parentId != null) {
      parents.add(question.parentId)
    }
    if (parents.size === 0) {
      continue
    }
    const candidates = replies.get(question.id)
    const reply =
      candidates?.find((item) => item.id === question.selectedChildId) ?? candidates?.[0]
    const previous = derivedByQuestion.get(question)
    const branch =
      previous && previous.replyId === reply?.id && previous.status === reply?.status
        ? previous
        : {
            questionId: question.id,
            question,
            replyId: reply?.id,
            status: reply?.status,
            isMerge: (question.mergeParentIds?.length ?? 0) > 1,
            anchor: question.anchor,
          }
    derivedByQuestion.set(question, branch)
    for (const parent of parents) {
      const siblings = byParent.get(parent)
      if (siblings) {
        siblings.push(branch)
      } else {
        byParent.set(parent, [branch])
      }
    }
  }
  derivedByMessages.set(original.messages, byParent)
  return byParent.get(assistantMessageId) ?? noBranches
}

/** 仅允许切换当前路径上某一节点的兄弟版本，恢复该版本已选中的后续分支。 */
export const selectVersion = (original: Session, messageId: string): Session => {
  const session = normalizeSession(original)
  const message = session.messages.find((item) => item.id === messageId)
  if (!message || !getVisibleMessages(session).some((item) => item.parentId === message.parentId)) {
    return original
  }
  return {
    ...session,
    rootMessageId: message.parentId === null ? message.id : session.rootMessageId,
    messages: session.messages.map((item) =>
      item.id === message.parentId ? { ...item, selectedChildId: message.id } : item
    ),
  }
}
