import type { TranslationKey } from '../../i18n/index.js'
import { getMessageIndex } from '../../services/chat/branches.js'
import type { AssistantMessage, Session } from '../../services/chat/types.js'

export const compactSnippet = (text: string, limit: number) => {
  const preview = text
    .slice(0, limit * 3)
    .replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1')
    .replace(/(^|\s)#{1,6}(?=\s|$)|[`*_~]/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (preview.length <= limit) {
    return preview
  }
  return `${preview.slice(0, limit - 1).trimEnd()}…`
}

export const getSourceQuestionSnippet = (session: Session | undefined, replyId: string) => {
  if (!session) {
    return ''
  }
  const messages = getMessageIndex(session)
  const reply = messages.get(replyId)
  const question = reply?.parentId == null ? undefined : messages.get(reply.parentId)
  return question?.role === 'user' ? compactSnippet(question.content, 52) : ''
}

const STATUS_LABELS = {
  pending: 'graphReplyPending',
  streaming: 'graphReplyStreaming',
  done: 'graphReplyDone',
  stopped: 'graphReplyStopped',
  error: 'graphReplyError',
} satisfies Record<AssistantMessage['status'], TranslationKey>

export const getReplyStatusLabel = (
  status: AssistantMessage['status'] | undefined,
  thinking = false
): TranslationKey => {
  if (thinking && (status === 'pending' || status === 'streaming')) {
    return 'graphReplyThinking'
  }
  return status ? STATUS_LABELS[status] : 'graphNoReply'
}
