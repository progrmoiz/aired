import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { AccountMenu } from '@/components/account-menu'
import { sendFeedback } from '@/components/feedback-dialog'
import { SiteFooter } from '@/components/site-chrome'
import { TopBar } from '@/components/top-bar'
import { Onboarding } from '@/components/onboarding'
import { type Page, type User, SIGN_IN, initialOf, loadAllPages, signOut } from '@/lib/api'
import { useTheme } from '@/lib/theme'
import { useHashSub, useHashView } from '@/hooks/use-hash-view'
import { usePlan } from '@/hooks/use-plan'
import { PagesView } from '@/views/pages-view'
import { ConnectView } from '@/views/connect-view'
import { BillingView } from '@/views/billing-view'
import { AccountView, SignOutEverywhereDialog } from '@/views/account-view'
import { ResponsesView } from '@/views/responses-view'
import { DataView } from '@/views/data-view'
import { HistoryView } from '@/views/history-view'
import { SourcesView } from '@/views/sources-view'
import { PageView } from '@/views/page-view'
import { DesignSystemsView } from '@/views/design-systems-view'
import { TransferView } from '@/views/transfer-view'
import { RoomsView } from '@/views/rooms-view'
import { TeamView } from '@/views/team-view'
import { JoinDialog, TeamSwitcher } from '@/components/team-switcher'
import { type Joinable, type Workspace, clearJoinToken, currentWorkspace, joinByDomain, listJoinable, listWorkspaces, setCurrentWorkspace, takeJoinToken } from '@/lib/workspaces'
import { toast } from 'sonner'
import { SettingsView } from '@/views/settings-view'

// The Views page (charts, flags, brand icons) loads only when it's opened.
const ViewsView = lazy(() => import('@/views/views-view').then((m) => ({ default: m.ViewsView })))

export type PagesState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'ready'; pages: Page[]; projects: string[]; truncated: boolean }

