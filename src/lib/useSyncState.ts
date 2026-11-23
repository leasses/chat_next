/**
 * 同步状态的 React 订阅点：把 syncEngine 的模块级状态转成可重渲染的 hook。
 */
import { useEffect, useState } from 'react'
import { onSyncStateChange, syncState } from './syncEngine.js'

/** 全局摘要同步中（启动/刷新拉列表、轮询比对） */
export const useSummarySyncing = (): boolean => {
  const [value, setValue] = useState(syncState.summarySyncing)
  useEffect(() => onSyncStateChange(() => setValue(syncState.summarySyncing)), [])
  return value
}

/** 指定会话正在同步（pushOne / pullOne） */
export const useSessionSyncing = (cid: string | null): boolean => {
  const [value, setValue] = useState(cid !== null && syncState.isSessionSyncing(cid))
  useEffect(() => {
    const sync = () => setValue(cid !== null && syncState.isSessionSyncing(cid))
    sync()
    return onSyncStateChange(sync)
  }, [cid])
  return value
}
