/** Volcengine Ark (火山方舟) chat endpoint. Accounts cannot override it. */
export const DOUBAO_CHAT_URL = 'https://ark.cn-beijing.volces.com/api/v3/chat/completions'
export const DOUBAO_MODEL = 'doubao-seed-2-2-turbo-261215'
/** Model IDs from the Ark model list. Each one must be activated in the owner's Ark console. */
export const DOUBAO_MODELS = [
  { id: 'doubao-seed-2-2-turbo-261215', label: 'Doubao Seed 2.2 Turbo' },
  { id: 'doubao-seed-2-1-pro-260915', label: 'Doubao Seed 2.1 Pro' },
  { id: 'doubao-seed-2-1-lite-260915', label: 'Doubao Seed 2.1 Lite' }
] as const

export interface DoubaoModel {
  id: string
  label: string
}

export interface DoubaoConfig {
  model: string
  systemInstruction: string
  temperature?: number
  models: DoubaoModel[]
}

export type DoubaoDraft = Partial<Omit<DoubaoConfig, 'models'>> & { apiKey?: string }

export interface DoubaoUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface DoubaoSession {
  id: string
  title: string
  updatedAt: number
  usage?: DoubaoUsage
}

export interface DoubaoMessage {
  id: string
  text: string
  role: 'user' | 'bot'
  createdAt: number
  usage?: DoubaoUsage
}

export interface DoubaoChatRequest {
  accountId: string
  conversationId: string
  requestId: string
  userMessageId?: string
  sessionId?: string
  text: string
  attachments?: unknown[]
  /**
   * One stateless call. No session reuse, no history write, no account
   * system instruction, and no tools, search, or attachments.
   */
  isolatedRun?: boolean
}

export interface DoubaoChatResult {
  sessionId: string
  message: DoubaoMessage
}

export type DoubaoEvent = {
  accountId: string
  requestId: string
  sessionId: string
} & ({ type: 'accepted' } | { type: 'progress'; text: string })

export interface DoubaoBridge {
  config(accountId: string): Promise<DoubaoConfig | null>
  configure(accountId: string, draft: DoubaoDraft): Promise<DoubaoConfig>
  verifyAndListModels(accountId: string, draft?: DoubaoDraft): Promise<DoubaoModel[]>
  listAccounts(): Promise<string[]>
  clearAuth(accountId: string): Promise<{ signedIn: false }>
  createSession(accountId: string): Promise<DoubaoSession>
  listSessions(accountId: string): Promise<DoubaoSession[]>
  clearHistory(accountId: string): Promise<void>
  getHistory(accountId: string, sessionId: string): Promise<DoubaoMessage[]>
  renameSession(accountId: string, sessionId: string, title: string): Promise<void>
  deleteSession(accountId: string, sessionId: string): Promise<void>
  streamChat(request: DoubaoChatRequest): Promise<DoubaoChatResult>
  cancelChat(accountId: string, target: { requestId: string } | { conversationId: string; sessionId?: string }): Promise<void>
  onEvent(listener: (event: DoubaoEvent) => void): () => void
}
