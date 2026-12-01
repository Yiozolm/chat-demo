import { streamMessage } from '../api/client.js'
import type { ChatModel, StopReason } from '../api/types.js'
import { isUsableReply } from './reply.js'
import type { AssistantMessage, ReplyGraphSummary, UserMessage } from './types.js'

const SUMMARY_MODEL: ChatModel = 'deepseek-flash'
const SAFETY_CHECK = { level: 'high' } as const

/** 约等于图谱卡片内 1 行标题（~18 个汉字 / ~36 个英文字符）的视觉宽度 */
const QUESTION_CONDENSE_WIDTH = 36
/** 约等于图谱卡片内 2 行正文（~42 个汉字 / ~84 个英文字符）的视觉宽度 */
const REPLY_SUMMARY_WIDTH = 84
/** 多行结构化回复（列表、分段、代码等）触发摘要的较低宽度阈值 */
const MULTILINE_REPLY_SUMMARY_WIDTH = 56
/** 长提问或引用/汇聚追问触发摘要时，回复至少应包含一定正文量 */
const LONG_QUESTION_MIN_REPLY_WIDTH = 40

const MAX_QUESTION_INPUT_CHARS = 800
const MAX_REPLY_INPUT_CHARS = 4000
const MAX_SUMMARY_QUESTION_CHARS = 48
const MAX_SUMMARY_REPLY_CHARS = 180

const CJK_OR_FULLWIDTH = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/

const summaryNeededCache = new WeakMap<
  AssistantMessage,
  { question: UserMessage; needed: boolean }
>()

const stripCitationMarkers = (text: string) => text.replace(/\[citation:\d+\]/g, '')

const stripPlainText = (text: string) =>
  stripCitationMarkers(text)
    .replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1')
    .replace(/(^|\s)#{1,6}(?=\s|$)|[`*_~]/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

const measureVisualWidth = (text: string): number => {
  let width = 0
  for (const ch of text) {
    width += CJK_OR_FULLWIDTH.test(ch) ? 2 : 1
  }
  return width
}

const getRawReplyText = (reply: AssistantMessage): string =>
  stripCitationMarkers(
    reply.blocks
      .map((block) => (block.type === 'text' && !block.isTemplate ? block.text : ''))
      .join('')
  ).trim()

/** 判断提问是否较长或含引用/汇聚语境，需要同时提炼简短主题标题 */
export const shouldCondenseQuestion = (question: UserMessage): boolean => {
  const plain = stripPlainText(question.content)
  return (
    measureVisualWidth(plain) > QUESTION_CONDENSE_WIDTH ||
    question.content.includes('\n') ||
    question.anchor !== undefined ||
    (question.mergeParentIds?.length ?? 0) > 1
  )
}

/**
 * 判断该轮问答是否需要 AI 浓缩摘要：极短的一问一答已能完整呈现在图谱卡片中，直接跳过以节省 Token。
 * 结果按 (reply, question) 引用缓存，保证图谱选择器 O(1) 读取。
 */
export const needsGraphSummary = (
  question: UserMessage | undefined,
  reply: AssistantMessage | undefined
): boolean => {
  if (!question || !reply || !isUsableReply(reply)) {
    return false
  }
  const cached = summaryNeededCache.get(reply)
  if (cached && cached.question === question) {
    return cached.needed
  }
  const rawReply = getRawReplyText(reply)
  const plainReply = stripPlainText(rawReply)
  const replyWidth = measureVisualWidth(plainReply)
  const needed =
    replyWidth > REPLY_SUMMARY_WIDTH ||
    (rawReply.includes('\n') && replyWidth > MULTILINE_REPLY_SUMMARY_WIDTH) ||
    (shouldCondenseQuestion(question) && replyWidth > LONG_QUESTION_MIN_REPLY_WIDTH)
  summaryNeededCache.set(reply, { question, needed })
  return needed
}

const clipHeadTail = (text: string, maxChars: number, headChars: number, tailChars: number) => {
  if (text.length <= maxChars) {
    return text
  }
  return `${text.slice(0, headChars).trimEnd()}\n…\n${text.slice(-tailChars).trimStart()}`
}

const buildQuestionInput = (question: UserMessage): string => {
  const parts: string[] = []
  if (question.anchor?.quote.trim()) {
    parts.push(`[引用片段] ${clipHeadTail(question.anchor.quote.trim(), 240, 180, 50)}`)
  }
  const body = question.content.trim()
  if (body) {
    parts.push(body)
  } else if (question.files.length > 0) {
    parts.push(`[附件] ${question.files.map((file) => file.name).join(', ')}`)
  }
  return clipHeadTail(parts.join('\n'), MAX_QUESTION_INPUT_CHARS, 600, 150)
}

const buildSystemPrompt = (condenseQuestion: boolean) =>
  condenseQuestion
    ? [
        '你是一个对话图谱信息浓缩助手。请将下面的一轮用户提问与助手回复浓缩为适合放在窄卡片里的简明摘要。',
        '严格要求：',
        '1. 仅输出合法的单个 JSON 对象，不要包含任何 Markdown 代码块标记或额外说明：{"question":"...","reply":"..."}',
        '2. 使用与原问答一致的语言（中文问答用中文，英文问答用英文）。',
        '3. question：提炼核心主题短标题，中文不超过 16 字（英文不超过 8 词），不带引号或“问题：”前缀。',
        '4. reply：直接给出核心结论、答案或关键要点（1–2 句，中文 28–55 字，英文 15–32 词）；禁止使用“这段回复介绍了”“助手解释了”“The assistant explains”等元描述；纯文本，不要使用 Markdown 符号。',
        '5. 忠实于原回复内容，不编造事实。',
      ].join('\n')
    : [
        '你是一个对话图谱信息浓缩助手。请将下面助手的回复浓缩为适合放在窄卡片里的核心结论摘要。',
        '严格要求：',
        '1. 仅输出合法的单个 JSON 对象，不要包含任何 Markdown 代码块标记或额外说明：{"reply":"..."}',
        '2. 使用与原问答一致的语言（中文问答用中文，英文问答用英文）。',
        '3. reply：直接给出核心结论、答案或关键要点（1–2 句，中文 28–55 字，英文 15–32 词）；禁止使用“这段回复介绍了”“助手解释了”“The assistant explains”等元描述；纯文本，不要使用 Markdown 符号。',
        '4. 忠实于原回复内容，不编造事实。',
      ].join('\n')

const buildUserPrompt = (questionText: string, replyText: string) =>
  `<question>\n${questionText}\n</question>\n\n<reply>\n${replyText}\n</reply>`

const cleanSummaryLine = (value: string, maxChars: number): string => {
  const cleaned = value
    .replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, '$1')
    .replace(/(^|\s)#{1,6}(?=\s|$)|[`*_~]/g, '$1')
    .replace(/^\s*[-•·]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'“”‘’「」『』]+|["'“”‘’「」『』]+$/g, '')
    .trim()
  if (cleaned.length <= maxChars) {
    return cleaned
  }
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
}

