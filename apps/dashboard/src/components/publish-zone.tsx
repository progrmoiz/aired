// The working publish area for the dashboard: drop or choose an .html file,
// or paste code, pick how long it lasts and an optional PIN, then publish
// with the same POST /api/publish the homepage uses. A folder or .zip is a
// multi-file site (lib/site-upload.ts), sent to POST /api/sites. Signed in,
// the page lands in this account.
import { useEffect, useRef, useState, type DragEvent } from 'react'
import { toast } from 'sonner'
import { BellIcon, CheckIcon, ExternalLinkIcon, FileCodeIcon, FolderIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { DropZone } from '@/components/drop-zone'
import { CopyButton } from '@/components/common'
import { UpgradePrompt, usePromptVisible } from '@/components/upgrade-prompt'
import { promptEvent } from '@/hooks/use-upgrade-prompts'
import { PASTE_EVENT } from '@/components/onboarding'
import { TEMPLATE_EVENT, type TemplateEventDetail } from '@/components/template-gallery'
import { copyText, mutate, readJson, workspaceHeader } from '@/lib/api'
import { sizeWords } from '@/lib/format'
import { isZipFile, sendSite, siteError, siteFromDrop, siteFromFolderInput, type SiteUpload } from '@/lib/site-upload'

const LASTS = [
  { label: 'Never', body: { permanent: true } },
  { label: '30 days', body: { ttl: 2592000 } },
  { label: '7 days', body: { ttl: 604800 } },
  { label: '1 day', body: { ttl: 86400 } },
  { label: '1 hour', body: { ttl: 3600 } },
] as const

const isHtmlFile = (f: File) => /\.html?$/i.test(f.name) || f.type === 'text/html'
const isPdfFile = (f: File) => /\.pdf$/i.test(f.name) || f.type === 'application/pdf'
const needsPdfExport = (f: File) => /\.(pptx?|key|odp|docx?|pages)$/i.test(f.name)

export function PublishZone({ size = 'compact', title, description, project = null, onPublished }: {
  size?: 'compact' | 'hero'; title: string; description: string
  /** The project open on the dashboard: what's published here goes into it. */
  project?: string | null
  onPublished: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const [site, setSite] = useState<SiteUpload | null>(null)
  const [dragging, setDragging] = useState(false)
  const [open, setOpen] = useState(false)
  const [html, setHtml] = useState('')
  const [file, setFile] = useState<{ name: string; size: number } | null>(null)
  /** A PDF to upload as a document page (POST /api/documents) instead of HTML. */
  const [pdf, setPdf] = useState<File | null>(null)
  const [download, setDownload] = useState(false)
  const [lasts, setLasts] = useState<string>('Never')
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Which Free page limit the error is (its "See Pro" click is counted for that place).
  const [limitPlace, setLimitPlace] = useState<'live_pages' | 'protected_pages' | null>(null)
  const [needsPro, setNeedsPro] = useState(false)
  /** The page just published: the dialog shows its link, the open alert and (Free) the Pro prompt. */
  const [done, setDone] = useState<{ id: string; url: string } | null>(null)

  const start = (code: string, from: { name: string; size: number } | null, asSite: SiteUpload | null = null) => {
    setSite(asSite); setHtml(code); setFile(from); setPdf(null); setDownload(false); setPin(''); setError(''); setNeedsPro(false); setLasts('Never'); setDone(null); setOpen(true)
  }

  // The first-run step's "I'll paste the HTML myself" opens the paste dialog.
  useEffect(() => {
    const paste = () => start('', null)
    window.addEventListener(PASTE_EVENT, paste)
    return () => window.removeEventListener(PASTE_EVENT, paste)
  }, [])

  // "Start from a template" (TemplateGallery): the starter's HTML, ready to edit and publish.
  useEffect(() => {
    const use = (e: Event) => {
      const d = (e as CustomEvent<TemplateEventDetail>).detail
      if (d && typeof d.html === 'string') start(d.html, { name: d.name, size: new Blob([d.html]).size })
    }
    window.addEventListener(TEMPLATE_EVENT, use)
    return () => window.removeEventListener(TEMPLATE_EVENT, use)
  }, [])

  const close = (o: boolean) => {
    setOpen(o)
    if (!o && done) { setDone(null); onPublished() }
  }
  // Leaving from the panel (Get Pro, Page settings) unmounts it without closing: refresh then.
  const pending = useRef<(() => void) | null>(null)
  pending.current = done ? onPublished : null
  useEffect(() => () => { pending.current?.() }, [])

  const takeFile = async (f: File | undefined) => {
    if (!f) return
    if (needsPdfExport(f)) { toast.error('Export it as a PDF first (File › Export in PowerPoint, Keynote or Google Slides), then drop the PDF here.'); return }
    if (isPdfFile(f)) { start('', { name: f.name, size: f.size }); setPdf(f); return }
    if (isZipFile(f)) { start('', null, { name: f.name, files: 0, bytes: f.size, zip: f }); return }
    if (!isHtmlFile(f)) { toast.error('That isn’t an .html or .pdf file, a .zip or a folder. Choose the page your AI made, or paste its code.'); return }
    start(await f.text(), { name: f.name, size: f.size })
  }

  const takeSite = async (get: () => Promise<SiteUpload | { file: File } | null>) => {
    try {
      const got = await get()
      if (got === null) return
      if ('file' in got) { await takeFile(got.file); return }
      start('', null, got)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not read that folder.')
    }
  }

  const drop = {
    onDragOver: (e: DragEvent) => { e.preventDefault(); setDragging(true) },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false) },
    // A folder or .zip becomes a multi-file site; an .html file a page.
    onDrop: (e: DragEvent) => { e.preventDefault(); setDragging(false); const dt = e.dataTransfer; void takeSite(() => siteFromDrop(dt)) },
  }

  /** A PDF as a document page: multipart, with the same expiry and PIN choices. */
  const publishPdf = async (f: File) => {
    const choice = LASTS.find((l) => l.label === lasts) ?? LASTS[0]
    const form = new FormData()
    form.append('file', f, f.name)
    form.append('name', f.name)
    if ('permanent' in choice.body) form.append('permanent', 'true')
    else form.append('ttl', String(choice.body.ttl))
    if (pin) form.append('pin', pin)
    if (download) form.append('allow_download', 'true')
    if (project) form.append('project', project)
    return fetch('/api/documents', { method: 'POST', body: form, credentials: 'same-origin', headers: { 'X-Aired-Request': '1', ...workspaceHeader() } })
  }

  const publish = async () => {
    if (pdf) {
      setBusy(true); setError(''); setNeedsPro(false)
      try {
        const res = await publishPdf(pdf)
        const data = await readJson(res)
        if (!res.ok) {
          if (data.code === 'plan_limit') {
            setNeedsPro(true)
            setError(typeof data.error === 'string' ? data.error : 'This PDF is bigger than the Free plan allows.')
            return
          }
          setError(typeof data.error === 'string' ? data.error : `Could not upload (error ${res.status}).`)
          return
        }
        if (typeof data.id === 'string' && typeof data.url === 'string') setDone({ id: data.id, url: data.url })
      } catch {
        setError('Could not reach aired. Check your connection and try again.')
      } finally {
        setBusy(false)
      }
      return
    }
    if (!site && !html.trim()) { setError('Paste the page’s HTML first.'); return }
    setBusy(true); setError(''); setNeedsPro(false)
    try {
      const choice = LASTS.find((l) => l.label === lasts) ?? LASTS[0]
      const res = site
        ? await sendSite(site, { ...choice.body, ...(pin ? { pin } : {}), ...(project ? { project } : {}) })
        : await mutate('POST', '/api/publish', { html, ...choice.body, ...(pin ? { pin } : {}), ...(project ? { project } : {}) })
      const data = await readJson(res)
      if (!res.ok && site) {
        const problem = siteError(data, res.status)
        setNeedsPro(problem.needsPro)
        setError(problem.message)
        return
      }
      if (!res.ok) {
        if (data.code === 'plan_limit') {
          setNeedsPro(true)
          // The Free plan's page limits (25 that never expire, 3 with a PIN): the API's message says what to do.
          const pageLimit = data.limit === 'live_pages' || data.limit === 'protected_pages'
          setLimitPlace(pageLimit ? (data.limit as 'live_pages' | 'protected_pages') : null)
          setError(pageLimit && typeof data.error === 'string'
            ? data.limit === 'live_pages' ? `${data.error} Choose how long it lasts above to publish it now.` : data.error
            : data.limit === 'publish_rate'
            ? 'You’ve published a lot in a short time, more than the Free plan allows. Try again later, or get Pro for a higher limit.'
            : 'This page is bigger than the Free plan allows. Pro takes pages up to 10 MB.')
          return
        }
        setError(typeof data.error === 'string' ? data.error : `Could not publish (error ${res.status}).`)
        return
      }
      const url = typeof data.url === 'string' ? data.url : ''
      const id = typeof data.id === 'string' ? data.id : ''
      if (id && url) {
        // The list refreshes when this panel closes: on a first publish the
        // empty state (and this component) gives way to the list.
        setDone({ id, url })
      } else {
        setOpen(false)
        onPublished()
        toast.success('Published', {
          description: url,
          action: url ? { label: 'Copy link', onClick: () => { void copyText(url); toast.success('Link copied') } } : undefined,
        })
      }
    } catch {
      setError('Could not reach aired. Check your connection and try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <DropZone size={size} title={title} description={description} dragging={dragging} drop={drop} aiHref="#connect"
        onChoose={() => input.current?.click()} onChooseFolder={() => folderInput.current?.click()} onPaste={() => start('', null)} />
      <input ref={input} type="file" accept=".html,.htm,text/html,.pdf,application/pdf,.zip,application/zip" className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={(e) => { void takeFile(e.target.files?.[0]); e.target.value = '' }} />
      <input ref={folderInput} type="file" className="sr-only" tabIndex={-1} aria-hidden="true"
        {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
        onChange={(e) => { const list = e.target.files; if (list) void takeSite(() => siteFromFolderInput(list)); e.target.value = '' }} />

      <Dialog open={open} onOpenChange={(o) => { if (!busy) close(o) }}>
        <DialogContent className="gap-5 rounded-2xl p-6 shadow-pop sm:max-w-[560px]">
          {done ? <Published page={done} onClose={() => close(false)} /> : <>
          <DialogHeader>
            <DialogTitle className="text-lg font-medium tracking-tight">{pdf ? 'Publish a PDF' : site ? 'Publish a site' : 'Publish a page'}</DialogTitle>
            <DialogDescription>{pdf ? 'It opens page by page on any phone or laptop, and you see which pages each person read.' : site ? 'Every file under one link: it opens index.html, and its pages, styles and images load beside it.' : 'You get a link anyone can open, on any phone or laptop.'}</DialogDescription>
          </DialogHeader>

          {site ? (
            <div className="flex items-center gap-3 rounded-xl border border-hairline bg-tint px-3 py-2.5">
              <FolderIcon className="size-5 text-muted-foreground" />
              <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{site.name}</span><span className="text-xs text-subtle">{site.files > 0 ? `${site.files} file${site.files === 1 ? '' : 's'}, ` : ''}{sizeWords(site.bytes)}</span></span>
            </div>
          ) : file ? (
            <div className="flex items-center gap-3 rounded-xl border border-hairline bg-tint px-3 py-2.5">
              <FileCodeIcon className="size-5 text-muted-foreground" />
              <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{file.name}</span><span className="text-xs text-subtle">{sizeWords(file.size)}</span></span>
              {!pdf && <Button variant="ghost" size="sm" onClick={() => setFile(null)}>Edit the code</Button>}
            </div>
          ) : (
            <div className="grid gap-1.5">
              <Label htmlFor="publish-html">HTML</Label>
              <Textarea id="publish-html" value={html} onChange={(e) => setHtml(e.target.value)} placeholder="<!doctype html>…" spellCheck={false}
                className="max-h-64 min-h-36 rounded-xl font-mono text-xs" autoFocus />
            </div>
          )}

          <div className="grid gap-1.5">
            <span className="text-sm font-medium" id="publish-lasts">How long it lasts</span>
            <ToggleGroup aria-labelledby="publish-lasts" variant="segment" spacing={1} value={[lasts]} onValueChange={(v) => v[0] && setLasts(v[0] as string)} className="w-full rounded-xl bg-tint p-1">
              {LASTS.map((l) => <ToggleGroupItem key={l.label} value={l.label}>{l.label}</ToggleGroupItem>)}
            </ToggleGroup>
          </div>

          <div className="grid gap-1.5">
            <Label htmlFor="publish-pin">PIN <span className="font-normal text-subtle">(optional)</span></Label>
            <Input id="publish-pin" inputMode="numeric" autoComplete="off" maxLength={20} value={pin} onChange={(e) => setPin(e.target.value.trim())} placeholder="No PIN" className="max-w-48" />
            <p className="text-xs text-subtle">People need it to open the page. Send it separately from the link.</p>
          </div>

          {pdf && (
            <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-hairline px-3 py-2.5">
              <input type="checkbox" className="mt-0.5 size-4 accent-foreground" checked={download} onChange={(e) => setDownload(e.target.checked)} />
              <span className="min-w-0">
                <span className="block text-sm font-medium">Let people download the PDF</span>
                <span className="block text-xs text-subtle">Off: they can read it on the page but there’s no Download button.</span>
              </span>
            </label>
          )}

          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}{needsPro && <> <a href="#billing" onClick={() => { if (limitPlace !== null) promptEvent(limitPlace, 'clicked'); setOpen(false) }} className="font-medium text-foreground underline underline-offset-4">See Pro</a></>}
            </p>
          )}

          <DialogFooter className="-mx-6 -mb-6 rounded-b-2xl border-t border-hairline bg-tint px-6 py-4">
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            <Button onClick={publish} disabled={busy} aria-busy={busy || undefined}>{busy ? 'Publishing…' : 'Publish'}</Button>
          </DialogFooter>
          </>}
        </DialogContent>
      </Dialog>
    </>
  )
}

