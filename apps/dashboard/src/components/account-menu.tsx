// The avatar and its menu, top to bottom: who you are, your plan, your
// account, making pages, help, the theme, and sign out (here or everywhere).
// Used by the real dashboard and the mockups (which pass no handlers: items
// that need one stay out).
import { useState } from 'react'
import {
  BellIcon, BookOpenIcon, CompassIcon, CreditCardIcon, ExternalLinkIcon, KeyRoundIcon, LogOutIcon, MessageSquareIcon, MonitorIcon,
  MonitorSmartphoneIcon, MoonIcon, PaletteIcon, PlugIcon, SparklesIcon, SunIcon, UserIcon,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Menu as MenuPrimitive } from '@base-ui/react/menu'
import { FeedbackDialog, type FeedbackKind } from '@/components/feedback-dialog'
import type { ThemePref } from '@/lib/theme'
import { cn } from '@/lib/utils'

export const DOCS_URL = 'https://aired.sh/docs'
export const RELEASES_URL = 'https://github.com/progrmoiz/aired/releases'

/** The signed-in person's round initial, in the token avatar gradient. */
export function UserBadge({ initial, className }: { initial: string; className?: string }) {
  return <span aria-hidden="true" className={cn('grid size-9 shrink-0 place-items-center rounded-full bg-gradient-to-br from-(--aired-avatar-from) to-(--aired-avatar-to) text-sm font-medium text-(--aired-avatar-text)', className)}>{initial}</span>
}

const THEMES: { value: ThemePref; label: string; icon: React.ReactNode }[] = [
  { value: 'system', label: 'System', icon: <MonitorIcon /> },
  { value: 'midnight', label: 'Midnight', icon: <MoonIcon /> },
  { value: 'daylight', label: 'Daylight', icon: <SunIcon /> },
]

const groupLabel = 'px-2 pt-1.5 pb-1 text-xs font-normal text-subtle'

