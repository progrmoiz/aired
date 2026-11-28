// The one-time "How do you make pages?" step. App opens it on a new account's
// first visit (no pages, never answered) and from the account menu and the AI
// tools page any time after. Each answer goes straight to its next step:
//   chat   → add the connector (Add to Claude, or the steps on /connect)
//   agent  → the setup prompt (apps/web/setup.txt) and that tool's commands
//   paste  → the publish box's paste dialog (PublishZone listens for PASTE_EVENT)
// The answer is saved (PUT /api/me/onboarding) as soon as it's picked, so
// closing the window afterwards doesn't bring it back.
import { useEffect, useState } from 'react'
import { ArrowLeftIcon, ClipboardPasteIcon, ExternalLinkIcon, MessageSquareIcon, TerminalIcon } from 'lucide-react'
import { Button, buttonVariants } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ClaudeMark, CursorMark } from '@/components/brand'
import { CopyButton, CopyRow } from '@/components/common'
import { CONNECTOR } from '@/views/connect-view'
import { type OnboardingChoice, mutate } from '@/lib/api'
import { cn } from '@/lib/utils'

/** PublishZone opens its paste dialog when this fires. */
export const PASTE_EVENT = 'aired:paste-html'

const ADD_TO_CLAUDE = 'https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=aired&connectorUrl=' + encodeURIComponent(CONNECTOR)
const SETUP_URL = 'https://aired.sh/setup.txt'
// If /setup.txt can't be fetched, a prompt that points the agent at it.
const FALLBACK_PROMPT = `Read ${SETUP_URL} and follow it to set up aired for me, so you can publish web pages as links.`

const AGENTS = [
  { key: 'claude-code', name: 'Claude Code', icon: <ClaudeMark className="size-4" />, where: 'Paste it into Claude Code.' },
  { key: 'cursor', name: 'Cursor', icon: <CursorMark className="size-4" />, where: 'Paste it into Cursor’s agent chat.' },
  { key: 'codex', name: 'Codex', icon: <TerminalIcon className="size-4" />, where: 'Paste it into Codex.' },
  { key: 'github-copilot', name: 'VS Code', icon: <TerminalIcon className="size-4" />, where: 'Paste it into Copilot’s agent mode in VS Code.' },
] as const

type Step = 'ask' | 'chat' | 'agent'

// The footer band reaches the dialog's edges (its padding is p-5, sm:p-6).
const FOOTER = '-mx-5 -mb-5 rounded-b-2xl px-5 sm:-mx-6 sm:-mb-6 sm:px-6'

export function Onboarding({ open, onOpenChange, current, onSaved }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The saved answer: null when never asked. */
  current: OnboardingChoice | null
  onSaved: (choice: OnboardingChoice) => void
}) {
  const [step, setStep] = useState<Step>('ask')
  useEffect(() => { if (open) setStep('ask') }, [open])

  const save = (choice: OnboardingChoice) => {
    onSaved(choice)
    // Best effort: if it doesn't save, the question comes back next visit.
    void mutate('PUT', '/api/me/onboarding', { choice }).catch(() => {})
  }

  const pick = (choice: 'chat' | 'agent' | 'paste') => {
    save(choice)
    if (choice === 'paste') {
      onOpenChange(false)
      if (location.hash && location.hash !== '#pages') location.hash = '#pages'
      // After the pages view (and its publish box) is on screen.
      setTimeout(() => window.dispatchEvent(new Event(PASTE_EVENT)), 50)
      return
    }
    setStep(choice)
  }

  const change = (o: boolean) => {
    // Closed without an answer the first time: don't ask again.
    if (!o && current === null) save('skip')
    onOpenChange(o)
  }

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-[minmax(0,1fr)] gap-5 overflow-y-auto rounded-2xl p-5 shadow-pop sm:max-w-[600px] sm:p-6">
        {step === 'ask' && <Ask current={current} onPick={pick} onSkip={() => change(false)} />}
        {step === 'chat' && <Chat onBack={() => setStep('ask')} onDone={() => change(false)} />}
        {step === 'agent' && <Agent onBack={() => setStep('ask')} onDone={() => change(false)} />}
      </DialogContent>
    </Dialog>
  )
}

function Ask({ current, onPick, onSkip }: { current: OnboardingChoice | null; onPick: (c: 'chat' | 'agent' | 'paste') => void; onSkip: () => void }) {
  const choices = [
    { key: 'chat', icon: MessageSquareIcon, title: 'In a chat app', sub: 'Claude, ChatGPT, Gemini and others' },
    { key: 'agent', icon: TerminalIcon, title: 'With a coding agent', sub: 'Claude Code, Cursor, Codex or VS Code' },
    { key: 'paste', icon: ClipboardPasteIcon, title: 'I’ll paste the HTML myself', sub: 'Or drop the .html file your AI made' },
  ] as const
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="text-lg font-medium tracking-tight">How do you make your pages?</DialogTitle>
        <DialogDescription>Pick one and we’ll show you the quickest way to get them online. You can come back to this from the account menu.</DialogDescription>
      </DialogHeader>
      <div className="grid gap-2.5" role="list">
        {choices.map(({ key, icon: Icon, title, sub }) => (
          <button key={key} type="button" role="listitem" onClick={() => onPick(key)}
            className={cn('flex w-full items-center gap-3.5 rounded-xl border border-input bg-background px-4 py-3.5 text-left transition-colors hover:border-hairline-strong hover:bg-tint focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none', current === key && 'border-hairline-strong bg-tint')}>
            <span className="grid size-10 shrink-0 place-items-center rounded-lg border border-input bg-background text-foreground"><Icon className="size-[18px]" /></span>
            <span className="grid min-w-0">
              <span className="text-[15px] font-medium text-foreground">{title}</span>
              <span className="text-[13px] text-subtle">{sub}</span>
            </span>
          </button>
        ))}
      </div>
      <DialogFooter className={FOOTER}>
        <Button variant="ghost" onClick={onSkip}>Skip for now</Button>
      </DialogFooter>
    </>
  )
}

