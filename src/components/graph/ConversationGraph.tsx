import {
  Background,
  Controls,
  Panel,
  ReactFlow,
  type Edge,
  type NodeMouseHandler,
  type OnNodeDrag,
  type OnNodesChange,
} from '@xyflow/react'
import { memo, useCallback, useMemo, useState } from 'react'
import { shallow } from 'zustand/shallow'
import { useTranslate } from '../../i18n/index.js'
import {
  buildGraphTopology,
  computeGraphLayout,
  GRAPH_NODE_HEIGHT,
  GRAPH_NODE_WIDTH,
} from '../../services/chat/graph.js'
import {
  getMissingSummaryReplyIds,
  resetNodeLayouts,
  stopSessionSummaries,
  summarizeSession,
  updateNodeLayout,
  useChatStore,
} from '../../services/chat/store.js'
import { showToast } from '../base/toastState.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import {
  activateGraphNode,
  setSummaryMode,
  toggleMergeMode,
  toggleSummaryMode,
  useGraphPanel,
} from './graphPanelState.js'
import { describeSummaryError } from './graphPreview.js'
import { QANodeCard, type QANode } from './QANodeCard.js'
import '@xyflow/react/dist/style.css'
import styles from './ConversationGraph.module.css'

const NODE_TYPES = { qa: QANodeCard }
const FIT_OPTIONS = { padding: 0.18, maxZoom: 1 }
const ORIGIN = { x: 0, y: 0 }
const EMPTY_NODES = buildGraphTopology({
  id: '',
  title: '',
  createdAt: 0,
  updatedAt: 0,
  messages: [],
  rootMessageId: null,
})

const makeLayout = (topology: ReturnType<typeof buildGraphTopology>) => ({
  key: topology.layoutKey,
  positions: computeGraphLayout(topology.nodes, topology.manualLayouts),
})

const useLayout = (topology: ReturnType<typeof buildGraphTopology>) => {
  const [layout, setLayout] = useState(() => makeLayout(topology))
  if (layout.key !== topology.layoutKey) {
    const next = makeLayout(topology)
    setLayout(next)
    return next.positions
  }
  return layout.positions
}

const useCanvasNodes = (definitions: QANode[]) => {
  const [canvas, setCanvas] = useState({ definitions, nodes: definitions })
  let nodes = canvas.nodes
  if (canvas.definitions !== definitions) {
    const previous = new Map(canvas.definitions.map((node) => [node.id, node]))
    const live = new Map(canvas.nodes.map((node) => [node.id, node]))
    nodes = definitions.map((definition) => {
      const node = live.get(definition.id)
      if (!node) {
        return definition
      }
      const old = previous.get(definition.id)
      const samePosition =
        old?.position.x === definition.position.x && old.position.y === definition.position.y
      const position = samePosition || node.dragging ? node.position : definition.position
      const data = shallow(node.data, definition.data) ? node.data : definition.data
      return position === node.position && data === node.data ? node : { ...node, position, data }
    })
    setCanvas({ definitions, nodes })
  }
  const onNodesChange = useCallback<OnNodesChange<QANode>>((changes) => {
    setCanvas((current) => ({ ...current, nodes: changes.applyTo(current.nodes) }))
  }, [])
  return { nodes, onNodesChange }
}

