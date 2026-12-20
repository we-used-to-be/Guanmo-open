import { useId } from 'react'
import type { CSSProperties, ReactNode } from 'react'

export type ReportTone = 'cover' | 'usage' | 'chat' | 'marks' | 'saved' | 'end'
const delay = (seconds: number): CSSProperties => ({ '--delay': seconds + 's' } as CSSProperties)
const range = (length: number) => Array.from({ length }, (_, i) => i)

function Ink({ d, className = 'art-line draw' }: { d: string; className?: string }) {
  return <path className={className} pathLength={1} d={d} />
}

function Points({ items }: { items: [number, number, number][] }) {
  return items.map(([x, y, r]) => <circle key={x} cx={x} cy={y} r={r} className="art-dot iceglow" />)
}

function Canvas({ children, hero = false }: { children: ReactNode; hero?: boolean }) {
  return <svg className={`motif ${hero ? 'hero' : ''}`} viewBox={`0 0 560 ${hero ? '510' : '195'}`} aria-hidden="true" focusable="false">
    {children}
  </svg>
}

function Grid() {
  return <Ink d="M13 97H546 M46 160H515 M102 29H474 M277 7V184" className="art-faint draw" />
}

function Cover() {
  const halo = useId()
  return <Canvas hero>
    <defs>
      <radialGradient id={halo} cx="35%" cy="28%" r="76%">
        <stop stopColor="#d5caff" stopOpacity=".32" />
        <stop offset=".58" stopColor="#8670ec" stopOpacity=".12" />
        <stop offset=".94" stopColor="#5b469c" stopOpacity=".04" />
        <stop offset="1" stopColor="#c4b6ff" stopOpacity=".23" />
      </radialGradient>
    </defs>
    <g className="shape-in">
      <circle cx="280" cy="255" r="171" fill={`url(#${halo})`} />
      <g className="celestial">
        {range(32).map(i => <ellipse key={i} cx="280" cy="255" rx="171" ry={48 + i * 2.2}
          transform={`rotate(${i * 5.625} 280 255)`} fill="none" stroke={i % 8 ? '#c8b6ff' : '#ffe2bb'}
          strokeWidth={i % 8 ? .85 : 1.6} opacity={i % 8 ? .33 : .76} />)}
      </g>
      <g transform="rotate(-25 280 255)">
        <ellipse cx="280" cy="255" rx="260" ry="72" className="art-line" />
        <ellipse cx="280" cy="255" rx="269" ry="82" className="art-faint" strokeDasharray="1 8" />
        <Points items={[[20, 255, 5], [540, 255, 4], [280, 327, 3]]} />
      </g>
      <path className="iceglow" fill="#fff3df" d="M280 215Q283 252 320 255Q283 258 280 295Q277 258 240 255Q277 252 280 215Z" />
    </g>
  </Canvas>
}

