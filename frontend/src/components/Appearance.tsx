import { Check, MessageSquareText, RotateCcw, X } from 'lucide-react'
import { useState } from 'react'
import {
  type Appearance,
  defaults,
  finishes,
  palettes,
  readAppearance,
  saveAppearance,
} from '../services/appearance'
import { DialogShell } from '../shared/DialogShell'
import './Appearance.css'

function Choices<T extends string>({
  label,
  name,
  options,
  value,
  change,
}: {
  label: string
  name: string
  options: Record<T, string>
  value: T
  change: (v: T) => void
}) {
  return (
    <fieldset className="look-choices">
      <legend>{label}</legend>
      <div>
        {(Object.keys(options) as T[]).map((id) => (
          <label key={id}>
            <input type="radio" name={name} value={id} checked={value === id} onChange={() => change(id)} />
            {name === 'accent' && <i data-color={id} />}
            {options[id]}
            {value === id && <Check size={14} aria-hidden="true" />}
          </label>
        ))}
      </div>
    </fieldset>
  )
}
export default function AppearancePanel({ close }: { close: () => void }) {
  const [appearance, set] = useState(() => readAppearance())
  function update(values: Partial<Appearance>) {
    const next = { ...appearance, ...values }
    set(next)
    saveAppearance(next)
  }
  return (
    <DialogShell aria-label="外观设置" className="look-panel" initialFocus="input:checked" onDismiss={close}>
      <header>
        <h2>外观设置</h2>
        <button type="button" aria-label="关闭外观设置" onClick={close}>
          <X size={18} />
        </button>
      </header>
      <div className="look-body">
        <div className="look-preview" aria-hidden="true">
          <header>
            <MessageSquareText size={14} />
            项目会话<small>预览</small>
          </header>
          <section>
            <img src="/sprites/star-gem.webp" alt="" width="32" height="32" />
            <div>
              <strong>Neko</strong>
              <span>在线</span>
              <p>变更已通过测试，等待你确认写回。</p>
            </div>
          </section>
        </div>
        <Choices
          label="界面材质"
          name="glass"
          options={finishes}
          value={appearance.glass}
          change={(glass) => update({ glass })}
        />
        <p className="look-guide">工具栏、菜单和弹窗随设置变化，正文保持实色。</p>
        <p className="look-notice" role="status">
          当前系统或显示设置已停用透明效果。
        </p>
        <Choices
          label="强调色"
          name="accent"
          options={palettes}
          value={appearance.accent}
          change={(accent) => update({ accent })}
        />
        <label className="look-size">
          聊天字号
          <input
            type="range"
            min="14"
            max="18"
            step="1"
            aria-label="聊天字号"
            value={appearance.size}
            onChange={(e) => update({ size: e.currentTarget.valueAsNumber })}
          />
          <output>{appearance.size} px</output>
        </label>
        <div className="look-toggles">
          <label>
            <input
              type="checkbox"
              checked={appearance.contrast}
              onChange={(e) => update({ contrast: e.currentTarget.checked })}
            />
            增强对比度
          </label>
          <label>
            <input
              type="checkbox"
              checked={appearance.reduce}
              onChange={(e) => update({ reduce: e.currentTarget.checked })}
            />
            减少动态效果
          </label>
        </div>
      </div>
      <footer>
        <button type="button" onClick={() => update(defaults)}>
          <RotateCcw size={14} />
          恢复默认
        </button>
        <button type="button" className="look-done" onClick={close}>
          完成
        </button>
      </footer>
    </DialogShell>
  )
}
