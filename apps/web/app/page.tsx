"use client"

import { useCallback, useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { InputMessage } from "@/components/ui/input-message"
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar"
import { SidebarInsetTopbar } from "@/components/sidebar-app/inset-topbar"
import { CommandPalette } from "@/components/dorf/command-palette"
import { ThemeSync } from "@/components/dorf/theme-sync"
import { AttentionMark } from "@/components/dorf/attention-mark"
import { useAttention } from "@/lib/attention"
import { Picker } from "@/components/dorf/picker"
import { Elapsed } from "@/components/dorf/elapsed"
import { Starting } from "@/components/dorf/starting"
import { Thinking } from "@/components/dorf/thinking"
import { SubagentList, SubagentView } from "@/components/dorf/subagent-panel"
import { Server } from "@/components/dorf/server"
import { Settings } from "@/components/dorf/settings"
import { ThreadSidebar } from "@/components/dorf/thread-sidebar"
import { Transcript } from "@/components/dorf/transcript"
import { QuoteChips, useQuotes } from "@/components/dorf/quotes"
import { ImageDialog } from "@/components/dorf/image-dialog"
import { useIcons } from "@/lib/icon-context"
import { api, encodeImage, IMAGE_TYPES, lastModel, MAX_IMAGES, Unreachable, type ModelChoice, modelName, newRequest, openThread, type Repo, RETRY_MS, type Thread, useHash, useThread, useThreads } from "@/lib/dorf"

const NO_REPO = "none"
const REPO_KEY = "dorf.repo"
const MODEL_KEY = "dorf.model"
const THINKING_KEY = "dorf.thinking"

const stored = (key: string) => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}
const store = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {}
}
// The level last picked, if the model offers it; else the model's default.
const level = (m: ModelChoice | undefined, wanted: string | null) => (wanted && m?.thinking.includes(wanted) ? wanted : m?.defaultThinking)