function Chat({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="text-lg font-medium tracking-tight">Add aired to your chat app</DialogTitle>
        <DialogDescription>Do this once. After that, ask your chat app: “Publish this as a link.” The page lands here, in your account.</DialogDescription>
      </DialogHeader>

      <section className="grid gap-3 rounded-xl border border-input bg-background p-4">
        <div className="flex items-center gap-2.5"><ClaudeMark className="size-4" /><h3 className="text-[15px] font-medium">Claude</h3></div>
        <ol className="grid list-decimal gap-1.5 pl-5 text-sm text-muted-foreground">
          <li>Click <b className="font-medium text-foreground">Add to Claude</b>. Claude opens with aired filled in. Click <b className="font-medium text-foreground">Add</b>.</li>
          <li>Sign in to aired when it asks, then click <b className="font-medium text-foreground">Allow</b>.</li>
        </ol>
        <a href={ADD_TO_CLAUDE} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants(), 'w-fit')}><ClaudeMark />Add to Claude</a>
      </section>

      <section className="grid gap-3 rounded-xl border border-input bg-background p-4">
        <h3 className="text-[15px] font-medium">ChatGPT, Gemini, Perplexity and others</h3>
        <p className="text-sm text-muted-foreground">Paste this address where the app lets you add a connector (sometimes called a custom app or MCP server).</p>
        <CopyRow text={CONNECTOR} label="Copy aired’s connector address" />
        <a href="/connect" target="_blank" rel="noopener" className="inline-flex w-fit items-center gap-1.5 text-[13px] text-subtle hover:text-foreground">Step by step for each app<ExternalLinkIcon className="size-3.5" /></a>
      </section>

      <DialogFooter className={cn(FOOTER, 'sm:justify-between')}>
        <Button variant="ghost" onClick={onBack}><ArrowLeftIcon />Back</Button>
        <Button onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  )
}

function Agent({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const [tool, setTool] = useState<(typeof AGENTS)[number]['key']>('claude-code')
  const [prompt, setPrompt] = useState('')
  useEffect(() => {
    let live = true
    fetch('/setup.txt', { credentials: 'omit' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((t) => { if (live) setPrompt(t.trim()) })
      .catch(() => { if (live) setPrompt(FALLBACK_PROMPT) })
    return () => { live = false }
  }, [])
  const agent = AGENTS.find((a) => a.key === tool)!

  return (
    <>
      <DialogHeader className="pr-8">
        <DialogTitle className="text-lg font-medium tracking-tight">Set up your coding agent</DialogTitle>
        <DialogDescription>Your agent installs aired, signs you in and publishes a test page. You only click Approve once.</DialogDescription>
      </DialogHeader>

      <Tabs value={tool} onValueChange={(v) => setTool(v as typeof tool)} className="gap-0">
        <div className="overflow-x-auto border-b border-border [scrollbar-width:none]">
          <TabsList variant="line" className="h-auto gap-1 bg-transparent p-0">
            {AGENTS.map((a) => <TabsTrigger key={a.key} value={a.key} className="h-9 flex-none gap-2 px-2.5 text-[14px]">{a.icon}{a.name}</TabsTrigger>)}
          </TabsList>
        </div>
      </Tabs>

      <section className="grid min-w-0 gap-2.5">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-[15px] font-medium">Copy this prompt</h3>
          <CopyButton text={prompt} label="Copy prompt" ariaLabel="Copy the setup prompt" variant="secondary" />
        </div>
        <p className="text-sm text-muted-foreground">{agent.where} It tells you when to click.</p>
        <pre aria-label="The setup prompt" tabIndex={0} aria-busy={prompt === ''}
          className="max-h-48 overflow-y-auto rounded-xl border border-input bg-background p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-muted-foreground">{prompt || 'Loading…'}</pre>
        <p className="text-xs text-subtle">Share it with anyone: <a href="/setup.txt" target="_blank" rel="noopener" className="font-mono text-foreground underline decoration-input underline-offset-4">aired.sh/setup.txt</a></p>
      </section>

      <section className="grid min-w-0 gap-2.5">
        <h3 className="text-[15px] font-medium">Or run it yourself in a terminal</h3>
        <CopyRow text={`npx skills add progrmoiz/aired -g -a ${agent.key}`} label={`Copy the install command for ${agent.name}`} />
        <CopyRow text="npx aired@latest login" label="Copy the sign-in command" />
        <p className="text-xs text-subtle">The first teaches {agent.name} to publish. The second signs this computer in to your account. <a href="/docs#install" target="_blank" rel="noopener" className="underline decoration-input underline-offset-4 hover:text-foreground">Other ways to set it up</a></p>
      </section>

      <DialogFooter className={cn(FOOTER, 'sm:justify-between')}>
        <Button variant="ghost" onClick={onBack}><ArrowLeftIcon />Back</Button>
        <Button onClick={onDone}>Done</Button>
      </DialogFooter>
    </>
  )
}