/**
 * After publishing: the link, a one-click "email me when it's opened" (free on
 * every plan; off until you turn it on), and for a Free account, once a day,
 * what Pro adds to that.
 */
function Published({ page, onClose }: { page: { id: string; url: string }; onClose: () => void }) {
  const [alertOn, setAlertOn] = useState(false)
  const [saving, setSaving] = useState(false)
  const { visible, hide, prompts } = usePromptVisible('publish')

  const toggleAlert = async () => {
    const next = !alertOn
    setSaving(true)
    try {
      const res = await mutate('PUT', `/api/pages/${encodeURIComponent(page.id)}/alerts`, { mode: next ? 'first' : 'off' })
      if (!res.ok) throw new Error(String(res.status))
      setAlertOn(next)
      if (next) promptEvent('publish', 'alert_on')
      toast.success(next ? 'We’ll email you the first time someone opens it' : 'Open alert is off')
    } catch {
      toast.error('Could not change the open alert. Try again.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2 text-lg font-medium tracking-tight"><CheckIcon className="size-5 text-ok" />Published</DialogTitle>
        <DialogDescription>Anyone with the link can open it, on any phone or laptop.</DialogDescription>
      </DialogHeader>

      <div className="flex items-center gap-2 rounded-xl border border-hairline bg-tint py-1.5 pr-1.5 pl-3">
        <code className="min-w-0 flex-1 truncate font-mono text-[13px]">{page.url}</code>
        <CopyButton text={page.url} label="Copy link" />
        <Button variant="ghost" size="sm" render={<a href={page.url} target="_blank" rel="noopener" />}><ExternalLinkIcon />Open</Button>
      </div>

      <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-hairline px-3 py-2.5">
        <input type="checkbox" className="mt-0.5 size-4 accent-foreground" checked={alertOn} disabled={saving} onChange={() => { void toggleAlert() }} />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 text-sm font-medium"><BellIcon className="size-3.5 text-muted-foreground" />Email me when it’s opened</span>
          <span className="block text-xs text-subtle">Free. One email the first time someone opens it, to your account’s address.</span>
        </span>
      </label>

      {visible && prompts && (
        <UpgradePrompt place="publish" prompts={prompts} title="Want to know when they open it?" onDismiss={hide}>
          Turn on email alerts (free). See who opened it, for how long and which slides: Pro.
        </UpgradePrompt>
      )}

      <DialogFooter className="-mx-6 -mb-6 rounded-b-2xl border-t border-hairline bg-tint px-6 py-4">
        <Button variant="outline" render={<a href={`#page/${encodeURIComponent(page.id)}`} onClick={onClose} />}>Page settings</Button>
        <Button onClick={onClose}>Done</Button>
      </DialogFooter>
    </>
  )
}
