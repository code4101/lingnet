declare module 'virtual:lingnet-turn-style' {
  export type TurnStyle = { autonomy: number; planning: number; mode?: 'default' | 'discuss' }
  const controls: {
    defaultTurnStyle(): TurnStyle
    normalizeTurnStyle(value: unknown): TurnStyle
    styleBand(value: number): number
    styleQuestion(text: string, style: TurnStyle): string
    turnStylePrompt(style: TurnStyle): string
    turnModes: readonly { value: NonNullable<TurnStyle['mode']>; label: string; description: string }[]
    styleAxes: readonly { key: 'autonomy' | 'planning'; label: string; low: string; high: string; help: string;
      levels: readonly { label: string }[] }[]
  } | null
  export default controls
}
