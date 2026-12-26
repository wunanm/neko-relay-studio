import { useEffect, useRef } from 'react'
import type { Hit, Message } from './api'
export function useScroll(thread: string, topic: (value: string) => void, hit: Hit | undefined) {
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true),
    jumped = useRef<Hit>(),
    height = useRef(0)
  useEffect(() => {
    const box = log.current
    if (!box) return
    const observer = new ResizeObserver(() => {
      if (follow.current) box.scrollTop = box.scrollHeight
      height.current = box.clientHeight
    })
    height.current = box.clientHeight
    observer.observe(box)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    follow.current = true
    if (hit) topic(hit.thread ?? '')
  }, [hit, topic])
  useEffect(() => {
    if (!log.current) return
    const found =
      hit &&
      hit !== jumped.current &&
      (hit.thread ?? '') === thread &&
      Array.from(log.current.querySelectorAll<HTMLElement>('article')).find(
        (el) => el.dataset.id === hit.id || el.dataset.also?.split(' ').includes(hit.id)
      )
    if (found) {
      jumped.current = hit
      follow.current = false
      found.scrollIntoView({ block: 'center' })
    } else if (follow.current) log.current.scrollTop = log.current.scrollHeight
  })
  function locate(message: Message) {
    follow.current = false
    topic(message.thread ?? '')
    requestAnimationFrame(() => {
      const el = Array.from(log.current?.querySelectorAll<HTMLElement>('article') ?? []).find(
        (item) => item.dataset.id === message.id || item.dataset.also?.split(' ').includes(message.id)
      )
      el?.focus({ preventScroll: true })
      el?.scrollIntoView({ block: 'center' })
    })
  }
  return { follow, height, log, locate }
}