export function AccountMenu({ name, email, plan, isPro, canUpgrade, initial, defaultOpen, theme, onTheme, onSignOut, onSignOutEverywhere, onSetup, onSendFeedback }: {
  name: string
  /** The signed-in email, shown under the name. */
  email?: string | null
  /** The plan tag, as shown: "Free plan", "Pro", "Team". Empty while it loads. */
  plan: string
  /** Pro: the plan row offers "Manage". Left out (mockups): no button. */
  isPro?: boolean
  /** Free with paid plans open: the plan row offers "Upgrade". */
  canUpgrade?: boolean
  initial: string; defaultOpen?: boolean
  theme?: ThemePref; onTheme?: (t: ThemePref) => void; onSignOut?: () => Promise<void> | void
  /** Opens the "sign out on every device" confirmation. */
  onSignOutEverywhere?: () => void
  /** Reopens the first-run "How do you make pages?" step. */
  onSetup?: () => void
  /** Sends feedback from the dialog; answers its id. Left out: no "Send feedback" item. */
  onSendFeedback?: (kind: FeedbackKind, message: string) => Promise<string>
}) {
  const [signingOut, setSigningOut] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const planButton = isPro ? 'Manage' : canUpgrade ? 'Upgrade' : null
  return (
    <>
      <DropdownMenu defaultOpen={defaultOpen} modal={false}>
        <DropdownMenuTrigger render={<Button size="icon-lg" shape="pill" aria-label="Account menu" className="bg-gradient-to-br from-(--aired-avatar-from) to-(--aired-avatar-to) text-(--aired-avatar-text) hover:opacity-90" />}>
          {initial}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-72 rounded-xl p-1.5 shadow-pop">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="flex items-center gap-2.5 px-2 pt-2 pb-1.5">
              <UserBadge initial={initial} />
              <span className="grid min-w-0">
                <span className="truncate text-sm font-medium text-foreground">{name}</span>
                {email && <span className="truncate text-xs font-normal text-subtle" title={email}>{email}</span>}
              </span>
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          {plan && <div className="flex min-h-9 items-center justify-between gap-2 px-2 pt-0.5 pb-2">
            <span className={cn('inline-flex h-6 items-center rounded-full border px-2.5 text-xs font-medium', isPro ? 'border-primary/40 bg-primary/10 text-foreground' : 'border-hairline-strong text-muted-foreground')}>
              {plan}
            </span>
            {planButton && (
              <DropdownMenuItem render={<a href="#billing" />}
                className={cn('h-7 rounded-full px-3 text-xs font-medium', isPro ? 'border border-hairline-strong' : 'bg-primary text-primary-foreground focus:bg-primary/90 focus:text-primary-foreground')}>
                {planButton}
              </DropdownMenuItem>
            )}
          </div>}

          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel className={groupLabel}>Your account</DropdownMenuLabel>
            <DropdownMenuItem render={<a href="#account" />}><UserIcon />Account settings</DropdownMenuItem>
            <DropdownMenuItem render={<a href="#billing" />}><CreditCardIcon />Plan and billing</DropdownMenuItem>
            <DropdownMenuItem render={<a href="#settings/alerts" />}><BellIcon />Alerts</DropdownMenuItem>
          </DropdownMenuGroup>

          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel className={groupLabel}>Making pages</DropdownMenuLabel>
            <DropdownMenuItem render={<a href="#brand" />}><PaletteIcon />Design systems</DropdownMenuItem>
            <DropdownMenuItem render={<a href="#connect" />}><PlugIcon />AI tools</DropdownMenuItem>
            <DropdownMenuItem render={<a href="#connect/keys" />}><KeyRoundIcon />API keys</DropdownMenuItem>
            {onSetup && <DropdownMenuItem onClick={onSetup}><CompassIcon />Getting started</DropdownMenuItem>}
          </DropdownMenuGroup>

          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel className={groupLabel}>Help</DropdownMenuLabel>
            <DropdownMenuItem render={<a href={DOCS_URL} target="_blank" rel="noopener noreferrer" />}>
              <BookOpenIcon />Docs<ExternalLinkIcon aria-hidden="true" className="ml-auto size-3.5 text-subtle" /><span className="sr-only"> (opens in a new tab)</span>
            </DropdownMenuItem>
            <DropdownMenuItem render={<a href={RELEASES_URL} target="_blank" rel="noopener noreferrer" />}>
              <SparklesIcon />What’s new<ExternalLinkIcon aria-hidden="true" className="ml-auto size-3.5 text-subtle" /><span className="sr-only"> (opens in a new tab)</span>
            </DropdownMenuItem>
            {onSendFeedback && <DropdownMenuItem onClick={() => setFeedbackOpen(true)}><MessageSquareIcon />Send feedback</DropdownMenuItem>}
          </DropdownMenuGroup>

          <DropdownMenuSeparator />
          <DropdownMenuGroup className="flex items-center justify-between gap-2 px-2 py-1">
            <DropdownMenuLabel id="theme-label" className="p-0 text-sm font-normal text-foreground">Theme</DropdownMenuLabel>
            <DropdownMenuRadioGroup aria-labelledby="theme-label" value={theme ?? 'midnight'} onValueChange={(v) => onTheme?.(v as ThemePref)}
              className="flex items-center gap-0.5 rounded-lg bg-tint p-0.5">
              {THEMES.map((t) => (
                <MenuPrimitive.RadioItem key={t.value} value={t.value} closeOnClick={false} aria-label={t.label} title={t.label}
                  className="grid size-7 cursor-default place-items-center rounded-md text-subtle outline-hidden select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-highlighted:text-foreground data-checked:bg-background data-checked:text-foreground data-checked:shadow-sm [&_svg]:size-4">
                  {t.icon}
                </MenuPrimitive.RadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>

          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={signingOut} onClick={async () => { if (!onSignOut) return; setSigningOut(true); try { await onSignOut() } finally { setSigningOut(false) } }}>
            <LogOutIcon />{signingOut ? 'Signing out…' : 'Sign out'}
          </DropdownMenuItem>
          {onSignOutEverywhere && <DropdownMenuItem disabled={signingOut} onClick={onSignOutEverywhere}><MonitorSmartphoneIcon />Sign out everywhere…</DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>
      {onSendFeedback && <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} send={onSendFeedback} />}
    </>
  )
}
