export const chatRetryMax = 20
export const chatRetryMaxSeconds = 3600

export type ChatRetryPolicy = { limit: number; delayMs: number }
export type ChatRetrySettings = ChatRetryPolicy & { revision: number }
export type ChatRetryChanges = Partial<ChatRetryPolicy>
