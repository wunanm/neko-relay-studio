import { uiPreferences } from '../services/uiPreferences'
import { useRef, useState } from 'react'
import { ChevronRight, X } from 'lucide-react'
import type { RelayTask } from '../types/relay'
import {
  nekoFamily,
  resolveSpeakerVisual,
  SceneArt,
  SpeakerAvatar,
  type NekoScene,
  type SceneCharacter,
} from './NekoIcons'

const names: Record<Exclude<SceneCharacter, 'gem'>, string> = {
  carbon: '碳猫猫',
  neon: '氖猫猫',
  hydrogen: '氢猫猫',
  helium: '氦猫猫',
  gpt: 'GPT 姐姐',
  claude: 'Claude 小姐',
  fish: '大肥鱼',
}
const labels: Record<NekoScene, string> = {
  sleep: '终端待命',
  diff: '暂无改动',
  files: '选择文件',
  offline: '连接失败',
  welcome: '新建任务',
  loading: '正在加载',
  error: '任务出错',
  approved: '终审通过',
}
type Selection = keyof typeof names | 'auto'
const key = 'neko.scene.character'

export function useSceneSelection() {
  const [choice, setChoice] = useState<Selection>(() => {
    try {
      const saved = uiPreferences.getItem(key)
      if (saved && Object.hasOwn(names, saved)) return saved as Selection
    } catch {
      /* Private browsing may block storage. */
    }
    return 'auto'
  })
  return {
    choice,
    choose: (value: Selection) => {
      setChoice(value)
      try {
        uiPreferences.setItem(key, value)
      } catch {
        /* Keep the in-memory preference. */
      }
    },
  }
}

export function sceneFor(choice: Selection, task?: RelayTask, laneId?: string | null): SceneCharacter {
  if (choice !== 'auto') return choice
  if (!task) return 'carbon'
  const team = task.team
  const lane = task.lanes?.find((l) => l.id === (laneId || task.winningLaneId))
  let speaker = lane?.model
  if (!speaker && team) {
    const assigned =
      team.phase === 'review'
        ? team.reviewer
        : ['plan', 'resolve'].includes(team.phase)
          ? team.planner
          : undefined
    speaker = (!team.solo && assigned) || team.worker
  }
  const variant = nekoFamily(task.nekoModel ?? 'carbon')
  if (!speaker) return task.stage === 'GPT_WORKING' ? 'gpt' : (variant ?? 'gem')
  const visual = resolveSpeakerVisual(speaker, variant)
  if (visual.unrecognized || (!variant && speaker === 'neko')) return 'gem'
  if (visual.kind === 'neko') return visual.nekoVariant
  if (['claude', 'gpt', 'fish'].includes(visual.kind)) return visual.kind as SceneCharacter
  return variant ?? 'gem'
}

function Portrait({ id, size }: { id: SceneCharacter; size: number }) {
  return <SpeakerAvatar speaker={id === 'fish' ? 'dsh' : id} size={size} interactive={false} />
}

export function SceneGallery({
  choice,
  choose,
  current,
}: ReturnType<typeof useSceneSelection> & { current: SceneCharacter }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [visible, show] = useState(false)
  const [draft, edit] = useState<Selection>(choice)
  const preview = draft === 'auto' ? current : draft
  return (
    <>
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
        <defs>
          <filter id="neon-ink" colorInterpolationFilters="sRGB">
            <feComponentTransfer>
              <feFuncA type="linear" slope="1.35" intercept="-0.35" />
            </feComponentTransfer>
          </filter>
        </defs>
      </svg>
      <button
        type="button"
        className="scene-switch"
        aria-haspopup="dialog"
        onClick={() => {
          edit(choice)
          show(true)
          dialog.current?.showModal()
        }}
      >
        <Portrait id={choice === 'auto' ? current : choice} size={26} />
        <span>角色插画</span>
        <small>{choice === 'auto' ? '自动' : names[choice]}</small>
        <ChevronRight size={13} />
      </button>
      <dialog
        ref={dialog}
        onClose={(event) => {
          // A previous close event can arrive after showModal() has reopened it.
          if (!event.currentTarget.open) show(false)
        }}
        className="scene-gallery"
        aria-label="角色插画"
      >
        <header>
          <strong>角色插画</strong>
          <button
            type="button"
            aria-label="关闭插画预览"
            className="icon-tiny"
            onClick={() => dialog.current?.close()}
          >
            <X size={16} />
          </button>
        </header>
        {visible && (
          <>
            <div className="scene-options">
              <button type="button" aria-pressed={draft === 'auto'} onClick={() => edit('auto')}>
                跟随任务
              </button>
              {(Object.keys(names) as (keyof typeof names)[]).map((id) => (
                <button
                  type="button"
                  key={id}
                  data-option={id}
                  aria-pressed={draft === id}
                  onClick={() => edit(id)}
                >
                  <Portrait id={id} size={25} />
                  {names[id]}
                </button>
              ))}
            </div>
            <div className="scene-samples">
              {(Object.keys(labels) as NekoScene[]).map((scene) => (
                <figure key={scene}>
                  <SceneArt scene={scene} character={preview} />
                  <figcaption>{labels[scene]}</figcaption>
                </figure>
              ))}
            </div>
            <footer>
              <span>
                {draft === 'auto' ? '跟随任务与赛道' : '固定角色'} ·{' '}
                {preview === 'gem' ? '原模型' : names[preview]}
                <br />
                仅影响插画，不改变模型与分工
              </span>
              <button type="button" className="btn-orca" onClick={() => dialog.current?.close()}>
                取消
              </button>
              <button
                type="button"
                className="btn-orca btn-neko"
                onClick={() => {
                  choose(draft)
                  dialog.current?.close()
                }}
              >
                应用
              </button>
            </footer>
          </>
        )}
      </dialog>
    </>
  )
}
