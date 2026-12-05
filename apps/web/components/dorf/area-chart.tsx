"use client"

import { useEffect, useId, useRef, useState } from "react"

export type Series = { name: string; color: string; values: (number | null)[] }

type AreaChartProps = {
  // The time of each point, in ms, and the range the x axis spans.
  times: number[]
  from: number
  to: number
  // Points further apart than this many ms leave a gap: the agent read nothing in between.
  gap: number
  series: Series[]
  max: number
  ticks: number[]
  format: (v: number) => string
  // A count steps from point to point; a share of a machine curves.
  steps?: boolean
  height?: number
}

const PAD = { left: 40, right: 8, top: 10, bottom: 22 }

// Monotone cubic through the points, as d3's curveMonotoneX: smooth, and never overshooting a peak or below zero.
function curve(p: [number, number][]): string {
  if (p.length < 2) return p.length ? `M${p[0][0]},${p[0][1]}h0.01` : ""
  const n = p.length
  const slope = p.slice(1).map((q, i) => (q[1] - p[i][1]) / (q[0] - p[i][0] || 1))
  const tangent = p.map((_, i) => {
    if (i === 0) return slope[0]
    if (i === n - 1) return slope[n - 2]
    const [a, b] = [slope[i - 1], slope[i]]
    if (a * b <= 0) return 0
    const [da, db] = [p[i][0] - p[i - 1][0], p[i + 1][0] - p[i][0]]
    return (3 * (da + db)) / ((2 * db + da) / a + (db + 2 * da) / b)
  })
  let d = `M${p[0][0]},${p[0][1]}`
  for (let i = 0; i < n - 1; i++) {
    const dx = (p[i + 1][0] - p[i][0]) / 3
    d += `C${p[i][0] + dx},${p[i][1] + tangent[i] * dx},${p[i + 1][0] - dx},${p[i + 1][1] - tangent[i + 1] * dx},${p[i + 1][0]},${p[i + 1][1]}`
  }
  return d
}

const stepped = (p: [number, number][]) => p.map(([x, y], i) => (i ? `H${x}V${y}` : `M${x},${y}`)).join("")

function timeLabel(t: number, span: number): string {
  const d = new Date(t)
  return span > 2 * 86_400_000 ? d.toLocaleDateString(undefined, { weekday: "short" }) : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
}

// Round hours (or midnights for a week) across the range, about five of them.
function timeTicks(from: number, to: number): number[] {
  const hour = 3_600_000
  const every = to - from > 2 * 86_400_000 ? 24 * hour : 6 * hour
  const first = new Date(from)
  first.setMinutes(0, 0, 0)
  if (every > hour) first.setHours(every === 24 * hour ? 0 : Math.ceil(first.getHours() / 6) * 6)
  const ticks: number[] = []
  for (let t = first.getTime(); t <= to; t += every) if (t >= from) ticks.push(t)
  return ticks
}

