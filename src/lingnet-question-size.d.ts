declare module 'virtual:lingnet-question-size' {
  export interface ImageSize { width: number; height: number }
  export const questionSize: ((text: string, images: (ImageSize | undefined)[]) => {
    textTokens: number; imageTokens: (number | undefined)[]; total?: number
  }) | null
  export function formatChineseCompactNumber(value: number): string
}
