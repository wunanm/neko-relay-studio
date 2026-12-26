import { ensureValue, keyedRows } from '../viewValues'
import { useState, createContext, useContext } from 'react'
import type { Widget } from '../services/chatBlocks'
type Props = {
  navigation?: import('../services/cardTargets').CardNavigation
  widget: Widget
  busy: boolean
  onDraft: (s: string) => void
}
const Host = createContext<Props | null>(null)
function Body() {
  const {
    widget: { kind, title, items },
    busy,
    onDraft,
    navigation,
  } = ensureValue(useContext(Host), 'Host')
  const [index, select] = useState(0)
  const [error, fail] = useState('')
  const [opening, setOpening] = useState(false)
  const rows = items.map((s) => s.split('|'))
  const values = rows.map((r) => Number(r[1]))
  const max = Math.max(1, ...values)
  return (
    <section className="neko-interactive nd-data" aria-label={title}>
      <strong>{title}</strong>
      {kind === 'Task' ? (
        !navigation || navigation.expired ? (
          <small>
            {navigation ? '任务引用已过期，请查看当前进度。' : '只读任务引用 · 回复完成后核对当前任务。'}
          </small>
        ) : (
          keyedRows(items).map(({ item, rowKey }) => {
            const action = navigation.resolve(item)
            return action ? (
              <button
                type="button"
                key={rowKey}
                disabled={busy || opening}
                className="btn-orca"
                onClick={async () => {
                  setOpening(true)
                  fail('')
                  try {
                    await navigation.open(item)
                  } catch (e) {
                    fail((e as Error).message)
                  } finally {
                    setOpening(false)
                  }
                }}
              >
                {action.label}
              </button>
            ) : (
              <small key={rowKey}>引用已过期或不可用</small>
            )
          })
        )
      ) : kind === 'Actions' ? (
        keyedRows(items).map(({ item: s, rowKey }) => (
          <button
            type="button"
            className="btn-orca"
            key={rowKey}
            disabled={busy}
            onClick={() => {
              try {
                onDraft(s)
                fail('')
              } catch (e) {
                fail((e as Error).message)
              }
            }}
          >
            填入草稿 · {s}
          </button>
        ))
      ) : kind === 'Tabs' ? (
        <>
          <fieldset className="core-goals" aria-label={title}>
            {keyedRows(rows).map(({ item: [name], rowKey }, i) => (
              <button
                type="button"
                key={rowKey}
                disabled={busy}
                aria-pressed={index === i}
                onClick={() => select(i)}
              >
                {name}
              </button>
            ))}
          </fieldset>
          <p>{rows[index]?.slice(1).join(' ')}</p>
        </>
      ) : (
        <>
          {['Bars', 'Line'].includes(kind) && (
            <svg viewBox="0 0 300 100" aria-hidden="true">
              {[5, 50, 95].map((y) => (
                <path key={y} d={`M0 ${y} H300`} stroke="currentColor" opacity=".15" strokeDasharray="3 3" />
              ))}
              {kind === 'Line' ? (
                <>
                  <polyline
                    fill="none"
                    stroke="#80e8da"
                    strokeWidth="3"
                    points={values
                      .map((v, i) =>
                        [5 + (i * 290) / Math.max(1, values.length - 1), 95 - (v * 90) / max].join(',')
                      )
                      .join(' ')}
                  />
                  {keyedRows(values).map(({ item: v, rowKey }, i) => (
                    <circle
                      key={rowKey}
                      cx={5 + (i * 290) / Math.max(1, values.length - 1)}
                      cy={95 - (v * 90) / max}
                      r="3.5"
                      fill="#80e8da"
                      stroke="var(--bg-1)"
                    />
                  ))}
                </>
              ) : (
                keyedRows(values).map(({ item: v, rowKey }, i) => (
                  <rect
                    key={rowKey}
                    x={(i * 300) / values.length + 1}
                    y={95 - (v * 90) / max}
                    width={300 / values.length - 2}
                    height={(v * 90) / max}
                    rx="2"
                    fill="#bda1ff"
                  />
                ))
              )}
            </svg>
          )}
          {kind === 'Progress' ? (
            keyedRows(rows).map(({ item: [name, n], rowKey }) => (
              <label key={rowKey}>
                {name} · {n}% <progress max="100" value={Number(n)} />
              </label>
            ))
          ) : ['Table', 'Compare', 'Metric', 'Bars', 'Line'].includes(kind) ? (
            <table>
              <tbody>
                {keyedRows(rows).map(({ item: r, rowKey }) => (
                  <tr key={rowKey}>
                    {keyedRows(r).map(({ item: v, rowKey: rowKeyCell }, j) =>
                      j === 0 ? (
                        <th scope="row" key={rowKeyCell}>
                          {v}
                        </th>
                      ) : (
                        <td key={rowKeyCell}>{v}</td>
                      )
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            keyedRows(items).map(({ item: s, rowKey }) => <div key={rowKey}>{s}</div>)
          )}
        </>
      )}
      {error && <small role="alert">{error}</small>}
    </section>
  )
}
export default function DataCard(props: Props) {
  return (
    <Host.Provider value={props}>
      <Body />
    </Host.Provider>
  )
}
