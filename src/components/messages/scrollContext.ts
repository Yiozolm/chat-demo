import { createContext, useContext, type MutableRefObject } from 'react'

/** 渲染更新后请求滚到底部；用户上滑离开底部时由列表忽略 */
export const ScrollToBottomContext = createContext<() => void>(() => {})

export const useScrollToBottom = () => useContext(ScrollToBottomContext)

export const PreserveReadingPositionContext = createContext<MutableRefObject<
  (() => void) | null
> | null>(null)
