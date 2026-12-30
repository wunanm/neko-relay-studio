import { Brain, Check, ChevronDown, Search, Sparkles } from 'lucide-react'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  agentGroups,
  efforts,
  FISH_EFFORTS,
  fallbackLabel,
  family,
  fit,
  LEVEL_ORDER,
  levels,
  type ModelGroup,
  modelGroups,
  type ProviderFamily,
  parseNekoSlug,
  type Row,
} from '../services/models'
import { useCatModels } from '../services/useCatModels'
import type { ModelCatalog, ReasoningEffort } from '../types/relay'
import { focusOnOpen } from '../viewValues'
import { popoverHost } from './interaction'

export interface ModelPickerProps {
  catalog: ModelCatalog
  model: string
  onModel: (id: string) => void
  effort?: ReasoningEffort
  onEffort?: (e: ReasoningEffort) => void
  fishEffort?: ReasoningEffort
  onFishEffort?: (e: ReasoningEffort) => void
  onPickGpt?: (id: string, fittedEffort: ReasoningEffort) => void
  rows?: Row[]
  port?: number
  disabled?: boolean
  label?: string
  emptyLabel?: string
}

function dotClass(p: ProviderFamily): string {
  return p === 'GPT' ? 'gpt' : p === '猫猫' ? 'cat' : p === '小克' ? 'claude' : 'other'
}

