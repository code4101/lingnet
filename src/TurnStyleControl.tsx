import { useId, useState, type CSSProperties } from 'react'
import controls, { type TurnStyle } from 'virtual:lingnet-turn-style'
import { ComposerPopover } from './ComposerPopover.tsx'
import { HelpMark } from './HelpMark.tsx'
import type { SessionRef } from './domain.ts'

type Preference = { style: TurnStyle; scope: 'once' | 'conversation' }

function readPreference(key: string, legacy?: SessionRef): Preference | undefined {
  if (!controls) return
  try {
    const raw = localStorage.getItem(key) ?? (legacy &&
      localStorage.getItem(`lingnet:turn-style:/api:${legacy.ai}:${legacy.id}`))
    const saved: unknown = raw ? JSON.parse(raw) : null
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      return { style: controls.normalizeTurnStyle(saved), scope: 'conversation' }
    }
  } catch { /* A malformed preference leaves the composer usable. */ }
  return { style: controls.defaultTurnStyle(), scope: 'once' }
}

export function useTurnStyle(draftKey: string, legacy?: SessionRef) {
  const key = 'lingnet:turn-style:' + draftKey
  const [preference, setPreference] = useState(() => readPreference(key, legacy))
  return {
    preference,
    change(next: Preference) {
      try { localStorage.setItem(key, JSON.stringify(next.scope === 'conversation' ? next.style : null)) }
      catch { /* The current composer can still use the selected preference. */ }
      setPreference(next)
    },
    prompt(text: string) {
      return preference && controls ? controls.styleQuestion(text, preference.style) : text
    },
    markSaved() {
      if (preference?.scope !== 'once' || !controls) return
      const style = controls.defaultTurnStyle()
      setPreference(current => current === preference ? { style, scope: 'once' } : current)
    },
  }
}

export function TurnStyleControl({ preference, change, disabled }: {
  preference: Preference; change(preference: Preference): void; disabled: boolean
}) {
  const id = useId()
  if (!controls) return null
  const { defaultTurnStyle, styleAxes, styleBand, turnModes, turnStylePrompt } = controls
  const { style, scope } = preference
  const active = styleAxes.filter(axis => styleBand(style[axis.key]) !== 2).length + Number(style.mode === 'discuss')
  const preview = turnStylePrompt(style)
  const label = style.mode === 'discuss' ? '探讨' : scope === 'conversation' ? '会话偏好' : '本次'
  const setStyle = (next: TurnStyle) => change({ scope, style: next })
  return <ComposerPopover className="composer-turn-style" label="提问偏好" title="定制本次提问的模式与偏好" active={active > 0}
    trigger={<span className="turn-style-trigger">
      {label}{active > 0 && <span className="turn-style-count"> · {active}</span>}
    </span>}>
    {() => <div className="turn-style-panel">
      <header><strong>提问偏好</strong><HelpMark text="每档对应具体行为要求，可展开查看实际随消息发送的文字。默认档不附加提示词。仅本次：消息保存成功后重置。本会话：在本浏览器保存并持续沿用，直至修改或恢复默认；不跨设备同步。偏好不改变工具权限。点击档位名称可单项复位。" /><button type="button" disabled={disabled} onClick={() => setStyle(defaultTurnStyle())}>恢复默认</button></header>
      <fieldset disabled={disabled}><legend>范围</legend>
        <label><input type="radio" name={id + '-scope'} checked={scope === 'once'} onChange={() => change({ style, scope: 'once' })} />仅本次</label>
        <label><input type="radio" name={id + '-scope'} checked={scope === 'conversation'} onChange={() => change({ style, scope: 'conversation' })} />本会话</label>
      </fieldset>
      <fieldset disabled={disabled}><legend>模式</legend>
        {turnModes.map(mode => <label key={mode.value} title={mode.description}>
          <input type="radio" name={id + '-mode'} checked={(style.mode ?? 'default') === mode.value}
            onChange={() => setStyle({ ...style, mode: mode.value })} />{mode.label}
        </label>)}
        <HelpMark text="默认：按原始提问处理。分析探讨：先厘清目标与取舍，问题支持自由回答，暂不实施；自主程度此时只影响分析和方案选择，不触发实施。模式会按所选范围作用于每次发送。" />
      </fieldset>
      {styleAxes.map(axis => {
        const level = axis.levels[styleBand(style[axis.key])].label
        return <section key={axis.key} className="turn-style-axis">
          <div><label htmlFor={id + axis.key}>{axis.label}</label>
            <HelpMark text={axis.help} /><span className="turn-style-directions"><span>{axis.low}</span><span aria-hidden="true">← · →</span><span>{axis.high}</span></span>
            <button type="button" disabled={disabled} aria-label={`${axis.label}恢复默认`}
              onClick={() => setStyle({ ...style, [axis.key]: .5 })}>{level}</button></div>
          <div className="turn-style-range">
            <input id={id + axis.key} type="range" min="0" max="1" step="0.25" value={style[axis.key]}
              aria-valuetext={level} disabled={disabled} style={{ '--fill': `${style[axis.key] * 100}%` } as CSSProperties}
              onChange={event => setStyle({ ...style, [axis.key]: event.currentTarget.valueAsNumber })} />
          </div>
        </section>
      })}
      <details><summary>查看附加提示词<span>{active ? `${active} 项定制` : '原样发送'}</span></summary>
        <pre>{preview || '全部为默认值，将直接发送原始提问。'}</pre></details>
    </div>}
  </ComposerPopover>
}
