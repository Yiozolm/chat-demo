import { useSearchPanel } from './searchPanelState.js'
import { SourceCard } from './SourceCard.js'
import styles from './SearchPanel.module.css'

/** 右侧「搜索结果」面板 */
export const SearchPanel = () => {
  const entry = useSearchPanel((state) => state.entry)
  const sources = useSearchPanel((state) => state.sources)
  if (!entry) {
    return null
  }
  return (
    <div className={styles.content}>
      {sources.map((source) => (
        <SourceCard key={source.url} source={source} className={styles.item} />
      ))}
    </div>
  )
}
