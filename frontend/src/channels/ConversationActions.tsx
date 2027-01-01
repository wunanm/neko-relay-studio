import { Ellipsis, Pin, PinOff, Trash2 } from 'lucide-react'
import { type ButtonHTMLAttributes, type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import type { Channel } from './api'
import type { Bin } from './RecycleBin'

type Anchor = { x: number; y: number; trigger: HTMLElement }

export function ConversationActions({
  channel,
  bin,
  togglePin,
  current,
  onOpen,
  children,
}: {
  channel: Channel
  bin: Bin
  togglePin: (room: Channel) => void
  current: boolean
  onOpen: () => void
  children: ReactNode
}) {
  const [anchor, show] = useState<Anchor>()
  const popup = useRef<HTMLDivElement>(null)
  const group = channel.kind === 'group' && !channel.legacy
  const pinned = !!channel.preferences?.pin
  const Icon = pinned ? PinOff : Pin
  useLayoutEffect(() => {
    const menu = popup.current
    if (!menu || !anchor) return
    const close = () => show(undefined)
    function outside(event: Event) {
      if (event.target instanceof Node && !menu?.contains(event.target)) close()
    }
    menu.style.left = `${Math.max(8, Math.min(anchor.x, innerWidth - menu.offsetWidth - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(anchor.y, innerHeight - menu.offsetHeight - 8))}px`
    menu.querySelector('button')?.focus({ preventScroll: true })
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    const list = anchor.trigger.closest('.n-scroll')
    list?.addEventListener('scroll', close)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      list?.removeEventListener('scroll', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [anchor])
  function dismiss() {
    show(undefined)
    anchor?.trigger.focus({ preventScroll: true })
  }
  function reveal(trigger: HTMLElement) {
    const bounds = trigger.getBoundingClientRect()
    show({ x: bounds.right - 24, y: bounds.bottom, trigger })
  }
  const triggers: ButtonHTMLAttributes<HTMLButtonElement> = {
    onContextMenu(event) {
      event.preventDefault()
      if (!event.clientX && !event.clientY) reveal(event.currentTarget)
      else show({ x: event.clientX, y: event.clientY, trigger: event.currentTarget })
    },
    onKeyDown(event) {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault()
        reveal(event.currentTarget)
      }
    },
  }
  return (
    <div className="n-index-row">
      <button type="button" className="n-row n-entry" aria-current={current} onClick={onOpen} {...triggers}>
        {children}
      </button>
      {group && (
        <button
          type="button"
          className="n-pin"
          {...triggers}
          aria-label={pinned ? '取消群置顶' : '群置顶'}
          aria-pressed={pinned}
          onClick={() => togglePin(channel)}
        >
          <Icon size={14} />
        </button>
      )}
      <button
        type="button"
        className="n-more"
        {...triggers}
        aria-label={`会话操作 · ${channel.title}`}
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(event) => reveal(event.currentTarget)}
      >
        <Ellipsis size={16} />
      </button>
      {anchor && (
        <div
          className="n-context"
          ref={popup}
          role="menu"
          aria-label="会话操作"
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              event.preventDefault()
              dismiss()
            } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
              event.preventDefault()
              const actions = Array.from(event.currentTarget.querySelectorAll('button'))
              const index = event.target instanceof HTMLButtonElement ? actions.indexOf(event.target) : -1
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? actions.length - 1
                    : (index + (event.key === 'ArrowDown' ? 1 : -1) + actions.length) % actions.length
              actions[next]?.focus()
            }
          }}
        >
          {group && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                dismiss()
                togglePin(channel)
              }}
            >
              <Icon size={15} />
              {pinned ? '取消置顶' : '置顶会话'}
            </button>
          )}
          <button
            type="button"
            className="n-delete"
            role="menuitem"
            tabIndex={-1}
            onClick={() => {
              dismiss()
              bin.remove('conversation', [channel.id], channel.title)
            }}
          >
            <Trash2 size={15} />
            删除会话
          </button>
        </div>
      )}
    </div>
  )
}
