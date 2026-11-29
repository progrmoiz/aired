// Small pieces the Sources view's form is built from: a labelled field, a
// native select styled like Input, and the rows a test brings back.
import type { ReactNode } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'

export function Field({ id, label, hint, optional, children, className }: {
  id: string; label: string; hint?: ReactNode; optional?: boolean; children: ReactNode; className?: string
}) {
  return (
    <div className={cn('grid min-w-0 gap-1.5', className)}>
      <label htmlFor={id} className="text-sm font-medium">
        {label}{optional && <span className="font-normal text-subtle"> · optional</span>}
      </label>
      {children}
      {hint && <p className="text-xs text-subtle">{hint}</p>}
    </div>
  )
}

export function NativeSelect({ className, children, ...props }: React.ComponentProps<'select'>) {
  return (
    <span className={cn('relative inline-flex min-w-0', className)}>
      <select
        {...props}
        className="h-8 w-full min-w-0 appearance-none rounded-lg border border-input bg-transparent py-1 pr-8 pl-2.5 text-base transition-colors outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 md:text-sm dark:bg-input/30 [&>option]:bg-popover [&>option]:text-popover-foreground"
      >
        {children}
      </select>
      <ChevronDownIcon className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
    </span>
  )
}

const MAX_COLUMNS = 8

function cell(v: unknown): string {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  return JSON.stringify(v)
}

/** The first rows of a dataset, one column per field, cut at eight columns. */
export function RowsTable({ columns, rows }: { columns: string[]; rows: Record<string, unknown>[] }) {
  const shown = columns.slice(0, MAX_COLUMNS)
  const hidden = columns.length - shown.length
  if (rows.length === 0) return <p className="px-4 py-3 text-sm text-muted-foreground">No rows came back.</p>
  return (
    <div className="max-h-80 overflow-y-auto">
      <Table>
        <TableHeader>
          <TableRow className="bg-tint/60 hover:bg-tint/60">
            {shown.map((c) => <TableHead key={c} className="text-xs font-medium text-subtle first:pl-4">{c}</TableHead>)}
            {hidden > 0 && <TableHead className="pr-4 text-xs font-medium text-subtle" title={columns.slice(MAX_COLUMNS).join(', ')}>+{hidden} more</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r, i) => (
            <TableRow key={i}>
              {shown.map((c) => {
                const v = r[c]
                const text = cell(v)
                return <TableCell key={c} className={cn('max-w-56 truncate text-[13px] first:pl-4', typeof v === 'number' && 'tabular-nums')} title={text}>{text}</TableCell>
              })}
              {hidden > 0 && <TableCell className="pr-4" />}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}