export const ConversationGraph = memo(function ConversationGraph({
  sessionId,
}: {
  sessionId: string
}) {
  const t = useTranslate()
  const topology = useChatStore((state) => {
    const session = state.sessionCache[sessionId]
    return session ? buildGraphTopology(session) : EMPTY_NODES
  })
  const multiSelectMode = useGraphPanel((state) => state.multiSelectMode)
  const selectedMergeIds = useGraphPanel((state) => state.selectedMergeIds)
  const summaryMode = useGraphPanel((state) => state.summaryMode)
  const summaryBatch = useChatStore((state) => state.summaryBatches[sessionId])
  const activeSummaryCount = useChatStore(
    (state) =>
      Object.values(state.summarizing).filter((entry) => entry.sessionId === sessionId).length
  )
  const missingSummaryCount = useChatStore(
    (state) => getMissingSummaryReplyIds(state, sessionId).length
  )
  const positions = useLayout(topology)
  const definitions = useMemo(() => {
    const selected = new Set(selectedMergeIds)
    return topology.nodes.map(
      (node): QANode => ({
        id: node.questionId,
        type: 'qa',
        position: positions.get(node.questionId) ?? ORIGIN,
        width: GRAPH_NODE_WIDTH,
        height: GRAPH_NODE_HEIGHT,
        data: {
          sessionId,
          questionId: node.questionId,
          replyId: node.replyId,
          isActivePath: node.isActivePath,
          hasAnchor: node.hasAnchor,
          isMerge: node.mergeParentCount > 1,
          mergeParentCount: node.mergeParentCount,
          versionCount: node.replyVersionCount,
          multiSelectMode,
          isSelectedForMerge: node.replyId !== null && selected.has(node.replyId),
        },
      })
    )
  }, [topology.nodes, sessionId, positions, multiSelectMode, selectedMergeIds])
  const { nodes, onNodesChange } = useCanvasNodes(definitions)
  const edges = useMemo(() => {
    const active = new Set(
      topology.nodes.filter((node) => node.isActivePath).map((node) => node.questionId)
    )
    return topology.nodes.flatMap((node) => {
      const { questionId: target, parentQuestionId: parent, mergeParentQuestionIds } = node
      const makeEdge = (source: string, merge: boolean): Edge => ({
        id: JSON.stringify([source, target]),
        source,
        target,
        style: {
          stroke:
            merge || (active.has(source) && active.has(target))
              ? 'var(--dsw-alias-brand-primary)'
              : 'var(--dsw-alias-label-dimmed)',
          strokeWidth: 1.5,
          strokeDasharray: merge ? '5 4' : undefined,
        },
      })
      return [
        ...(parent && parent !== target ? [makeEdge(parent, node.mergeParentCount > 1)] : []),
        ...mergeParentQuestionIds
          .filter((id) => id !== target && id !== parent)
          .map((id) => makeEdge(id, true)),
      ]
    })
  }, [topology.nodes])

  const onNodeClick = useCallback<NodeMouseHandler<QANode>>(
    (event, node) => {
      activateGraphNode(sessionId, node.id, node.data.replyId, event.ctrlKey || event.metaKey)
    },
    [sessionId]
  )
  const onNodeDragStop = useCallback<OnNodeDrag<QANode>>(
    (_event, node) => {
      updateNodeLayout(sessionId, node.id, node.position)
    },
    [sessionId]
  )
  const ariaLabels = useMemo(
    () => ({
      'controls.ariaLabel': t('conversationGraph'),
      'controls.fitView.ariaLabel': t('graphFit'),
      'controls.zoomIn.ariaLabel': t('graphZoomIn'),
      'controls.zoomOut.ariaLabel': t('graphZoomOut'),
    }),
    [t]
  )

  if (nodes.length === 0) {
    return <div className={styles.empty}>{t('graphEmpty')}</div>
  }
  return (
    <div className={styles.canvas}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        onNodeClick={onNodeClick}
        onNodeDragStop={onNodeDragStop}
        fitView
        fitViewOptions={FIT_OPTIONS}
        minZoom={0.02}
        maxZoom={2}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        deleteKeyCode={null}
        multiSelectionKeyCode={null}
        onlyRenderVisibleElements={nodes.length > 25}
        ariaLabelConfig={ariaLabels}
      >
        <Background gap={18} size={1.2} color="var(--dsw-alias-border-l2)" />
        <Panel position="top-left" className={styles.tools}>
          <button
            type="button"
            aria-pressed={summaryMode}
            title={t(summaryMode ? 'graphSummaryViewOnTooltip' : 'graphSummaryViewOffTooltip')}
            onClick={toggleSummaryMode}
          >
            {t('graphSummaryView')}
          </button>
          {summaryBatch || activeSummaryCount > 0 ? (
            <button
              type="button"
              aria-pressed={true}
              title={t('graphStopSummaries')}
              onClick={() => stopSessionSummaries(sessionId)}
            >
              {summaryBatch
                ? t('graphSummarizingBatch', {
                    done: summaryBatch.done,
                    total: summaryBatch.total,
                  })
                : t('graphSummarizingCount', { count: activeSummaryCount })}
            </button>
          ) : missingSummaryCount > 0 ? (
            <button
              type="button"
              title={t('graphSummarizeMissingTooltip', { count: missingSummaryCount })}
              onClick={() => {
                if (!ensureApiKey()) {
                  return
                }
                if (!useGraphPanel.getState().summaryMode) {
                  setSummaryMode(true)
                }
                void summarizeSession(sessionId).then((result) => {
                  if (result.fatalError) {
                    showToast({ key: describeSummaryError(result.fatalError), type: 'error' })
                  } else if (result.failed > 0 && !result.aborted) {
                    showToast({
                      key: 'graphSummaryBatchPartialFailed',
                      params: { count: result.failed },
                      type: 'error',
                    })
                  }
                })
              }}
            >
              {t('graphSummarizeMissing', { count: missingSummaryCount })}
            </button>
          ) : null}
          <button type="button" aria-pressed={multiSelectMode} onClick={toggleMergeMode}>
            {t('graphSelect')}
          </button>
          <button
            type="button"
            disabled={!topology.manualLayouts}
            onClick={() => resetNodeLayouts(sessionId)}
          >
            {t('graphReset')}
          </button>
        </Panel>
        <Controls showInteractive={false} fitViewOptions={FIT_OPTIONS} />
      </ReactFlow>
    </div>
  )
})
