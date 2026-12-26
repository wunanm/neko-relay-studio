import { keyedRows } from '../viewValues.ts'
import { memo, Fragment, type ReactNode } from 'react'

// Deliberately small Markdown subset. All content is React text. A link,
// embedded image or HTML example has no active or network-capable surface.
function inline(text: string) {
  return keyedRows(text.split(/(\x60[^\x60\n]{1,1024}\x60|\*\*[^*\n]{1,1024}\*\*)/)).map(
    ({ item: part, rowKey }, index) => {
      if (index % 2 === 0) return part
      return part.startsWith('**') ? (
        <strong key={rowKey}>{part.slice(2, -2)}</strong>
      ) : (
        <code key={rowKey}>{part.slice(1, -1)}</code>
      )
    }
  )
}
export const ChatText = memo(function ChatText({ text }: { text: string }) {
  const lines = text.length <= 65536 ? text.split(/\r?\n/) : []
  if (!lines.length || lines.length > 1000) return <div className="nd-text">{text}</div>
  const nodes: ReactNode[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i],
      key = i
    const code = line.match(/^\s*(\x60{3,}|~{3,})/)
    if (code) {
      const body = []
      while (++i < lines.length) {
        const next = lines[i].trim()
        if (next.length >= code[1].length && next === code[1][0].repeat(next.length)) break
        body.push(lines[i])
      }
      nodes.push(
        <pre key={key}>
          <code>{body.join('\n')}</code>
        </pre>
      )
      continue
    }
    const heading = line.match(/^(#{1,4})\s+(.+)$/)
    if (heading) {
      const Heading = (['h3', 'h4', 'h5', 'h6'] as const)[heading[1].length - 1]
      nodes.push(<Heading key={key}>{inline(heading[2])}</Heading>)
      continue
    }
    if (/^[-*] /.test(line)) {
      const items = []
      while (i < lines.length && /^[-*] /.test(lines[i])) {
        items.push(<li key={i}>{inline(lines[i].slice(2))}</li>)
        i++
      }
      i--
      nodes.push(<ul key={key}>{items}</ul>)
      continue
    }
    if (line.startsWith('> ')) {
      nodes.push(<blockquote key={key}>{inline(line.slice(2))}</blockquote>)
      continue
    }
    nodes.push(
      <Fragment key={key}>
        {inline(line)}
        {i < lines.length - 1 && '\n'}
      </Fragment>
    )
  }
  return <div className="nd-text">{nodes}</div>
})