const stripCodeFence = (raw: string): string => {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  return fenced ? fenced[1].trim() : trimmed
}

const tryParseJson = (text: string): Record<string, unknown> | null => {
  const candidates = [text]
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start !== -1 && end > start) {
    candidates.push(text.slice(start, end + 1))
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // 继续尝试兜底解析
    }
  }
  return null
}

export const parseGraphSummaryOutput = (
  raw: string,
  condenseQuestion: boolean
): ReplyGraphSummary | null => {
  const stripped = stripCodeFence(raw)
  if (!stripped) {
    return null
  }
  const parsed = tryParseJson(stripped)
  if (parsed && typeof parsed.reply === 'string') {
    const reply = cleanSummaryLine(parsed.reply, MAX_SUMMARY_REPLY_CHARS)
    if (!reply) {
      return null
    }
    const question =
      condenseQuestion && typeof parsed.question === 'string'
        ? cleanSummaryLine(parsed.question, MAX_SUMMARY_QUESTION_CHARS)
        : ''
    return question ? { question, reply } : { reply }
  }
  // 模型未严格按 JSON 输出时的纯文本兜底：去除常见前缀，提取有效结论
  const fallback = cleanSummaryLine(
    stripped.replace(/^(?:摘要|总结|结论|回复摘要|summary)\s*[:：]\s*/i, ''),
    MAX_SUMMARY_REPLY_CHARS
  )
  return fallback ? { reply: fallback } : null
}

/**
 * 调用轻量非思考模型为单轮问答提炼对话图谱摘要。
 * 复用现有 Anthropic 兼容流式协议，不开启思考与工具、不产生会话标题，对主对话上下文完全透明。
 */
export const generateGraphSummary = async (
  apiKey: string,
  question: UserMessage,
  reply: AssistantMessage,
  signal: AbortSignal
): Promise<ReplyGraphSummary> => {
  const rawReply = getRawReplyText(reply)
  if (!rawReply) {
    throw new Error('Reply has no text to summarize')
  }
  const condenseQuestion = shouldCondenseQuestion(question)
  const questionInput = buildQuestionInput(question)
  const replyInput = clipHeadTail(rawReply, MAX_REPLY_INPUT_CHARS, 2600, 1200)

  const events = streamMessage(
    apiKey,
    {
      model: SUMMARY_MODEL,
      system: buildSystemPrompt(condenseQuestion),
      messages: [{ role: 'user', content: buildUserPrompt(questionInput, replyInput) }],
      thinking: { type: 'disabled' },
      tools: [],
      safety_check: SAFETY_CHECK,
    },
    signal
  )

  let output = ''
  let stopReason: StopReason | undefined
  for await (const event of events) {
    if (event.type === 'content_block_start' && event.content_block.type === 'text') {
      output += event.content_block.text
    } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
      output += event.delta.text
    } else if (event.type === 'message_delta') {
      stopReason = event.delta.stop_reason
    }
  }

  if (stopReason === 'refusal') {
    throw new Error('Summary generation refused')
  }
  const summary = parseGraphSummaryOutput(output, condenseQuestion)
  if (!summary) {
    throw new Error('Summary response was empty')
  }
  return summary
}
