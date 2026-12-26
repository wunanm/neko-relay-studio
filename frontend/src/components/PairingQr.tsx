import { useMemo } from 'react'
import qr from 'qrcode-generator'

export default function PairingQr({ value }: { value: string }) {
  const picture = useMemo(() => {
    const code = qr(0, 'M')
    code.addData(value)
    code.make()
    const n = code.getModuleCount()
    let d = ''
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (code.isDark(y, x)) d += `M${x} ${y}h1v1h-1z`
    return (
      <svg role="img" aria-label="扫一扫配对" viewBox={`-4 -4 ${n + 8} ${n + 8}`} shapeRendering="crispEdges">
        <rect x="-4" y="-4" width={n + 8} height={n + 8} fill="white" />
        <path d={d} fill="#15121e" />
      </svg>
    )
  }, [value])
  return picture
}
