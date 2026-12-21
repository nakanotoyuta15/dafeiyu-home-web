import { create } from 'zustand'
import { computeRangeSelectionIds } from './exportShare.js'

type ChatShareState = {
  active: boolean
  sessionId: string | null
  selectedIds: string[]
  anchorId: string | null
  includeThinking: boolean
  modalOpen: boolean
}

export const useChatShareStore = create<ChatShareState>(() => ({
  active: false,
  sessionId: null,
  selectedIds: [],
  anchorId: null,
  includeThinking: false,
  modalOpen: false,
}))

const { getState: get, setState: set } = useChatShareStore

export const openShareMode = (sessionId: string) => {
  set({
    active: true,
    sessionId,
    selectedIds: [],
    anchorId: null,
    modalOpen: false,
  })
}

export const closeShareMode = () => {
  set({
    active: false,
    sessionId: null,
    selectedIds: [],
    anchorId: null,
    modalOpen: false,
  })
}

export const toggleShareMessage = (messageId: string, shiftKey = false, visibleIds: string[] = []) => {
  const state = get()
  if (shiftKey && state.anchorId && visibleIds.length > 0) {
    selectShareRangeTo(messageId, visibleIds)
    return
  }
  const exists = state.selectedIds.includes(messageId)
  if (exists) {
    const next = state.selectedIds.filter((id) => id !== messageId)
    set({
      selectedIds: next,
      anchorId: state.anchorId === messageId ? (next.at(-1) ?? null) : state.anchorId,
    })
  } else {
    set({
      selectedIds: [...state.selectedIds, messageId],
      anchorId: messageId,
    })
  }
}

/** 一键勾选最近一次锚点到目标消息之间的全部对话 */
export const selectShareRangeTo = (targetId: string, visibleIds: string[]) => {
  const state = get()
  const anchor = state.anchorId
  if (!anchor) {
    set({
      selectedIds: state.selectedIds.includes(targetId)
        ? state.selectedIds
        : [...state.selectedIds, targetId],
      anchorId: targetId,
    })
    return
  }
  const rangeIds = computeRangeSelectionIds(visibleIds, anchor, targetId)
  const merged = new Set([...state.selectedIds, ...rangeIds])
  set({
    selectedIds: visibleIds.filter((id) => merged.has(id)),
    anchorId: targetId,
  })
}

export const selectAllShareMessages = (visibleIds: string[]) => {
  set({
    selectedIds: [...visibleIds],
    anchorId: visibleIds.at(-1) ?? null,
  })
}

export const clearShareSelection = () => {
  set({
    selectedIds: [],
    anchorId: null,
  })
}

export const setShareIncludeThinking = (includeThinking: boolean) => {
  set({ includeThinking })
}

export const openShareModal = () => {
  if (get().selectedIds.length === 0) {
    return
  }
  set({ modalOpen: true })
}

export const closeShareModal = () => {
  set({ modalOpen: false })
}
