export const QWEN_CHAT_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
export const QWEN_INTL_CHAT_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions'
export const QWEN_MODEL = 'qwen-plus'
export const QWEN_MODELS = [
  { id: 'qwen-plus', label: 'Qwen Plus' },
  { id: 'qwen-max', label: 'Qwen Max' },
  { id: 'qwen-turbo', label: 'Qwen Turbo' }
] as const

export type QwenRegion = 'cn' | 'intl'

export interface QwenModel {
  id: string
  label: string
}

export interface QwenConfig {
  region: QwenRegion
  model: string
  systemInstruction: string
  temperature?: number
  models: QwenModel[]
}

export type QwenDraft = Partial<Omit<QwenConfig, 'models'>> & { apiKey?: string }

export interface QwenUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

export interface QwenSession {
  id: string
  title: string
  updatedAt: number
  usage?: QwenUsage
}

export interface QwenMessage {
  id: string
  text: string
  role: 'user' | 'bot'
  createdAt: number
  usage?: QwenUsage
}

export interface QwenChatRequest {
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

export interface QwenChatResult {
  sessionId: string
  message: QwenMessage
}

export type QwenEvent = {
  accountId: string
  requestId: string
  sessionId: string
} & ({ type: 'accepted' } | { type: 'progress'; text: string })

export interface QwenBridge {
  config(accountId: string): Promise<QwenConfig | null>
  configure(accountId: string, draft: QwenDraft): Promise<QwenConfig>
  verifyAndListModels(accountId: string, draft?: QwenDraft): Promise<QwenModel[]>
  listAccounts(): Promise<string[]>
  clearAuth(accountId: string): Promise<{ signedIn: false }>
  createSession(accountId: string): Promise<QwenSession>
  listSessions(accountId: string): Promise<QwenSession[]>
  clearHistory(accountId: string): Promise<void>
  getHistory(accountId: string, sessionId: string): Promise<QwenMessage[]>
  renameSession(accountId: string, sessionId: string, title: string): Promise<void>
  deleteSession(accountId: string, sessionId: string): Promise<void>
  streamChat(request: QwenChatRequest): Promise<QwenChatResult>
  cancelChat(accountId: string, target: { requestId: string } | { conversationId: string; sessionId?: string }): Promise<void>
  onEvent(listener: (event: QwenEvent) => void): () => void
}

export function qwenChatUrl(region: QwenRegion): string {
  if (region === 'intl') return QWEN_INTL_CHAT_URL
  if (region === 'cn') return QWEN_CHAT_URL
  throw new Error('Qwen region must be cn or intl')
}