export default function Page() {
  const hash = useHash()
  const settings = hash === "settings"
  const server = hash === "server"
  const id = Number(hash) || undefined
  const icons = useIcons()
  const [repos, setRepos] = useState<Repo[]>([])
  const [repo, setRepo] = useState(NO_REPO)
  const [draft, setDraft] = useState("")
  const [images, setImages] = useState<File[]>([])
  // Passages quoted from replies, waiting for the next message.
  const [quotes, setQuotes] = useQuotes(id)
  // Set while the attached images are prepared, before the message leaves.
  const [preparing, setPreparing] = useState(false)
  const [opened, setOpened] = useState<File>()
  const [error, setError] = useState<string>()
  // The first message the page sent, kept to show with its images while the Thread starts.
  const [starting, setStarting] = useState<{ prompt: string; images: File[]; repo?: string; id?: number }>()
  const [request, setRequest] = useState(newRequest)
  const { entries, live, agent, subagents, queued, loadEarlier } = useThread(id)
  const [panel, setPanel] = useState<string>()
  const openSubagent = subagents.find((s) => s.name === panel)
  const [models, setModels] = useState<ModelChoice[]>([])
  const [model, setModel] = useState<string>()
  const [thinking, setThinking] = useState<string>()
  const running = Boolean(live.run)

  // Whether the agent stopped answering, and how many times it came back: each return loads again
  // what the page asked it for when it was away. The streams open again by themselves.
  const [down, setDown] = useState(false)
  const [connection, setConnection] = useState(0)
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- it takes what a catch caught, which can be anything thrown
  const fail = useCallback((e: unknown) => (e instanceof Unreachable ? setDown(true) : setError(e instanceof Error ? e.message : String(e))), [])
  const lost = useCallback((e: Error) => void (e instanceof Unreachable && setDown(true)), [])

  // The list as it changes: a Thread added, archived, deleted, starting work or ending it.
  const threads = useThreads(useCallback(() => setDown(true), []))
  const attention = useAttention(threads, id)
  const thread = threads.find((t) => t.id === id)
  // The first message on its way in: while the page creates the Thread, then until the agent has started it.
  const mine = starting !== undefined && starting.id === id
  const first =
    id === undefined
      ? starting && starting.id === undefined && { ...starting }
      : (thread?.starting || thread?.failure || (mine && !thread)) && {
          prompt: mine ? starting.prompt : (thread?.title ?? ""),
          images: mine ? starting.images : [],
          repo: thread?.repo ?? starting?.repo,
          waiting: thread?.waiting,
          busy: threads.filter((t) => thread?.waiting?.busy.includes(t.id)),
          failure: thread?.failure,
        }
  // Looking at a Thread whose run ended clears its mark; a tab in the background leaves it until it comes back.
  const unseen = Boolean(thread?.attention)
  useEffect(() => {
    if (id === undefined || !unseen) return
    const look = () => void (document.visibilityState === "visible" && api("POST", `/threads/${id}/seen`).catch(lost))
    look()
    document.addEventListener("visibilitychange", look)
    return () => document.removeEventListener("visibilitychange", look)
  }, [id, unseen, lost])
  useEffect(() => {
    if (!down) return
    const timer = setInterval(
      () => void api("GET", "/threads").then(() => (setDown(false), setConnection((n) => n + 1)), () => {}),
      RETRY_MS,
    )
    return () => clearInterval(timer)
  }, [down])
  useEffect(() => {
    api<Repo[]>("GET", "/repos")
      .then((list) => {
        setRepos(list)
        let last: string | null = null
        try {
          last = localStorage.getItem(REPO_KEY)
        } catch {}
        if (last && list.some((r) => r.name === last)) setRepo(last)
      })
      .catch(lost)
  }, [connection, lost])
  useEffect(() => {
    api<ModelChoice[]>("GET", "/models")
      .then((list) => {
        setModels(list)
        const last = stored(MODEL_KEY)
        setModel(list.some((m) => m.ref === last) ? last! : list[0]?.ref)
        setThinking(stored(THINKING_KEY) ?? undefined)
      })
      .catch(lost)
  }, [connection, lost])
  const [shownId, setShownId] = useState(id)
  if (shownId !== id) {
    setShownId(id)
    setError(undefined)
    setPanel(undefined)
  }

  // A file dropped anywhere but the composer would open in the tab, leaving the Thread.
  useEffect(() => {
    const refuse = (e: DragEvent) => {
      if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files")) return
      e.preventDefault()
      if (e.type === "dragover") e.dataTransfer.dropEffect = "none"
    }
    window.addEventListener("dragover", refuse)
    window.addEventListener("drop", refuse)
    return () => {
      window.removeEventListener("dragover", refuse)
      window.removeEventListener("drop", refuse)
    }
  }, [])

  const send = async (value: string, files: File[]) => {
    setError(undefined)
    let encoded: string[] = []
    if (files.length) {
      setPreparing(true)
      try {
        encoded = await Promise.all(files.map(encodeImage))
      } catch (e) {
        setError((e as Error).message)
        return
      } finally {
        setPreparing(false)
      }
    }
    const attached = encoded.length ? { images: encoded } : {}
    const quoting = id !== undefined ? quotes : []
    setDraft("")
    setImages([])
    if (quoting.length) setQuotes([])
    try {
      if (id !== undefined) {
        await api("POST", `/threads/${id}/messages`, { text: value, ...attached, quotes: quoting.length ? quoting : undefined })
        return
      }
      store(REPO_KEY, repo)
      const chosen = repo !== NO_REPO ? repo : undefined
      setStarting({ prompt: value, images: files, repo: chosen })
      const created = await api<Thread>("POST", "/threads", { prompt: value, ...attached, repo: chosen || undefined, model, thinking: newLevels.length ? newLevel : undefined, request })
      setStarting({ prompt: value, images: files, repo: chosen, id: created.id })
      setRequest(newRequest())
      openThread(created.id)
    } catch (e) {
      setStarting(undefined)
      setDraft(value)
      setImages(files)
      if (quoting.length) setQuotes(quoting)
      fail(e)
    }
  }
  const stop = () => id !== undefined && api("POST", `/threads/${id}/abort`).catch(fail)
  // Archive stops the Thread's work and pauses its machine; it stays open here so it can come straight back.
  const archive = (to: "archive" | "unarchive", thread: number) => api("POST", `/threads/${thread}/${to}`).catch(fail)
  const remove = async (thread: number) => {
    await api("DELETE", `/threads/${thread}`).catch(fail)
    if (thread === id) openThread(undefined)
  }

  const newModel = models.find((m) => m.ref === model)
  const newLevels = newModel?.thinking ?? []
  const newLevel = newLevels.length ? level(newModel, thinking ?? null) : undefined
  const threadModel = agent?.model && models.find((m) => m.ref === `${agent.model!.provider}/${agent.model!.modelId}`)
  const answered = lastModel(entries)
  const think = (next: string) => id !== undefined && api("POST", `/threads/${id}/thinking`, { level: next }).catch(fail)

  const attach = (pick: () => void) => (
    <Button variant="ghost" size="icon-compact" aria-label="Attach images" title="Attach images" onClick={pick}>
      <icons.image />
    </Button>
  )
  const controls =
    id === undefined ? (
      <>
        {repos.length > 0 && (
          <Picker
            label="Repository"
            value={repo}
            onChange={setRepo}
            options={[{ value: NO_REPO, label: "No repository" }, ...repos.map((r) => ({ value: r.name, label: r.name }))]}
          />
        )}
        {model && models.length > 1 && (
          <Picker
            label="Model"
            value={model}
            onChange={(v) => (setModel(v), store(MODEL_KEY, v))}
            options={models.map((m) => ({ value: m.ref, label: m.name }))}
          />
        )}
        {newLevel && <Thinking value={newLevel} levels={newLevels} onChange={(v) => (setThinking(v), store(THINKING_KEY, v))} />}
      </>
    ) : (
      <>
        <span className="px-2 text-xs text-muted-foreground">{answered ? modelName(answered) : (threadModel?.name ?? "")}</span>
        {agent && threadModel && threadModel.thinking.length > 0 && (
          <Thinking value={agent.thinkingLevel} levels={threadModel.thinking} onChange={think} />
        )}
      </>
    )

  return (
    <SidebarProvider className="h-dvh">
      <ThreadSidebar threads={threads} attention={attention} current={settings ? "settings" : server ? "server" : id} onUnarchive={(t) => void archive("unarchive", t)} onDelete={(t) => void remove(t)} />
      <CommandPalette threads={threads} />
      <ThemeSync />
      <AttentionMark attention={attention} />
      <SidebarInset className="max-md:!m-0 max-md:!rounded-none">
        <SidebarInsetTopbar>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {settings ? "Settings" : server ? "Server" : thread ? (thread.repo ? `${thread.repo} · ${thread.title}` : thread.title) : id === undefined ? (first ? first.prompt || "Image" : "New Thread") : ""}
          </span>
          {id !== undefined && (
            <>
              <Badge color={thread?.waiting ? "amber" : running || thread?.starting ? "blue" : "gray"} size="compact">
                {thread?.waiting ? (
                  <>
                    waiting for a machine · <Elapsed since={thread.waiting.since} />
                  </>
                ) : thread?.starting ? "starting" : running ? "working" : "idle"}
              </Badge>
              {thread?.archived ? (
                <Button variant="ghost" size="icon-compact" aria-label="Unarchive Thread" title="Unarchive" onClick={() => void archive("unarchive", id)}>
                  <icons.unarchive />
                </Button>
              ) : (
                <Button variant="ghost" size="icon-compact" aria-label="Archive Thread" title="Archive" onClick={() => void archive("archive", id)}>
                  <icons.archive />
                </Button>
              )}
            </>
          )}
        </SidebarInsetTopbar>

        <div className="relative flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {settings ? (
          <Settings />
        ) : server ? (
          <Server />
        ) : first ? (
          <Starting {...first} />
        ) : id === undefined ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
            <h1 className="text-2xl font-semibold">What should Dorf do?</h1>
            <p className="text-sm text-muted-foreground">Each Thread runs in a Linux machine of its own.</p>
          </div>
        ) : openSubagent ? (
          <SubagentView thread={id} subagent={openSubagent} models={models} onBack={() => setPanel(undefined)} />
        ) : (
          <Transcript entries={entries} live={live} queued={queued} onSubagent={setPanel} loadEarlier={loadEarlier} onQuote={(q) => setQuotes([...quotes, q])} />
        )}
        {id !== undefined && !first && <SubagentList subagents={subagents} open={panel} onOpen={setPanel} />}

        {/* A subagent's view is read-only: messages go to the Thread, so the composer waits there. */}
        <div hidden={Boolean(openSubagent) || settings || server} className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {down ? (
            <output className="block px-2 pb-2 text-xs text-red-600 dark:text-red-400">The agent is unreachable. Trying again every few seconds…</output>
          ) : (
            error && <p className="px-2 pb-2 text-xs text-red-600 dark:text-red-400">{error}</p>
          )}
          <InputMessage
            value={draft}
            onValueChange={setDraft}
            onSend={(value, files) => void send(value, files)}
            files={images}
            onFilesChange={(files) => (setImages(files), setError(undefined))}
            accept={IMAGE_TYPES}
            maxFiles={MAX_IMAGES}
            onFilesRejected={(files) =>
              setError(`Not attached: ${files.map((f) => f.name).join(", ")}. A message takes up to ${MAX_IMAGES} PNG, JPEG, GIF or WebP images.`)
            }
            sending={preparing}
            header={id !== undefined && <QuoteChips quotes={quotes} onChange={setQuotes} disabled={preparing} />}
            sendable={id !== undefined && quotes.length > 0}
            onFileOpen={setOpened}
            placeholder={id === undefined ? "Describe a coding task" : "Ask or tell Dorf anything"}
            status={running ? "streaming" : "idle"}
            onStop={stop}
            leftSlot={({ openFilePicker }) => (
              <>
                {attach(() => openFilePicker())}
                {controls}
              </>
            )}
            className="bg-surface-3 shadow-surface-3"
            minRows={id === undefined ? 3 : 1}
            maxRows={6}
            textareaProps={{ className: "max-h-[30dvh]" }}
          />
        </div>
        </div>
        </div>
        <ImageDialog image={opened} onClose={() => setOpened(undefined)} />
      </SidebarInset>
    </SidebarProvider>
  )
}