export function AnnualIllustration({ tone }: { tone: ReportTone }) {
  if (tone === 'cover') return <Cover />
  if (tone === 'usage') return <Canvas>
    <Grid /><Ink d="M81 126q67-57 141-22t160 31 95-25" className="art-orbit draw" />
    <g className="shape-in">
      <circle className="art-orbit" cx="280" cy="96" r="87" /><circle className="art-orbit" cx="280" cy="96" r="76" />
      {range(40).map((i) => <path key={i} className="art-faint" transform={`rotate(${i * 9} 280 96)`} d={`M280 9v${i % 5 === 0 ? 11 : 4}`} />)}
      <Ink d="M280 9a87 87 0 0 1 87 87" className="art-ice draw iceglow" />
      <Ink d="M280 35v61l36 22" className="art-line draw glow" />
    </g>
    <Points items={[[280, 96, 5], [367, 96, 4], [84, 125, 2], [474, 111, 2], [280, 9, 3.5]]} />
  </Canvas>
  if (tone === 'chat') return <Canvas>
    <Grid />
    {range(9).map((i) => <Ink key={i} d={`M31 ${105 + i * 3} Q103 ${24 + i * 6} 168 ${95 + i * 2} T317 ${77 + i * 7} 525 ${89 + i * 5}`} className="art-orbit draw" />)}
    <Ink d="M33 111 Q106 47 171 104 T319 102 526 95" className="art-ice iceglow draw" />
    <g className="shape-in" style={delay(.10)}><path className="art-dark" d="M113 32H273Q286 32 286 45v41Q286 99 273 99H149l-17 17V99h-19Q100 99 100 86V45Q100 32 113 32Z" />
      <Ink d="M126 58h125 M126 76h71" className="art-line draw glow" /></g>
    <g className="shape-in" style={delay(.25)}><path className="art-fill" d="M326 82h90q12 0 12 12v33q0 12-12 12h-12v14l-15-14h-63q-12 0-12-12V94q0-12 12-12Z" />
      <Points items={[[348, 110, 3], [371, 110, 3], [394, 110, 3]]} /></g>
    <Points items={[[39, 108, 3], [506, 102, 3], [294, 143, 2.5]]} />
  </Canvas>
  if (tone === 'marks') return <Canvas>
    <Grid /><Ink d="M44 122Q144 175 269 110T515 73" className="art-orbit draw" />
    <g transform="rotate(-10 276 95)"><g className="shape-in">
      <path className="art-dark" d="M179 37h198v129H179z" /><path className="art-fill" d="M191 25h198v129H191z" />
      <Ink d="M218 53h69m-69 52h133m-133 19h91" className="art-faint draw" />
      <path className="wipe" d="M215 69h154v21H215z" fill="#daa05a" opacity=".52" />
      <Ink d="M215 78h154" className="art-ice draw iceglow" />
    </g></g>
    <Ink d="M98 113L449 51" className="art-ice draw" />
    <Points items={[[442, 52, 4], [107, 113, 3], [467, 131, 2.6]]} />
  </Canvas>
  if (tone === 'saved') return <Canvas>
    <Grid /><Ink d="M68 125q106-104 207-81T492 112 M59 124q130 61 226 31t212-36" className="art-orbit draw" />
    {range(5).map((i) => <g key={i} transform={`translate(${i * 15 - 32} ${i * 9}) rotate(${i * 7 - 14} 278 95)`}>
      <g className="shape-in" style={delay(.07 + i * .055)}>
        <path className={i === 4 ? 'art-fill' : 'art-dark'} d="M196 35h151l24 25v91H196zM347 35v25h24" />
        <Ink d="M221 73h75 M221 91h94 M221 109h60" className={i === 4 ? 'art-line glow draw' : 'art-faint draw'} />
      </g>
    </g>)}
    <Points items={[[102, 92, 3], [454, 60, 3], [495, 112, 2.5]]} />
  </Canvas>
  return <Canvas>
    {range(13).map((i) => <Ink key={i} d={`M53 ${133 + i * 3} Q178 ${51 + i * 2} 282 ${84 + i * 2} T493 ${109 + i * 3}`} className={i % 4 === 0 ? 'art-line draw glow' : 'art-orbit draw'} />)}
    <g className="shape-in"><circle className="art-orbit" cx="282" cy="90" r="67" />
      <circle className="art-orbit" cx="282" cy="90" r="77" strokeDasharray="2 5" />
      <Ink d="M282 13a77 77 0 0 1 77 77" className="art-ice draw iceglow" />
      <Ink d="M218 95 Q244 65 282 88 Q321 65 347 95 M282 88v28" className="art-line draw glow" />
    </g>
    <Points items={[[282, 13, 4], [359, 90, 4], [156, 105, 2.5], [436, 109, 2.5]]} />
  </Canvas>
}

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })
export function AnnualChart({ monthly, seconds, cutoffMonth }: { monthly: (number | null)[]; seconds?: boolean; cutoffMonth: number }) {
  const id = `annual-unknown-${useId()}`
  const label = (value: number) => seconds
    ? value < 360 ? (value < 60 ? '＜1分' : number.format(value / 60) + '分') : number.format(value / 3600) + '时'
    : number.format(value)
  const described = monthly.slice(0, cutoffMonth).map((value, i) => `${i + 1} 月${value === null ? '未留存记录' : label(value)}`).join('，')
  const max = Math.max(1, ...monthly.map((value) => value ?? 0))
  return <>
    <svg className="chart" viewBox="0 34 350 145" role="img" aria-label={`月度${seconds ? '前台时长' : '消息数量'}：${described}`}>
      <defs><pattern id={id} width="5" height="5" patternUnits="userSpaceOnUse"><path d="M0 5L5 0" stroke="#958cbd" /></pattern></defs>
      <path d="M14 152H336" stroke="#ccc2ee88" />
      {monthly.slice(0, cutoffMonth).map((value, i) => {
        const x = 16 + i * (320 / 12)
        const h = value === null ? 10 : Math.max(1.5, value / max * 100)
        return <g key={i} style={{ '--pulse': (1 + i * .13) + 's' } as CSSProperties}>
          <rect className={value === null ? undefined : 'bar'} style={delay(.16 + i * .027)} x={x} y={152 - h} width="19" height={h} rx="2" fill={value === null ? `url(#${id})` : value === max ? '#f4c687' : '#a798dc'} />
          {value !== null && <text className="datum-label" style={delay(.26 + i * .024)} textAnchor="middle" x={x + 9.5} y={145 - h} fontSize="9">
            <title>{label(value)}</title>
            {!seconds && value < 10000 ? number.format(value) : seconds && value >= 360 ? number.format(value / 3600) : ''}
          </text>}
          <text className="tick" textAnchor="middle" x={x + 9.5} y="171" fontSize="10">{i + 1}</text>
        </g>
      })}
    </svg>
    <figcaption className="figlegend">{seconds ? '按月显示前台小时' : '按月显示消息条数'}{monthly.slice(0, cutoffMonth).includes(null) ? ' · 斜线表示未留存记录' : ''}</figcaption>
  </>
}
