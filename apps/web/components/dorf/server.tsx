"use client"

import { useEffect, useState } from "react"
import { Tabs, TabsItem } from "@/components/ui/tabs"
import { api, openThread, type Machine, type Usage } from "@/lib/dorf"
import { AreaChart } from "./area-chart"

const CPU = "var(--primary)"
const MEMORY = "oklch(0.62 0.14 245)"
const AWAKE = "oklch(0.66 0.15 155)"
const RANGES = [
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
]
const percent = (v: number) => `${Math.round(v)}%`
const cores = (v: number) => (v < 10 ? v.toFixed(2) : v.toFixed(0))
const gb = (bytes: number) => (bytes / 1e9).toFixed(1)

// What the cluster runs on, without a cloud console: each machine now and over the last day or week, and which
// Sandboxes are awake. The agent reads the gate every minute and keeps a week.
export function Server() {
  const [range, setRange] = useState(0)
  const [usage, setUsage] = useState<Usage>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    let live = true
    const load = () =>
      api<Usage>("GET", `/usage?range=${RANGES[range].value}`).then(
        (u) => live && (setUsage(u), setError(undefined)),
        (e: Error) => live && setError(e.message),
      )
    void load()
    const timer = setInterval(load, 60_000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [range])

  const awake = usage?.sandboxes.filter((s) => s.state === "running") ?? []
  const paused = usage?.sandboxes.filter((s) => s.state === "paused").length ?? 0
  const names = usage ? machineNames(usage.machines) : new Map<string, string>()
  const history = usage?.history
  const times = history?.points.map((p) => p.t) ?? []

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 px-6 py-10">
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold">Server</h1>
          <p className="text-sm text-muted-foreground">{error ? `Could not read the server: ${error}` : "Updated every minute."}</p>
        </div>

        <section className="flex flex-wrap gap-x-10 gap-y-4">
          <Count label="Sandboxes awake" value={usage ? awake.length : undefined} dot={AWAKE} />
          <Count label="Paused" value={usage ? paused : undefined} />
          <Count label="Machines" value={usage?.machines.length} />
        </section>

        <section className={usage && usage.machines.length > 1 ? "grid gap-3 sm:grid-cols-2" : "grid gap-3"}>
          {usage?.machines.map((m) => <MachineNow key={m.name} machine={m} label={names.get(m.name)!} />)}
        </section>

        <section className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-sm font-medium text-muted-foreground">History</h2>
            <Tabs selectedIndex={range} onSelect={setRange} size="compact">
              {RANGES.map((r, i) => (
                <TabsItem key={r.value} index={i} label={r.label} />
              ))}
            </Tabs>
          </div>
          {history &&
            usage.machines.map((m) => (
              <Card key={m.name} title={names.get(m.name)!} legend={[["CPU", CPU], ["Memory", MEMORY]]}>
                <AreaChart
                  times={times}
                  from={history.from}
                  to={history.to}
                  gap={history.step * 2.5}
                  max={100}
                  ticks={[0, 25, 50, 75, 100]}
                  format={percent}
                  series={[
                    { name: "CPU", color: CPU, values: history.points.map((p) => p.machines[m.name]?.cpu ?? null) },
                    { name: "Memory", color: MEMORY, values: history.points.map((p) => p.machines[m.name]?.memory ?? null) },
                  ]}
                />
              </Card>
            ))}
          {history && (
            <Card title="Sandboxes awake" legend={[["At most, per point", AWAKE]]}>
              <AreaChart
                times={times}
                from={history.from}
                to={history.to}
                gap={history.step * 2.5}
                max={Math.max(2, ...history.points.map((p) => p.awake))}
                ticks={countTicks(Math.max(2, ...history.points.map((p) => p.awake)))}
                format={(v) => String(Math.round(v))}
                series={[{ name: "Awake", color: AWAKE, values: history.points.map((p) => p.awake) }]}
                steps
                height={120}
              />
            </Card>
          )}
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="text-sm font-medium text-muted-foreground">Awake now</h2>
          {usage && awake.length === 0 && <p className="text-sm text-muted-foreground">Every Sandbox is paused.</p>}
          <ul className="flex flex-col">
            {awake.map((s) => (
              <li key={s.name} className="flex items-center justify-between gap-3 border-t py-2 text-sm first:border-t-0">
                {s.thread ? (
                  <button className="min-w-0 truncate text-left hover:underline" onClick={() => openThread(s.thread!.id)}>
                    {s.thread.title}
                  </button>
                ) : (
                  <span className="min-w-0 truncate text-muted-foreground">Not a Thread&apos;s (a repository snapshot build or a proof)</span>
                )}
                <span className="shrink-0 font-mono text-xs text-muted-foreground">{s.name}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  )
}

// "Dorf" for a machine without Sandboxes, "Sandboxes" for one with them, numbered when there are more of a kind.
function machineNames(machines: Machine[]): Map<string, string> {
  const kind = (m: Machine) => (m.sandboxes ? (machines.every((o) => o.sandboxes) ? "Dorf and Sandboxes" : "Sandboxes") : "Dorf")
  const names = new Map<string, string>()
  for (const m of machines) {
    const same = machines.filter((o) => kind(o) === kind(m))
    names.set(m.name, same.length > 1 ? `${kind(m)} ${same.indexOf(m) + 1}` : kind(m))
  }
  return names
}

function countTicks(max: number): number[] {
  const every = Math.max(1, Math.ceil(max / 4))
  const ticks = []
  for (let v = 0; v <= max; v += every) ticks.push(v)
  return ticks
}

function Count({ label, value, dot }: { label: string; value?: number; dot?: string }) {
  return (
    <div className="flex flex-col">
      <span className="flex items-center gap-2 text-3xl font-semibold tabular-nums">
        {value ?? "–"}
        {dot && value ? <span className="size-2 rounded-full" style={{ background: dot }} /> : null}
      </span>
      <span className="text-xs text-muted-foreground">{label}</span>
    </div>
  )
}

function Card({ title, legend, children }: { title: string; legend: [string, string][]; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-card/40 p-4">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium">{title}</span>
        <span className="flex gap-3 text-xs text-muted-foreground">
          {legend.map(([name, color]) => (
            <span key={name} className="flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded-full" style={{ background: color }} />
              {name}
            </span>
          ))}
        </span>
      </div>
      {children}
    </div>
  )
}

function MachineNow({ machine: m, label }: { machine: Machine; label: string }) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card/40 p-4">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium">{label}</span>
        {m.type && <span className="truncate font-mono text-xs text-muted-foreground">{m.type}</span>}
      </div>
      <Meter name="CPU" color={CPU} used={m.cpu.used} total={m.cpu.total} text={(u) => `${cores(u)} of ${cores(m.cpu.total)} vCPU`} />
      <Meter name="Memory" color={MEMORY} used={m.memory.used} total={m.memory.total} text={(u) => `${gb(u)} of ${gb(m.memory.total)} GB`} />
    </div>
  )
}

function Meter({ name, color, used, total, text }: { name: string; color: string; used: number | null; total: number; text: (used: number) => string }) {
  const share = used === null || !total ? undefined : Math.min(100, (used / total) * 100)
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex justify-between gap-3 text-xs">
        <span className="text-muted-foreground">{name}</span>
        <span className="tabular-nums">{used === null ? "not measured" : `${text(used)} · ${percent(share!)}`}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full transition-[width] duration-500 ease-out" style={{ width: `${share ?? 0}%`, background: color }} />
      </div>
    </div>
  )
}
