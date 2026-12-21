import { create } from 'zustand'

export type ChatJumpTarget = {
  sessionId: string
  messageId: string
  token: number
}

type ChatSearchState = {
  open: boolean
  query: string
  selectedSessionId: string | null
  jumpTarget: ChatJumpTarget | null
}

let jumpSeq = 0

export const useChatSearchStore = create<ChatSearchState>(() => ({
  open: false,
  query: '',
  selectedSessionId: null,
  jumpTarget: null,
}))

export const openChatSearch = () =>
  useChatSearchStore.setState({ open: true })

export const closeChatSearch = () =>
  useChatSearchStore.setState({ open: false })

export const setChatSearchQuery = (query: string) =>
  useChatSearchStore.setState({ query, selectedSessionId: null })

export const selectSearchSession = (selectedSessionId: string | null) =>
  useChatSearchStore.setState({ selectedSessionId })

export const requestJumpToMessage = (sessionId: string, messageId: string) => {
  jumpSeq += 1
  useChatSearchStore.setState({
    jumpTarget: { sessionId, messageId, token: jumpSeq },
  })
}

export const clearJumpTarget = (token: number) => {
  const current = useChatSearchStore.getState().jumpTarget
  if (current?.token === token) {
    useChatSearchStore.setState({ jumpTarget: null })
  }
}
