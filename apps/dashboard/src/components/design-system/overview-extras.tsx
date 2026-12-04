// The Overview tab's cover and extra sections. The cover is an uploaded
// image, or the one aired draws from the system's colours when there's none.
// Sections are extra Markdown pages in the brand book, each its own entry in
// the book's menu after Overview. Both save as soon as they change.

import { workspaceHeader } from '@/lib/api'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { ArrowDownIcon, ArrowUpIcon, ImageUpIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Section } from '@/components/design-system/fields'
import { changeFile, deleteFile, filePath, orderSections, sectionPath, sizeText, uploadFile, type FilesResponse, type StoredFile } from '@/lib/design-files'

/**
 * The automatic cover: the Worker's 1200×630 cover page (<book_url>/cover),
 * drawn at full size in a script-less frame and scaled down to the card. The
 * page is fetched with your session and drawn from srcdoc: a sandboxed frame
 * loading it by src would arrive without the (SameSite=Lax) session cookie,
 * and a private system's book answers "Not found" to that. If the fetch fails
 * the frame tries src, which works while the book is shared.
 */
function AutoCover({ src, stamp }: { src: string; stamp: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0)
  const [doc, setDoc] = useState<string | null>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => setScale(el.clientWidth / 1200))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  useEffect(() => {
    let live = true
    setDoc(null)
    fetch(src, { credentials: 'same-origin', headers: workspaceHeader() })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((text) => { if (live) setDoc(text) })
      .catch(() => { if (live) setDoc('') })
    return () => { live = false }
    // stamp: the system's last save, so a new name or colours draw a new cover (the page is sent no-store).
  }, [src, stamp])
  return (
    <div ref={box} className="pointer-events-none relative aspect-[1200/630] overflow-hidden rounded-xl border border-border bg-tint">
      {scale > 0 && doc !== null && (
        <iframe {...(doc !== '' ? { srcDoc: doc } : { src })} title="Automatic cover" sandbox="" loading="lazy" tabIndex={-1} aria-hidden="true" referrerPolicy="no-referrer"
          className="absolute top-0 left-0 h-[630px] w-[1200px] origin-top-left border-0" style={{ transform: `scale(${scale})` }} />
      )}
    </div>
  )
}

export function CoverCard({ slug, files, reload, autoSrc, autoStamp }: { slug: string; files: FilesResponse | null; reload: () => Promise<void>; autoSrc: string; autoStamp: string }) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const cover = files?.cover ?? null
  const upload = async (f: File) => {
    const ext = (f.name.split('.').pop() ?? '').toLowerCase().replace('jpeg', 'jpg')
    if (!['png', 'jpg', 'webp', 'gif', 'svg'].includes(ext)) { toast.error('The cover is a PNG, JPEG, WebP, GIF or SVG image.'); return }
    setBusy(true)
    const r = await uploadFile(slug, `cover.${ext}`, f, { kind: 'cover' })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    await reload()
    toast.success('Cover saved')
  }
  const remove = async () => {
    if (!cover) return
    setBusy(true)
    const r = await deleteFile(slug, cover.path)
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    await reload()
  }
  return (
    <Section title="Cover" description="The picture above the brand book. Without one, aired draws a cover from your name, colours and type.">
      {cover
        ? <div className="aspect-[1200/630] overflow-hidden rounded-xl border border-border bg-tint"><img src={cover.url} alt="" className="h-full w-full object-cover" /></div>
        : (
          <figure className="m-0 grid gap-1.5">
            <AutoCover src={autoSrc} stamp={autoStamp} />
            <figcaption className="text-xs text-subtle">Made from your name, colours and type</figcaption>
          </figure>
        )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy || files === null} onClick={() => input.current?.click()}><ImageUpIcon />{cover ? 'Replace' : 'Upload a cover'}</Button>
        {cover && <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void remove()}><Trash2Icon />Use the drawn one</Button>}
      </div>
      <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,.svg" className="sr-only" tabIndex={-1} aria-hidden="true"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void upload(f) }} />
    </Section>
  )
}