// An area chart drawn by hand: the page has no chart library. Hover or touch shows each series at that time.
export function AreaChart({ times, from, to, gap, series, max, ticks, format, steps, height = 160 }: AreaChartProps) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [hover, setHover] = useState<number>()
  const id = useId().replace(/:/g, "")
  useEffect(() => {
    const el = box.current!
    const observer = new ResizeObserver(([e]) => setWidth(e.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const plot = { w: Math.max(0, width - PAD.left - PAD.right), h: height - PAD.top - PAD.bottom }
  const x = (t: number) => PAD.left + ((t - from) / (to - from)) * plot.w
  const y = (v: number) => PAD.top + plot.h - (Math.min(v, max) / max) * plot.h
  const base = PAD.top + plot.h

  // Each series in runs of readings with no gap, so a stretch the agent was down stays empty.
  const runs = (values: (number | null)[]) => {
    const out: [number, number][][] = []
    let run: [number, number][] = []
    values.forEach((v, i) => {
      if (v === null || (i && times[i] - times[i - 1] > gap)) {
        if (run.length) out.push(run)
        run = []
      }
      if (v !== null) run.push([x(times[i]), y(v)])
    })
    if (run.length) out.push(run)
    return out
  }

  const pick = (clientX: number) => {
    if (!times.length) return
    const t = from + ((clientX - box.current!.getBoundingClientRect().left - PAD.left) / plot.w) * (to - from)
    let best = 0
    for (let i = 1; i < times.length; i++) if (Math.abs(times[i] - t) < Math.abs(times[best] - t)) best = i
    setHover(best)
  }
  const at = hover !== undefined && hover < times.length ? hover : undefined
  // Beside the crosshair, never over the points it marks.
  const tipLeft = at === undefined ? 0 : x(times[at]) + 152 <= width ? x(times[at]) + 12 : Math.max(0, x(times[at]) - 152)

  return (
    <div ref={box} className="relative select-none" style={{ height }} onPointerMove={(e) => pick(e.clientX)} onPointerDown={(e) => pick(e.clientX)} onPointerLeave={() => setHover(undefined)}>
      {width > 0 && (
        <svg width={width} height={height} className="overflow-visible" role="img" aria-label={series.map((s) => s.name).join(" and ")}>
          <defs>
            {series.map((s, i) => (
              <linearGradient key={s.name} id={`${id}-${i}`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" stopColor={s.color} stopOpacity={0.22} />
                <stop offset="100%" stopColor={s.color} stopOpacity={0} />
              </linearGradient>
            ))}
          </defs>
          {ticks.map((v) => (
            <g key={v}>
              <line x1={PAD.left} x2={PAD.left + plot.w} y1={y(v)} y2={y(v)} className="stroke-border" strokeDasharray={v ? "2 4" : undefined} />
              <text x={PAD.left - 8} y={y(v)} dy="0.32em" textAnchor="end" className="fill-muted-foreground text-[10px] tabular-nums">
                {format(v)}
              </text>
            </g>
          ))}
          {timeTicks(from, to).map((t) => (
            <text key={t} x={x(t)} y={height - 6} textAnchor="middle" className="fill-muted-foreground text-[10px] tabular-nums">
              {timeLabel(t, to - from)}
            </text>
          ))}
          {series.map((s, i) =>
            runs(s.values).map((run, j) => {
              // A lone reading, such as the first after the agent starts, is a point.
              if (run.length === 1) return <circle key={`${s.name}-${j}`} cx={run[0][0]} cy={run[0][1]} r={2.5} fill={s.color} />
              const line = steps ? stepped(run) : curve(run)
              return (
                <g key={`${s.name}-${j}`}>
                  <path d={`${line}V${base}H${run[0][0]}Z`} fill={`url(#${id}-${i})`} />
                  <path d={line} fill="none" stroke={s.color} strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
                </g>
              )
            }),
          )}
          {at !== undefined && (
            <g>
              <line x1={x(times[at])} x2={x(times[at])} y1={PAD.top} y2={base} className="stroke-muted-foreground" strokeOpacity={0.5} />
              {series.map((s) =>
                s.values[at] === null ? null : <circle key={s.name} cx={x(times[at])} cy={y(s.values[at]!)} r={3.5} fill={s.color} className="stroke-background" strokeWidth={2} />,
              )}
            </g>
          )}
        </svg>
      )}
      {at !== undefined && (
        <div className="pointer-events-none absolute top-0 w-[140px] rounded-md border bg-popover px-2.5 py-1.5 text-xs shadow-sm" style={{ left: tipLeft }}>
          <div className="text-muted-foreground tabular-nums">{new Date(times[at]).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" })}</div>
          {series.map((s) => (
            <div key={s.name} className="flex items-center gap-1.5">
              <span className="size-2 rounded-full" style={{ background: s.color }} />
              <span className="flex-1">{s.name}</span>
              <span className="tabular-nums">{s.values[at] === null ? "–" : format(s.values[at]!)}</span>
            </div>
          ))}
        </div>
      )}
      {width > 0 && times.length === 0 && <div className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">No readings yet</div>}
    </div>
  )
}
