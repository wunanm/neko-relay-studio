import React from 'react';

interface IconProps {
  size?: number;
  className?: string;
}

/** 圆润可爱的双色猫猫脸图标（带小星星发卡与 ω 猫嘴） */
export const NekoFaceIcon: React.FC<IconProps> = ({ size = 20, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 28 28"
    fill="none"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    {/* 猫耳外廓与粉嫩耳廓 */}
    <path
      d="M4.5 13.5L3.8 5.2C3.72 4.25 4.78 3.72 5.52 4.32L11.2 8.9C12.1 8.65 13.03 8.5 14 8.5C14.97 8.5 15.9 8.65 16.8 8.9L22.48 4.32C23.22 3.72 24.28 4.25 24.2 5.2L23.5 13.5C24.15 14.8 24.5 16.25 24.5 17.8C24.5 22.6 19.8 25.5 14 25.5C8.2 25.5 3.5 22.6 3.5 17.8C3.5 16.25 3.85 14.8 4.5 13.5Z"
      fill="currentColor"
      fillOpacity="0.18"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinejoin="round"
    />
    <path d="M5.8 10.6L5.5 6.8L8.8 9.4" fill="#FF8EC7" fillOpacity="0.55" />
    <path d="M22.2 10.6L22.5 6.8L19.2 9.4" fill="#FF8EC7" fillOpacity="0.55" />
    {/* 灵动猫眼 */}
    <ellipse cx="9.8" cy="16.5" rx="1.45" ry="1.75" fill="currentColor" />
    <ellipse cx="18.2" cy="16.5" rx="1.45" ry="1.75" fill="currentColor" />
    <circle cx="9.3" cy="15.9" r="0.55" fill="#fff" />
    <circle cx="17.7" cy="15.9" r="0.55" fill="#fff" />
    {/* 腮红 */}
    <ellipse cx="7.3" cy="18.8" rx="1.4" ry="0.8" fill="#FF7AB8" fillOpacity="0.55" />
    <ellipse cx="20.7" cy="18.8" rx="1.4" ry="0.8" fill="#FF7AB8" fillOpacity="0.55" />
    {/* ω 猫猫嘴 */}
    <path
      d="M11.6 19.2C12.1 20.1 13.3 20.1 14 19.1C14.7 20.1 15.9 20.1 16.4 19.2"
      stroke="currentColor"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    {/* 耳边四角小星饰 */}
    <path
      d="M21 10.2L21.6 11.7L23.1 12.3L21.6 12.9L21 14.4L20.4 12.9L18.9 12.3L20.4 11.7L21 10.2Z"
      fill="#FBBF24"
    />
  </svg>
);

/** 软萌肉垫猫爪图标 */
export const PawPadIcon: React.FC<IconProps> = ({ size = 18, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    <ellipse
      cx="6.2"
      cy="10.2"
      rx="2.1"
      ry="2.7"
      transform="rotate(-18 6.2 10.2)"
      fill="currentColor"
      fillOpacity="0.28"
      stroke="currentColor"
      strokeWidth="1.6"
    />
    <ellipse
      cx="10.1"
      cy="6.6"
      rx="2.0"
      ry="2.7"
      transform="rotate(-6 10.1 6.6)"
      fill="currentColor"
      fillOpacity="0.28"
      stroke="currentColor"
      strokeWidth="1.6"
    />
    <ellipse
      cx="14.5"
      cy="6.6"
      rx="2.0"
      ry="2.7"
      transform="rotate(6 14.5 6.6)"
      fill="currentColor"
      fillOpacity="0.28"
      stroke="currentColor"
      strokeWidth="1.6"
    />
    <ellipse
      cx="18.2"
      cy="10.2"
      rx="2.1"
      ry="2.7"
      transform="rotate(18 18.2 10.2)"
      fill="currentColor"
      fillOpacity="0.28"
      stroke="currentColor"
      strokeWidth="1.6"
    />
    <path
      d="M12.2 11.8C9.6 11.8 7.3 14.1 7.3 16.6C7.3 18.6 8.8 19.8 10.4 19.5C11.2 19.35 11.7 19.1 12.2 19.1C12.7 19.1 13.2 19.35 14 19.5C15.6 19.8 17.1 18.6 17.1 16.6C17.1 14.1 14.8 11.8 12.2 11.8Z"
      fill="#FF8EC7"
      fillOpacity="0.45"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinejoin="round"
    />
  </svg>
);

/** GPT小姐专属星花小龙角徽章图标 */
export const GptHornIcon: React.FC<IconProps> = ({ size = 20, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 28 28"
    fill="none"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    {/* 小龙角 */}
    <path
      d="M7.5 10.5C5.2 8.8 4.8 5.6 6.3 3.8C6.9 5.8 8.4 7.3 10.4 8.3"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M20.5 10.5C22.8 8.8 23.2 5.6 21.7 3.8C21.1 5.8 19.6 7.3 17.6 8.3"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    {/* 圆脸蛋 */}
    <rect
      x="5"
      y="8.5"
      width="18"
      height="15.5"
      rx="7.75"
      fill="currentColor"
      fillOpacity="0.16"
      stroke="currentColor"
      strokeWidth="1.75"
    />
    {/* 呆萌椭圆白眼框 */}
    <ellipse
      cx="10.4"
      cy="16"
      rx="2.2"
      ry="1.65"
      fill="#fff"
      fillOpacity="0.85"
      stroke="currentColor"
      strokeWidth="1.5"
    />
    <ellipse
      cx="17.6"
      cy="16"
      rx="2.2"
      ry="1.65"
      fill="#fff"
      fillOpacity="0.85"
      stroke="currentColor"
      strokeWidth="1.5"
    />
    <path
      d="M12.3 19.8C13.2 20.5 14.8 20.5 15.7 19.8"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
    />
  </svg>
);

/** 宝贝总指挥专属星钻皇冠图标 */
export const CrownStarIcon: React.FC<IconProps> = ({ size = 20, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      d="M3.8 17.5L2.6 8.2C2.5 7.4 3.4 6.9 4 7.4L8.2 11L11.3 5.4C11.6 4.8 12.4 4.8 12.7 5.4L15.8 11L20 7.4C20.6 6.9 21.5 7.4 21.4 8.2L20.2 17.5C20.1 18.3 19.4 19 18.5 19H5.5C4.6 19 3.9 18.3 3.8 17.5Z"
      fill="currentColor"
      fillOpacity="0.22"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinejoin="round"
    />
    <circle cx="12" cy="14" r="1.6" fill="currentColor" />
  </svg>
);

/** 双姝星轨接力图标 */
export const StarRelayIcon: React.FC<IconProps> = ({ size = 20, className }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    className={className}
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      d="M4 9.5H17.5L14.2 6.2"
      stroke="#FF8EC7"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M20 14.5H6.5L9.8 17.8"
      stroke="#5EEAD4"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M12 9.8L12.6 11.4L14.2 12L12.6 12.6L12 14.2L11.4 12.6L9.8 12L11.4 11.4L12 9.8Z"
      fill="#FBBF24"
    />
  </svg>
);

import type { NekoModelId } from '../types/relay';
export function nekoFamily(value:string):NekoModelId|undefined{
  const id=value.trim().toLowerCase().replace(/^neko:/,'');
  const match=/^(?:gemini-4-)?(carbon|hydrogen|neon)(?:-(?:low|medium|high|xhigh))?$/.exec(id);
  if(match)return match[1] as NekoModelId;
  if(/^(?:gemini-)?helium(?:-(?:low|medium|high|xhigh))?$/.test(id))return 'helium';
  switch(id.split(' · ')[0]){
    case '碳猫猫':return 'carbon';
    case '氖猫猫':return 'neon';
    case '氢猫猫':return 'hydrogen';
    case '氦猫猫':return 'helium';
  }
}
function placeholder(event:React.SyntheticEvent<HTMLImageElement>,label?:string){
  const img=event.currentTarget;
  img.hidden=!!label;
  const parent=img.parentElement;
  if(label)parent?.setAttribute('data-missing',label);
  else parent?.removeAttribute('data-missing');
}

/** Q版立绘头像组件（支持碳猫猫/氖猫猫/氢猫猫/小克 Claude/GPT姐姐立绘 + 戳一戳弹跳互动） */
export const ChibiAvatar: React.FC<{
  character: 'neko' | 'claude' | 'gpt' | 'gem';
  nekoVariant?: NekoModelId;
  working?: boolean;
  ring?: boolean;
  muted?: boolean;
  interactive?: boolean;
  size?: number;
  className?: string;
}> = ({
  character,
  nekoVariant = 'carbon',
  working = false,
  ring = false,
  muted = false,
  interactive = true,
  size = 48,
  className = '',
}) => {
  const ref = React.useRef<HTMLDivElement>(null);
  let src = '/sprites/star-gem.webp';
  let alt = 'Star Gem';
  const familyInitial=(name:string)=>name.includes('helium')?'氦':name.slice(0,1).toUpperCase();
  let variantClass = '';

  if (character === 'neko') {
    const family=nekoFamily(nekoVariant);
    if(!family)return <span aria-label={nekoVariant} className="chibi-avatar-frame" style={{width:size,height:size}}>✦</span>;
    src = family==='helium'?'/sprites/helium-idle.webp':working ? `/sprites/${family}-working.webp` : `/sprites/${family}-idle.webp`;
    alt = `${family} 猫猫`;
    variantClass = `chibi-neko-${family}`;
  } else if (character === 'claude') {
    src = working ? '/sprites/claude-working.webp' : '/sprites/claude-idle.webp';
    alt = '小克 Claude';
  } else if (character === 'gpt') {
    src = working ? '/sprites/gpt-working.webp' : '/sprites/gpt-idle.webp';
    alt = 'GPT 姐姐';
  }

  const ringClass = ring
    ? character === 'neko'
      ? 'av-ring-neko'
      : character === 'claude'
        ? 'av-ring-claude'
        : character === 'gpt'
          ? 'av-ring-gpt'
          : ''
    : '';
  const motionClass =
    character === 'gem' ? '' : working ? 'neko-bob' : size >= 28 ? 'neko-breathe' : '';

  return (
    <div
      ref={ref}
      onClick={
        interactive
          ? (e) => {
              e.stopPropagation();
              ref.current?.animate?.(
                [
                  { transform: 'scale(1)' },
                  { transform: 'scale(1.18) rotate(8deg)' },
                  { transform: 'scale(1)' }
                ],
                { duration: 420, easing: 'ease-out' }
              );
            }
          : undefined
      }
      className={`chibi-avatar-frame chibi-${character} ${variantClass} ${ringClass} ${motionClass} ${
        working ? 'is-working' : ''
      } ${muted ? 'is-muted' : ''} ${interactive ? 'is-interactive' : ''} ${className}`}
      style={{ width: size, height: size }}
      title={interactive && character !== 'gem' ? `摸摸${alt}` : undefined}
    >
      {variantClass==='chibi-neko-helium'&&!working&&size<=72?<AtlasCell character="helium" index={8} avatar/>:
      <img key={src} src={src} onLoad={e=>placeholder(e)} onError={e=>placeholder(e,familyInitial(alt))} alt={alt} draggable={false} />}
    </div>
  );
};

export type SpeakerKind =
  | 'user'
  | 'neko'
  | 'claude'
  | 'gpt'
  | 'fish'
  | 'kimi'
  | 'acp'
  | 'system';

export interface SpeakerVisual {
  kind: SpeakerKind;
  unrecognized?:boolean;
  nekoVariant: NekoModelId;
  ringClass: string;
  bubbleClass: string;
  nameColor: string;
  chipClass: string;
}

export function resolveSpeakerVisual(
  idOrActor?: string,
  fallbackVariant: NekoModelId = 'carbon'
): SpeakerVisual {
  const raw = (idOrActor || '').trim().toLowerCase();
  if (raw === 'user' || raw === '你' || raw === '指挥官') {
    return {
      kind: 'user',
      nekoVariant: fallbackVariant,
      ringClass: 'av-ring-gold',
      bubbleClass: 'b-me',
      nameColor: 'var(--gold)',
      chipClass: 'c-gold'
    };
  }
  if (raw === 'system' || raw === '工坊') {
    return {
      kind: 'system',
      nekoVariant: fallbackVariant,
      ringClass: 'av-ring-lav',
      bubbleClass: 'b-claude',
      nameColor: 'var(--fg-1)',
      chipClass: 'c-mute'
    };
  }
  if (raw === 'dsh' || raw === 'fish' || raw.includes('deepseek') || raw.includes('肥鱼') || raw.includes('百炼')) {
    return {
      kind: 'fish',
      nekoVariant: fallbackVariant,
      ringClass: 'av-ring-fish',
      bubbleClass: 'b-fish',
      nameColor: '#fbbf24',
      chipClass: 'c-gold'
    };
  }
  if (raw === 'kimi' || raw.includes('moonshot')) {
    return {
      kind: 'kimi',
      nekoVariant: fallbackVariant,
      ringClass: 'av-ring-kimi',
      bubbleClass: 'b-kimi',
      nameColor: '#7dd3fc',
      chipClass: 'c-gpt'
    };
  }
  if (raw === 'acp') {
    return {
      kind: 'acp',
      nekoVariant: fallbackVariant,
      ringClass: 'av-ring-claude',
      bubbleClass: 'b-claude',
      nameColor: 'var(--lav)',
      chipClass: 'c-lav'
    };
  }
  if (raw.startsWith('neko:claude') || raw.includes('claude') || raw.includes('小克')) {
    return {
      kind: 'claude',
      nekoVariant: fallbackVariant,
      ringClass: 'av-ring-claude',
      bubbleClass: 'b-claude',
      nameColor: 'var(--lav)',
      chipClass: 'c-lav'
    };
  }
  if (
    raw === 'neko' ||
    raw === 'neko-acp' ||
    raw.startsWith('neko:') ||
    raw.includes('猫') ||
    raw.startsWith('gemini-')||nekoFamily(raw)
  ) {
    const v=nekoFamily(raw)??(['neko','neko-acp','猫猫'].includes(raw)?nekoFamily(fallbackVariant):undefined);
    return {
      kind: 'neko',unrecognized:!v,
      nekoVariant: v??fallbackVariant,
      ringClass: 'av-ring-neko',
      bubbleClass: 'b-neko',
      nameColor: v==='helium'?'#76e2cc':'var(--pink)',
      chipClass: 'c-neko'
    };
  }
  return {
    kind: 'gpt',
    nekoVariant: fallbackVariant,
    ringClass: 'av-ring-gpt',
    bubbleClass: 'b-gpt',
    nameColor: 'var(--mint)',
    chipClass: 'c-gpt'
  };
}

/** 全员统一发言头像组件（覆盖：你/碳猫/氖猫/氢猫/小克/GPT姐姐/大肥鱼/Kimi/ACP/工坊） */
export const SpeakerAvatar: React.FC<{
  speaker?: string;
  fallbackVariant?: NekoModelId;
  working?: boolean;
  ring?: boolean;
  interactive?: boolean;
  size?: number;
  className?: string;
}> = ({
  speaker,
  fallbackVariant = 'carbon',
  working = false,
  ring = true,
  interactive = true,
  size = 32,
  className = ''
}) => {
  const ref = React.useRef<HTMLDivElement>(null);
  const vis = resolveSpeakerVisual(speaker, fallbackVariant);

  if(vis.unrecognized||speaker==='gem')
    return <span aria-label={speaker} className={className} style={{display:'inline-grid',placeItems:'center',width:size,height:size,borderRadius:'50%',background:'#413455',color:'#fff'}}>✦</span>;
  if (vis.kind === 'neko' || vis.kind === 'claude' || vis.kind === 'gpt') {
    return (
      <ChibiAvatar
        character={vis.kind}
        nekoVariant={vis.nekoVariant}
        working={working}
        ring={ring}
        interactive={interactive}
        size={size}
        className={className}
      />
    );
  }

  const iconSize = Math.max(12, Math.round(size * 0.58));
  const motion = working ? 'neko-bob' : size >= 28 ? 'neko-breathe' : '';

  return (
    <div
      ref={ref}
      onClick={
        interactive
          ? (e) => {
              e.stopPropagation();
              ref.current?.animate?.(
                [
                  { transform: 'scale(1)' },
                  { transform: 'scale(1.18) rotate(8deg)' },
                  { transform: 'scale(1)' }
                ],
                { duration: 420, easing: 'ease-out' }
              );
            }
          : undefined
      }
      className={`chibi-avatar-frame speaker-badge speaker-${vis.kind} ${
        ring ? vis.ringClass : ''
      } ${motion} ${interactive ? 'is-interactive' : ''} ${className}`}
      style={{ width: size, height: size }}
    >
      {vis.kind === 'user' ? (
        <CrownStarIcon size={iconSize} />
      ) : vis.kind === 'fish' ? (
        <AtlasCell character="fish" index={8} avatar />
      ) : vis.kind === 'kimi' ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none">
          <path
            d="M18.5 15.2A7.5 7.5 0 0 1 8.8 5.5A7.5 7.5 0 1 0 18.5 15.2Z"
            fill="#7DD3FC"
            fillOpacity="0.32"
            stroke="#7DD3FC"
            strokeWidth="1.8"
            strokeLinejoin="round"
          />
          <circle cx="16.5" cy="7.5" r="1.3" fill="#FCD16A" />
        </svg>
      ) : vis.kind === 'acp' ? (
        <svg width={iconSize} height={iconSize} viewBox="0 0 24 24" fill="none">
          <rect x="4" y="5" width="16" height="14" rx="4" stroke="#C3A6FF" strokeWidth="1.8" fill="#C3A6FF" fillOpacity="0.2" />
          <path d="M8 10L10.8 12L8 14M12.5 14H16" stroke="#C3A6FF" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <img src="/sprites/star-gem.webp" alt="Neko 工坊" style={{ width: '74%', height: '74%', objectFit: 'contain' }} draggable={false} />
      )}
    </div>
  );
};

export type NekoScene = 'sleep' | 'diff' | 'files' | 'offline' | 'welcome' | 'loading' | 'error' | 'approved';

export type SceneCharacter = NekoModelId | 'claude' | 'gpt' | 'fish' | 'gem';
export const SceneContext = React.createContext<SceneCharacter>('carbon');
const slots: Record<NekoScene, number> = {
  sleep: 0, diff: 1, files: 2, offline: 3, welcome: 4, loading: 5, error: 6, approved: 7
};

function AtlasCell({character, index, avatar = false}: {
  character: Exclude<SceneCharacter,'carbon'>; index: number; avatar?: boolean;
}) {
  const row = Math.floor(index / 3);
  const column = index % 3;
  return <span className={avatar ? 'scene-cell is-portrait' : 'scene-cell'}>
    <img src={'/sprites/' + character + '-atlas.webp'} draggable={false} decoding="async"
      onLoad={e=>placeholder(e)} onError={e=>placeholder(e,character==='helium'?'氦':'✦')}
      alt={avatar ? character==='helium'?'氦猫猫':'大肥鱼' : ''} style={{left: -column*100 + '%', top: -row*100 + '%'}}/>
  </span>;
}

const loadingArtwork: Partial<Record<SceneCharacter, string>> = {
  fish: '/sprites/fish-rice.webp',
  claude: '/sprites/claude-tea.webp',
  gpt: '/sprites/gpt-books.webp'
};

export function SceneArt({ scene, character }: {scene: NekoScene; character?: SceneCharacter}) {
  const selected = React.useContext(SceneContext);
  const id = character || selected;
  const standalone = id==='gem'?'/sprites/star-gem.webp':scene === 'loading' ? loadingArtwork[id] : undefined;
  return <span className="neko-scene" data-scene={scene} data-character={id} aria-hidden="true">
    {id === 'carbon' || standalone ? <img key={id+scene} src={standalone ?? '/sprites/carbon-' + scene + '-scene.webp'} alt="" draggable={false} decoding="async"
        onLoad={e=>placeholder(e)} onError={e=>placeholder(e,'✦')}/>
      : <AtlasCell character={id} index={slots[scene]} />}
  </span>;
}

export function NekoEmpty({scene, title, description, children}: React.PropsWithChildren<{
  scene: NekoScene;
  title: string;
  description?: string;
}>) {
  return (
    <div className="neko-sleep-wrap">
      <div className="neko-sleep-card">
        <SceneArt scene={scene} />
        <div className="neko-sleep-title" role="status">{title}</div>
        {description && <div className="neko-sleep-desc">{description}</div>}
        {children && <div className="neko-sleep-actions">{children}</div>}
      </div>
    </div>
  );
}
