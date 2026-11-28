import { create } from 'zustand'
import { isMobileViewport } from '../../app/viewport.js'
import type { Source } from '../../services/chat/view.js'
import { useGraphPanel } from '../graph/graphPanelState.js'

/** 右侧「搜索结果」面板：同一入口再次点击收起，换入口时替换内容 */
type SearchPanelState = {
  /** 打开面板的入口，用于判断再次点击是否收起 */
  entry: string | null
  sources: Source[]
}

export const useSearchPanel = create<SearchPanelState>(() => ({ entry: null, sources: [] }))

useSearchPanel.subscribe(({ entry }) => {
  const panel = useGraphPanel.getState()
  const drawer = panel.mobileOpen || isMobileViewport()
  if (entry !== null) {
    useGraphPanel.setState({ open: true, mobileOpen: drawer, activeTab: 'search' })
  } else if (panel.activeTab === 'search') {
    useGraphPanel.setState({ mobileOpen: drawer, activeTab: 'graph' })
  }
})

export const toggleSearchPanel = (entry: string, sources: Source[]) =>
  useSearchPanel.setState((state) =>
    state.entry === entry && useGraphPanel.getState().activeTab === 'search'
      ? { entry: null, sources: [] }
      : { entry, sources }
  )

export const closeSearchPanel = () => useSearchPanel.setState({ entry: null, sources: [] })