export const ModelPicker: React.FC<ModelPickerProps> = ({
  catalog,
  model,
  onModel,
  effort,
  onEffort,
  fishEffort,
  onFishEffort,
  onPickGpt,
  rows,
  port = 0,
  disabled,
  label = '对话模型',
  emptyLabel = '沿用原模型',
}) => {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const effortTriggerRef = useRef<HTMLButtonElement>(null)
  const effortMenuRef = useRef<HTMLDivElement>(null)

  const [open, setOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)
  const [groupTab, setGroupTab] = useState<ProviderFamily>(() => family(model))
  const [query, setQuery] = useState('')
  const [more, setMore] = useState(false)
  const agents = catalog.agents
  const cats = useCatModels(!rows && !!agents?.neko, port)
  const groups = React.useMemo(
    () =>
      modelGroups(
        rows ||
          agentGroups(catalog, cats || []).flatMap((g) =>
            g.available
              ? g.rows.map((row) => ({
                  ...row,
                  label:
                    g.code === 'gpt' || row.id.startsWith('neko:') ? row.label : `${g.title} · ${row.label}`,
                }))
              : []
          )
      ),
    [catalog, cats, rows]
  )
  const current = groups.find((g) => g.items.some((x) => x.id === model))
  const provider: ProviderFamily = current?.provider || family(model)
  const selectedItem = current?.items.find((x) => x.id === model)
  const slugLevel = model.startsWith('neko:') ? parseNekoSlug(model).level : undefined

  const isGpt = Boolean(model) && provider === 'GPT'
  const isFish = model === 'dsh'
  const hasEffortHandler = Boolean(onEffort || onPickGpt)
  const hasFishHandler = Boolean(onFishEffort)

  const supported: ReasoningEffort[] = isGpt
    ? hasEffortHandler
      ? efforts(catalog, model)
      : []
    : isFish
      ? hasFishHandler
        ? FISH_EFFORTS
        : []
      : LEVEL_ORDER.filter((lv) => current?.items.some((x) => x.level === lv))

  const resolveCurrentLevel = () => {
    return isGpt
      ? hasEffortHandler
        ? fit(catalog, model, effort)
        : undefined
      : isFish
        ? hasFishHandler
          ? fishEffort && FISH_EFFORTS.includes(fishEffort)
            ? fishEffort
            : 'high'
          : undefined
        : selectedItem?.level || (supported.length > 0 ? slugLevel : undefined)
  }
  const currentLevel: ReasoningEffort | undefined = resolveCurrentLevel()

  const tabs = [...new Set(groups.map((g) => g.provider))]
  const activeTab = tabs.includes(groupTab) ? groupTab : tabs[0]
  const needle = query.trim().toLowerCase()

  const tabAll = groups.filter((g) => g.provider === activeTab)
  const filtered = groups.filter((g) =>
    needle
      ? [g.provider, g.label, ...g.items.map((x) => x.id)].join(' ').toLowerCase().includes(needle)
      : g.provider === activeTab && (!g.hidden || g === current)
  )
  const hiddenCount =
    tabAll.length - groups.filter((g) => g.provider === activeTab && (!g.hidden || g === current)).length
  const visible = more && !needle ? tabAll : filtered

  function closeModelMenu() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  function closeEffortMenu() {
    setEffortOpen(false)
    effortTriggerRef.current?.focus()
  }

  function pickGroup(g: ModelGroup) {
    if (g.disabled) return
    const targetLevel = currentLevel || effort || 'high'
    const choice =
      g.items.find((x) => x.level === targetLevel) ||
      g.items.find((x) => x.level === 'high') ||
      g.items.find((x) => x.level === 'medium') ||
      g.items[0]
    if (!choice) return

    if (g.provider === 'GPT') {
      const nextEffort = fit(catalog, choice.id, effort)
      if (onPickGpt) {
        onPickGpt(choice.id, nextEffort)
      } else {
        onModel(choice.id)
        if (onEffort && nextEffort !== effort) {
          onEffort(nextEffort)
        }
      }
    } else {
      onModel(choice.id)
    }
    closeModelMenu()
  }

  function pickEffort(level: ReasoningEffort) {
    if (isGpt) {
      if (onEffort) onEffort(level)
      else if (onPickGpt) onPickGpt(model, level)
    } else if (isFish) {
      if (onFishEffort) onFishEffort(level)
    } else {
      const target = current?.items.find((x) => x.level === level)
      if (target) onModel(target.id)
    }
    closeEffortMenu()
  }

  useLayoutEffect(() => {
    if (!open || !menuRef.current || !triggerRef.current) return
    const panel = menuRef.current
    const position = () => {
      if (!triggerRef.current) return
      const rect = triggerRef.current.getBoundingClientRect()
      const spaceAbove = rect.top
      const spaceBelow = window.innerHeight - rect.bottom
      const above = spaceBelow < 290 && spaceAbove > spaceBelow
      const width = Math.min(316, window.innerWidth - 16)
      panel.style.width = `${width}px`
      panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`
      panel.style.maxHeight = `${Math.max(180, Math.min(360, (above ? spaceAbove : spaceBelow) - 14))}px`
      panel.style.top = above ? 'auto' : `${rect.bottom + 6}px`
      panel.style.bottom = above ? `${window.innerHeight - rect.top + 6}px` : 'auto'
    }
    position()
    ;(
      panel.querySelector<HTMLElement>('input') ||
      panel.querySelector<HTMLElement>('[aria-selected=true]:not(:disabled)') ||
      panel.querySelector<HTMLElement>('button:not(:disabled)')
    )?.focus({ preventScroll: true })
    const away = (e: Event) => {
      const node = e.target as Node
      if (!panel.contains(node) && !triggerRef.current?.contains(node)) {
        setOpen(false)
      }
    }
    document.addEventListener('pointerdown', away, true)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open])

  useLayoutEffect(() => {
    if (!effortOpen || !effortMenuRef.current || !effortTriggerRef.current) return
    const panel = effortMenuRef.current
    const position = () => {
      if (!effortTriggerRef.current) return
      const rect = effortTriggerRef.current.getBoundingClientRect()
      const spaceAbove = rect.top
      const spaceBelow = window.innerHeight - rect.bottom
      const above = spaceBelow < 240 && spaceAbove > spaceBelow
      const width = 168
      panel.style.width = `${width}px`
      panel.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`
      panel.style.top = above ? 'auto' : `${rect.bottom + 6}px`
      panel.style.bottom = above ? `${window.innerHeight - rect.top + 6}px` : 'auto'
    }
    position()
    ;(
      panel.querySelector<HTMLElement>('input') ||
      panel.querySelector<HTMLElement>('[aria-selected=true]:not(:disabled)') ||
      panel.querySelector<HTMLElement>('button:not(:disabled)')
    )?.focus({ preventScroll: true })
    const away = (e: Event) => {
      const node = e.target as Node
      if (!panel.contains(node) && !effortTriggerRef.current?.contains(node)) {
        setEffortOpen(false)
      }
    }
    document.addEventListener('pointerdown', away, true)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [effortOpen])

  const displayTitle = current?.label || (model ? fallbackLabel(model) : emptyLabel)

  const tierHint = (g: ModelGroup): string | null => {
    if (g.provider === 'GPT') {
      const cnt = hasEffortHandler ? efforts(catalog, g.items[0].id).length : 0
      return cnt > 0 ? `${cnt} 档` : null
    }
    if (onFishEffort && g.items.some((x) => x.id === 'dsh')) {
      return `${FISH_EFFORTS.length} 档`
    }
    const tiers = g.items.map((x) => x.level).filter((x): x is ReasoningEffort => Boolean(x))
    if (tiers.length > 1) {
      return `${levels[tiers[0]]}–${levels[tiers[tiers.length - 1]]}`
    }
    return null
  }

  const renderModelTools = () => {
    return (
      <div className="model-tools">
        <button
          type="button"
          ref={triggerRef}
          disabled={disabled}
          className={`model-trigger ${open ? 'is-open' : ''}`}
          aria-label={`${label} · ${displayTitle}`}
          aria-expanded={open}
          aria-haspopup="dialog"
          title={model || emptyLabel}
          onClick={() => {
            setEffortOpen(false)
            if (!open) {
              setGroupTab(provider)
              setQuery('')
              setMore(false)
            }
            setOpen(!open)
          }}
        >
          {model && <i className={`model-dot ${dotClass(provider)}`} />}
          <span className="model-trigger-text">{displayTitle}</span>
          <ChevronDown size={13} className="model-chevron" />
        </button>

        {currentLevel && supported.length > 0 && (
          <button
            type="button"
            ref={effortTriggerRef}
            disabled={disabled}
            className={`effort-ctrl ${effortOpen ? 'is-open' : ''}`}
            aria-label={`${label}推理强度`}
            aria-expanded={effortOpen}
            aria-haspopup="listbox"
            title={`推理强度 · ${levels[currentLevel]} (${currentLevel})`}
            onClick={() => {
              setOpen(false)
              setEffortOpen(!effortOpen)
            }}
          >
            <Brain size={13} className="effort-icon" />
            <span>{levels[currentLevel]}</span>
            <ChevronDown size={12} className="model-chevron" />
          </button>
        )}

        {open &&
          createPortal(
            <div
              className="model-menu"
              role="dialog"
              aria-label="选择模型"
              ref={menuRef}
              onKeyDownCapture={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Tab') {
                  closeModelMenu()
                }
              }}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  closeModelMenu()
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  const list = [
                    ...e.currentTarget.querySelectorAll<HTMLButtonElement>('.model-item:not(:disabled)'),
                  ]
                  if (!list.length) return
                  const idx = list.indexOf(document.activeElement as HTMLButtonElement)
                  const step = e.key === 'ArrowDown' ? 1 : -1
                  const next =
                    idx < 0
                      ? e.key === 'ArrowDown'
                        ? 0
                        : list.length - 1
                      : (idx + step + list.length) % list.length
                  list[next].focus()
                }
              }}
            >
              {(groups.length > 4 || tabs.length > 1) && (
                <div className="model-find">
                  <Search size={14} />
                  <input
                    ref={focusOnOpen}
                    placeholder="搜索模型或成员..."
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault()
                        const first = visible.find((g) => !g.disabled)
                        if (first) pickGroup(first)
                      }
                    }}
                  />
                </div>
              )}

              {!needle && tabs.length > 1 && (
                <div className="model-tabs" role="tablist" aria-label="成员分类">
                  {tabs.map((t) => (
                    <button
                      type="button"
                      key={t}
                      role="tab"
                      aria-selected={activeTab === t}
                      className={activeTab === t ? 'is-active' : ''}
                      onClick={() => {
                        setGroupTab(t)
                        setMore(false)
                      }}
                    >
                      <i className={`model-dot ${dotClass(t)}`} />
                      {t}
                    </button>
                  ))}
                </div>
              )}

              <div className="model-results">
                {visible.map((g) => {
                  const isSelected = g === current
                  const hint = tierHint(g)
                  return (
                    <button
                      type="button"
                      key={g.key}
                      disabled={g.disabled}
                      className={`model-item ${isSelected ? 'is-selected' : ''}`}
                      aria-pressed={isSelected}
                      onClick={() => pickGroup(g)}
                    >
                      <i className={`model-dot ${dotClass(g.provider)}`} />
                      <span className="model-item-name">{g.label}</span>
                      {needle ? (
                        <small className="model-item-tag">{g.provider}</small>
                      ) : (
                        hint && <small className="model-item-tag">{hint}</small>
                      )}
                      {isSelected && <Check size={14} className="model-check" />}
                    </button>
                  )
                })}

                {!visible.length && <div className="model-empty">没有匹配的模型</div>}

                {!needle && !more && hiddenCount > 0 && (
                  <button type="button" className="model-more" onClick={() => setMore(true)}>
                    显示更多模型 (+{hiddenCount})
                  </button>
                )}

                {!rows && agents?.neko && !cats?.length && (activeTab === '猫猫' || needle) && (
                  <div className="model-status">
                    <Sparkles size={12} />
                    <span>{cats ? '暂未读取到猫猫目录' : '正在同步猫猫模型目录…'}</span>
                  </div>
                )}
              </div>
            </div>,
            popoverHost(triggerRef.current)
          )}

        {effortOpen &&
          currentLevel &&
          supported.length > 0 &&
          createPortal(
            <div
              className="effort-menu"
              role="listbox"
              aria-label={`${label}推理强度`}
              ref={effortMenuRef}
              onKeyDownCapture={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Tab') {
                  closeEffortMenu()
                }
              }}
              onKeyDown={(e) => {
                if (!e.nativeEvent.isComposing && e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  closeEffortMenu()
                }
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  const list = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.effort-option')]
                  if (!list.length) return
                  const idx = list.indexOf(document.activeElement as HTMLButtonElement)
                  const step = e.key === 'ArrowDown' ? 1 : -1
                  const next =
                    idx < 0
                      ? e.key === 'ArrowDown'
                        ? 0
                        : list.length - 1
                      : (idx + step + list.length) % list.length
                  list[next].focus()
                }
              }}
            >
              <div className="effort-menu-head">推理强度</div>
              {supported.map((s) => {
                const active = s === currentLevel
                return (
                  <button
                    type="button"
                    key={s}
                    role="option"
                    aria-selected={active}
                    className={`effort-option ${active ? 'is-selected' : ''}`}
                    onClick={() => pickEffort(s)}
                  >
                    <span>{levels[s]}</span>
                    <code className="effort-code">{s}</code>
                    {active && <Check size={13} className="model-check" />}
                  </button>
                )
              })}
            </div>,
            popoverHost(effortTriggerRef.current)
          )}
      </div>
    )
  }
  return renderModelTools()
}