export default function App() {
  const view = useHashView()
  const sub = useHashSub()
  const [theme, setTheme] = useTheme()
  const [user, setUser] = useState<User | null>(null)
  const [pages, setPages] = useState<PagesState>({ status: 'loading' })
  const planApi = usePlan()
  const plan = planApi.plan
  // Team workspaces (lib/workspaces.ts): the list for the switcher, and the one you're in.
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [teamEnabled, setTeamEnabled] = useState(false)
  const [current, setCurrent] = useState<string>(() => currentWorkspace() ?? 'personal')
  // An invite link opened in this browser (#join=…), kept through signing in.
  const [joinToken, setJoinToken] = useState<string | null>(() => takeJoinToken())
  // Teams you can join with a verified address at their company domain (Phase 12).
  const [joinable, setJoinable] = useState<Joinable[]>([])

  const reloadPages = useCallback(() => {
    setPages((p) => (p.status === 'ready' ? p : { status: 'loading' }))
    loadAllPages().then((r) => setPages({ status: 'ready', ...r })).catch(() => setPages({ status: 'error' }))
  }, [])

  // A transfer offer handed over by /transfer (or kept through signing in): show it.
  useEffect(() => {
    try {
      if (sessionStorage.getItem('aired.transfer') && !window.location.hash.startsWith('#transfer')) window.location.hash = 'transfer'
    } catch { /* private mode */ }
  }, [])

  useEffect(() => {
    fetch('/api/me', { credentials: 'same-origin' })
      .then(async (res) => {
        if (res.status === 401) { window.location.href = SIGN_IN; return }
        setUser(await res.json())
        // A team you're no longer in (removed, or the team is gone) falls back to personal.
        const ws = await listWorkspaces().catch(() => null)
        if (ws !== null) {
          setWorkspaces(ws.workspaces)
          setTeamEnabled(ws.team_enabled)
          if (ws.team_enabled) listJoinable().then((r) => setJoinable(r.workspaces)).catch(() => {})
          const stored = currentWorkspace()
          if (stored !== null && !ws.workspaces.some((w) => w.id === stored)) {
            setCurrentWorkspace(null)
            setCurrent('personal')
          }
        }
        reloadPages()
      })
      .catch(() => setPages({ status: 'error' }))
  }, [reloadPages])

  // The first-run "How do you make pages?" step: once, for an account that
  // was never asked and has no pages yet, on the Pages view. Accounts that
  // already publish aren't interrupted; anyone can reopen it.
  const [setupOpen, setSetupOpen] = useState(false)
  const [everywhereOpen, setEverywhereOpen] = useState(false)
  const asked = useRef(false)
  useEffect(() => {
    if (asked.current || user === null || user.onboarding !== null || view !== 'pages') return
    if (pages.status !== 'ready' || pages.pages.length > 0) return
    asked.current = true
    setSetupOpen(true)
  }, [user, pages, view])
  const openSetup = useCallback(() => { asked.current = true; setSetupOpen(true) }, [])
  const onboardingSaved = useCallback((choice: NonNullable<User['onboarding']>['choice']) => {
    setUser((u) => (u ? { ...u, onboarding: { choice, at: Date.now() } } : u))
  }, [])

  const badgeSaved = useCallback((show: boolean) => {
    setUser((u) => (u ? { ...u, showBadge: show } : u))
  }, [])

  const removePage = useCallback((id: string) => {
    setPages((p) => (p.status === 'ready' ? { ...p, pages: p.pages.filter((x) => x.id !== id) } : p))
  }, [])
  // A change made in place (a pin), without loading every page again.
  const patchPage = useCallback((id: string, patch: Partial<Page>) => {
    setPages((p) => (p.status === 'ready' ? { ...p, pages: p.pages.map((x) => (x.id === id ? { ...x, ...patch } : x)) } : p))
  }, [])

  const switchTo = useCallback((id: string) => {
    setCurrentWorkspace(id)
    setCurrent(id)
    setPages({ status: 'loading' })
    if (window.location.hash === '#brand' || window.location.hash.startsWith('#brand/')) window.location.hash = 'brand'
    else if (window.location.hash !== '#pages' && window.location.hash !== '#team') window.location.hash = 'pages'
    reloadPages()
  }, [reloadPages])
  const joined = useCallback((w: Workspace) => {
    clearJoinToken()
    setJoinToken(null)
    listWorkspaces().then((r) => setWorkspaces(r.workspaces)).catch(() => setWorkspaces((list) => [...list, w]))
    switchTo(w.id)
  }, [switchTo])
  const inTeam = current !== 'personal' && workspaces.some((w) => w.id === current)
  // In a team, renaming or deleting a project moves other people's pages: Owners and Admins only. Viewers can't file pages.
  const teamRole = inTeam ? workspaces.find((w) => w.id === current)?.role ?? null : null

  const links = [
    { label: 'Pages', href: '#pages', current: view === 'pages' },
    { label: 'Views', href: '#views', current: view === 'views' },
    { label: 'Rooms', href: '#rooms', current: view === 'rooms' },
    { label: 'AI tools', href: '#connect', current: view === 'connect' },
    { label: 'Design systems', href: '#brand', current: view === 'brand' },
    { label: 'Plan', href: '#billing', current: view === 'billing' },
    ...(inTeam ? [{ label: 'Team', href: '#team', current: view === 'team' }] : []),
  ]

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:rounded-lg focus:bg-primary focus:px-3 focus:py-2 focus:text-primary-foreground">Skip to content</a>
      <TopBar
        links={links}
        switcher={teamEnabled && workspaces.length > 0 ? (
          <TeamSwitcher workspaces={workspaces} current={current} personalName={user?.name || (user ? '@' + user.login : 'Personal')} onChange={switchTo} onJoined={joined} />
        ) : undefined}
        right={<>
          {plan.loaded && plan.enabled && !plan.isPro && (
            <Badge variant="outline" className="hidden h-8 rounded-full border-hairline-strong px-3 text-sm text-muted-foreground sm:inline-flex" render={<a href="#billing" />}>
              Free plan · <span className="text-foreground">Go Pro</span>
            </Badge>
          )}
          <AccountMenu
            name={user?.name || (user ? '@' + user.login : 'Signed in')}
            email={user?.email ?? null}
            plan={plan.loaded ? (plan.isPro ? 'Pro' : 'Free plan') : ''}
            isPro={plan.loaded && plan.isPro}
            canUpgrade={plan.loaded && plan.enabled && !plan.isPro}
            initial={initialOf(user)}
            theme={theme}
            onTheme={setTheme}
            onSignOut={signOut}
            onSignOutEverywhere={() => setEverywhereOpen(true)}
            onSetup={openSetup}
            onSendFeedback={sendFeedback}
          />
        </>}
      />
      <SignOutEverywhereDialog open={everywhereOpen} onOpenChange={setEverywhereOpen} />
      <main id="main" className="mx-auto w-full max-w-(--aired-page-max) min-w-0 flex-1 px-6 pt-8 pb-20 sm:pt-10">
        {view === 'pages' && joinable.map((j) => (
          <div key={j.id} className="mb-5 flex flex-wrap items-center gap-3 rounded-xl border border-border bg-tint px-4 py-3 text-sm">
            <span className="min-w-0 flex-1">{j.requested ? `You asked to join ${j.name}. An admin will let you in.` : `People at @${j.domain} can ${j.mode === 'auto' ? 'join' : 'ask to join'} ${j.name}.`}</span>
            {!j.requested && (
              <button type="button" className="rounded-lg bg-primary px-3 py-1.5 text-primary-foreground" onClick={() => {
                joinByDomain(j.slug).then((r) => {
                  if (r.joined && r.workspace) { toast.success(`You joined ${r.workspace.name}`); listWorkspaces().then((l) => setWorkspaces(l.workspaces)).catch(() => {}); setJoinable((list) => list.filter((x) => x.id !== j.id)) }
                  else { toast.success('Asked. An admin will let you in.'); setJoinable((list) => list.map((x) => (x.id === j.id ? { ...x, requested: true } : x))) }
                }).catch((e: Error) => toast.error(e.message))
              }}>{j.mode === 'auto' ? `Join ${j.name}` : 'Ask to join'}</button>
            )}
          </div>
        ))}
        {view === 'pages' && <PagesView pages={pages} reload={reloadPages} removePage={removePage} patchPage={patchPage} email={user?.email ?? null} isPro={plan.loaded && plan.isPro} canManageProjects={!inTeam || teamRole === 'owner' || teamRole === 'admin'} canCreateProjects={!inTeam || teamRole !== 'viewer'} />}
        {view === 'views' && <Suspense fallback={<div aria-busy="true" className="min-h-[60vh]" />}><ViewsView pageId={sub} pages={pages} /></Suspense>}
        {view === 'responses' && <ResponsesView pageId={sub} pages={pages} />}
        {view === 'data' && <DataView pageId={sub} pages={pages} />}
        {view === 'sources' && <SourcesView pageId={sub} pages={pages} />}
        {view === 'history' && <HistoryView pageId={sub} pages={pages} onRestored={reloadPages} />}
        {view === 'page' && <PageView sub={sub} pages={pages} reload={reloadPages} isPro={plan.loaded && plan.isPro} teamEnabled={teamEnabled} />}
        {view === 'share' && <PageView sub={sub} section="access" pages={pages} reload={reloadPages} isPro={plan.loaded && plan.isPro} teamEnabled={teamEnabled} />}
        {view === 'connect' && <ConnectView onSetup={openSetup} sub={sub} />}
        {view === 'billing' && <BillingView {...planApi} />}
        {view === 'account' && <AccountView user={user} pages={pages.status === 'ready' ? pages.pages : []} onBadgeSaved={badgeSaved} />}
        {view === 'brand' && <DesignSystemsView key={current} sub={sub} />}
        {view === 'transfer' && <TransferView onAccepted={reloadPages} />}
        {view === 'rooms' && <RoomsView sub={sub} pages={pages} />}
        {view === 'team' && (inTeam
          ? <TeamView key={current} workspace={current} meId={user?.id ?? null} onLeft={() => { listWorkspaces().then((r) => setWorkspaces(r.workspaces)).catch(() => {}); switchTo('personal') }} />
          : <p className="text-sm text-muted-foreground">Switch to a team workspace to see its members.</p>)}
        {view === 'settings' && <SettingsView sub={sub} />}
      </main>
      <SiteFooter />
      {teamEnabled && joinToken !== null && <JoinDialog open token={joinToken} onOpenChange={(o) => { if (!o) { clearJoinToken(); setJoinToken(null) } }} onJoined={joined} />}
      <Onboarding open={setupOpen} onOpenChange={setSetupOpen} current={user?.onboarding?.choice ?? null} onSaved={onboardingSaved} />
    </div>
  )
}
