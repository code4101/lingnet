declare module 'virtual:codeyun-plate-editor' {
  import type { ComponentType, Ref } from 'react'

  export interface PlateEditorHandle {
    focus(): void
    snapshotMarkdown(): string | undefined
    waitForImages(): Promise<void>
  }

  export interface PlateEditorProps {
    ref: Ref<PlateEditorHandle>
    modelValue: string
    markdown: boolean
    autoFocus: boolean
    hideToolbar: boolean
    saveOnEnter: boolean
    onModelValueChange(value: string): void
    onReady(): void
    onSave(): void
    onCancel(): void
    onError(reason: string): void
  }

  export const PlateEditor: ComponentType<PlateEditorProps> | null
}