/** A section's text split into its title (the first # heading) and the rest. */
function splitTitle(text: string): { title: string; body: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const at = lines.findIndex((l) => l.trim() !== '')
  if (at !== -1 && lines[at]!.trim().startsWith('# ')) return { title: lines[at]!.trim().slice(2).replace(/#+\s*$/, '').trim(), body: lines.slice(at + 1).join('\n').replace(/^\n+/, '') }
  return { title: '', body: text }
}

export function SectionsCard({ slug, files, reload }: { slug: string; files: FilesResponse | null; reload: () => Promise<void> }) {
  const sections = (files?.files ?? []).filter((f) => f.kind === 'section')
  const max = files?.limits.sections ?? 24
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)

  const add = async () => {
    const t = title.trim()
    if (t === '') return
    const path = sectionPath(t, sections.map((s) => s.path))
    setBusy(true)
    const r = await uploadFile(slug, path, new Blob([`# ${t}\n\n`], { type: 'text/markdown' }), { kind: 'section' })
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    setTitle('')
    await reload()
    setEditing(r.data.path)
  }
  const move = async (i: number, d: -1 | 1) => {
    const order = sections.map((s) => s.path)
    const [p] = order.splice(i, 1)
    order.splice(i + d, 0, p!)
    setBusy(true)
    const r = await orderSections(slug, order)
    setBusy(false)
    if (!r.ok) { toast.error(r.message); return }
    await reload()
  }
  const remove = async (s: StoredFile) => {
    if (!window.confirm(`Delete the section “${s.title ?? s.path}”? This can't be undone.`)) return
    const r = await deleteFile(slug, s.path)
    if (!r.ok) { toast.error(r.message); return }
    if (editing === s.path) setEditing(null)
    await reload()
  }

  return (
    <Section title="More sections" description={`Extra pages in the brand book, after Overview: logo rules, photography, writing, anything. Markdown; the first # heading is the title in the book's menu. Up to ${max}.`}>
      {sections.length > 0 && (
        <ul className="grid gap-2">
          {sections.map((s, i) => (
            <li key={s.path} className="rounded-xl border border-border">
              <div className="flex flex-wrap items-center gap-2 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{s.title ?? s.path}</p>
                  <p className="truncate font-mono text-[11px] text-subtle">{s.path} · {sizeText(s.size)}</p>
                </div>
                <Button type="button" variant="ghost" size="icon-sm" aria-label="Move up" disabled={busy || i === 0} onClick={() => void move(i, -1)}><ArrowUpIcon /></Button>
                <Button type="button" variant="ghost" size="icon-sm" aria-label="Move down" disabled={busy || i === sections.length - 1} onClick={() => void move(i, 1)}><ArrowDownIcon /></Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(editing === s.path ? null : s.path)}><PencilIcon />{editing === s.path ? 'Close' : 'Edit'}</Button>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete ${s.title ?? s.path}`} onClick={() => void remove(s)}><Trash2Icon /></Button>
              </div>
              {editing === s.path && <SectionEditor key={s.sha256} slug={slug} file={s} taken={sections.map((x) => x.path)} limit={files?.limits.section_bytes ?? 65536} onSaved={async (path) => { await reload(); setEditing(path) }} />}
            </li>
          ))}
        </ul>
      )}
      {sections.length < max && (
        <form className="flex flex-wrap gap-2" onSubmit={(e) => { e.preventDefault(); void add() }}>
          <Input aria-label="New section title" value={title} maxLength={80} placeholder="Logo use" className="w-64" onChange={(e) => setTitle(e.target.value)} />
          <Button type="submit" variant="outline" disabled={busy || title.trim() === '' || files === null}><PlusIcon />Add section</Button>
        </form>
      )}
    </Section>
  )
}

function SectionEditor({ slug, file, taken, limit, onSaved }: { slug: string; file: StoredFile; taken: string[]; limit: number; onSaved: (path: string) => Promise<void> }) {
  const [title, setTitle] = useState(file.title ?? '')
  const [body, setBody] = useState('')
  const [base, setBase] = useState({ title: '', body: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    fetch(filePath(slug, file.path), { credentials: 'same-origin', headers: workspaceHeader() })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(String(r.status)))))
      .then((text) => { if (!live) return; const s = splitTitle(text); setTitle(s.title); setBody(s.body); setBase(s) })
      .catch(() => { if (live) setError('Could not load this section. Close it and try again.') })
    return () => { live = false }
  }, [slug, file.path])
  const text = `# ${title.trim() || 'Untitled'}\n\n${body.replace(/^\n+/, '')}`
  const bytes = new TextEncoder().encode(text).length
  const dirty = title !== base.title || body !== base.body
  const save = async () => {
    setBusy(true)
    setError('')
    const r = await uploadFile(slug, file.path, new Blob([text], { type: 'text/markdown' }), { kind: 'section' })
    if (!r.ok) { setBusy(false); setError(r.message); return }
    // A new title renames the file too, when its name came from the old title.
    let path = file.path
    const wanted = sectionPath(title.trim() || 'section', taken.filter((p) => p !== file.path))
    if (title.trim() !== base.title.trim() && wanted !== file.path) {
      const m = await changeFile(slug, file.path, { path: wanted })
      if (m.ok) path = m.data.path
    }
    setBusy(false)
    setBase({ title, body })
    toast.success('Section saved')
    await onSaved(path)
  }
  return (
    <div className="grid gap-2 border-t border-border p-3">
      <Input aria-label="Section title" value={title} maxLength={120} placeholder="Title" onChange={(e) => setTitle(e.target.value)} className="font-medium" />
      <Textarea aria-label="Section text" value={body} spellCheck onChange={(e) => setBody(e.target.value)} placeholder="Write in Markdown. Raw HTML isn't drawn."
        className="h-[40vh] min-h-56 resize-y field-sizing-fixed font-mono text-[13px] leading-relaxed md:text-[13px]" />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" disabled={busy || !dirty || bytes > limit} onClick={() => void save()}>{busy ? 'Saving…' : 'Save section'}</Button>
        {dirty && !busy && <Button type="button" size="sm" variant="ghost" onClick={() => { setTitle(base.title); setBody(base.body) }}>Discard changes</Button>}
        <span className="ml-auto text-xs text-subtle tabular-nums">{bytes.toLocaleString()} of {limit.toLocaleString()} bytes</span>
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </div>
  )
}
