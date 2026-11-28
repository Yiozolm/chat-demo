import {
  getMessageIndex,
  getSelectedReply,
  getVisibleMessages,
  indexReplies,
  normalizeSession,
} from './branches.js'
import type { NodePosition, Session } from './types.js'

export const GRAPH_NODE_WIDTH = 252
export const GRAPH_NODE_HEIGHT = 108
export const GRAPH_H_GAP = 44
export const GRAPH_V_GAP = 72

type GraphLinks = {
  questionId: string
  parentQuestionId: string | null
  mergeParentQuestionIds: string[]
}

export type GraphQANode = GraphLinks & {
  replyId: string | null
  hasAnchor: boolean
  mergeParentCount: number
  replyVersionCount: number
  isActivePath: boolean
}

type GraphTopology = {
  nodes: GraphQANode[]
  topologyKey: string
  layoutKey: string
  manualLayouts: Session['nodeLayouts']
}

const topologyCache = new WeakMap<Session, GraphTopology>()

/** Reply and attachment updates preserve the graph snapshot without inspecting message bodies. */
export const reuseGraphTopology = (previous: Session, next: Session): Session => {
  const topology = topologyCache.get(previous)
  if (topology) {
    topologyCache.set(next, topology)
  }
  return next
}

export const buildGraphTopology = (original: Session): GraphTopology => {
  const existing = topologyCache.get(original)
  if (existing) {
    return existing
  }
  const session = normalizeSession(original)
  const byId = getMessageIndex(session)
  const replies = indexReplies(session)
  const activeIds = new Set(getVisibleMessages(session).map(({ id }) => id))
  const parentQuestion = (replyId: string | null | undefined) => {
    const reply = replyId == null ? undefined : byId.get(replyId)
    const question =
      reply?.role === 'assistant' && reply.parentId ? byId.get(reply.parentId) : undefined
    return question?.role === 'user' ? question.id : null
  }

  const nodes = session.messages.flatMap((question): GraphQANode[] => {
    if (question.role !== 'user') {
      return []
    }
    const versions = replies.get(question.id) ?? []
    const reply = getSelectedReply(question, versions)
    const mergeParents = new Set<string>()
    for (const id of question.mergeParentIds ?? []) {
      const parent = parentQuestion(id)
      if (parent !== null) {
        mergeParents.add(parent)
      }
    }
    return [
      {
        questionId: question.id,
        replyId: reply?.id ?? null,
        parentQuestionId: parentQuestion(question.parentId),
        mergeParentQuestionIds: [...mergeParents],
        hasAnchor: question.anchor !== undefined,
        mergeParentCount: question.mergeParentIds?.length ?? 0,
        replyVersionCount: versions.length,
        isActivePath:
          activeIds.has(question.id) || (reply !== undefined && activeIds.has(reply.id)),
      },
    ]
  })
  const manualLayouts = session.nodeLayouts
  const topology = {
    nodes,
    topologyKey: JSON.stringify(nodes),
    layoutKey: JSON.stringify(
      nodes.map((node) => [
        node.questionId,
        node.parentQuestionId,
        node.mergeParentQuestionIds,
        manualLayouts?.[node.questionId]?.x,
        manualLayouts?.[node.questionId]?.y,
      ])
    ),
    manualLayouts,
  }
  topologyCache.set(original, topology)
  return topology
}

type LayoutNode = {
  id: string
  parents: Set<string>
  owner: string | undefined
  outgoing: LayoutNode[]
  children: LayoutNode[]
  remainingParents: number
  level: number
  width: number
  left: number
  x: number
}

/** Longest-path layers and a primary-parent forest give disjoint horizontal spans in O(V + E). */
export const computeGraphLayout = (
  links: readonly GraphLinks[],
  manualLayouts?: Session['nodeLayouts']
): Map<string, NodePosition> => {
  const nodes = new Map(
    links.map(({ questionId, parentQuestionId, mergeParentQuestionIds }) => {
      const parents = new Set(
        parentQuestionId === null
          ? mergeParentQuestionIds
          : [parentQuestionId, ...mergeParentQuestionIds]
      )
      const node: LayoutNode = {
        id: questionId,
        parents,
        owner: undefined,
        outgoing: [],
        children: [],
        remainingParents: 0,
        level: 0,
        width: 0,
        left: 0,
        x: 0,
      }
      return [questionId, node]
    })
  )
  const queue: LayoutNode[] = []
  for (const node of nodes.values()) {
    for (const id of node.parents) {
      const parent = nodes.get(id)
      if (parent && parent !== node) {
        node.owner ??= id
        parent.outgoing.push(node)
        node.remainingParents += 1
      }
    }
    if (node.remainingParents === 0) {
      queue.push(node)
    }
  }
  const roots = [...queue]
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i]
    if (node.owner !== undefined) {
      nodes.get(node.owner)?.children.push(node)
    }
    for (const child of node.outgoing) {
      child.level = Math.max(child.level, node.level + 1)
      child.remainingParents -= 1
      if (child.remainingParents === 0) {
        queue.push(child)
      }
    }
  }
  // Place cyclic or blocked legacy data separately so every card still has a coordinate.
  for (const node of nodes.values()) {
    if (node.remainingParents > 0) {
      node.level = 0
      roots.push(node)
      queue.push(node)
    }
  }
  for (let i = queue.length - 1; i >= 0; i--) {
    const node = queue[i]
    node.width = Math.max(
      GRAPH_NODE_WIDTH,
      node.children.reduce((span, child) => span + child.width + GRAPH_H_GAP, -GRAPH_H_GAP)
    )
  }
  let left = 0
  for (const root of roots) {
    root.left = left
    left += root.width + GRAPH_H_GAP
  }
  for (const node of queue) {
    let childLeft = node.left
    for (const child of node.children) {
      child.left = childLeft
      childLeft += child.width + GRAPH_H_GAP
    }
  }
  const positions = new Map<string, NodePosition>()
  for (let i = queue.length - 1; i >= 0; i--) {
    const node = queue[i]
    const first = node.children[0]
    const last = node.children.at(-1)
    node.x = first && last ? (first.x + last.x) / 2 : node.left
    positions.set(
      node.id,
      manualLayouts?.[node.id] ?? {
        x: node.x,
        y: node.level * (GRAPH_NODE_HEIGHT + GRAPH_V_GAP),
      }
    )
  }
  return positions
}
