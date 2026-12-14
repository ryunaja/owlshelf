import './index.css'
import './App.css'
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { ProfileSelectPage } from './pages/ProfileSelectPage'
import { LocationSelectPage } from './pages/LocationSelectPage'
import { InventoryPage } from './pages/InventoryPage'
import { GlobalSearchPage } from './pages/GlobalSearchPage'
import { subscribeDbBlocked, isDbBlocked } from '@/lib/db'
import { getWorkerClient } from '@/lib/worker/client'
import { useShelfGone } from '@/lib/hooks'
import { syncRuntime } from '@/lib/syncRuntime'
import { inviteFromUrl } from '@/lib/pairing'
import { RoomGate } from './components/rooms/RoomGate'
import type { Profile, Location } from './types/item'

type Screen = 'profile-select' | 'location-select' | 'inventory' | 'global-search'

/** The dev sync panel: an opt-in debugging surface that is NOT in a release.
 *
 *  It used to be reachable in any build via `?sync`, which put two things in
 *  users' hands that the pairing UI deliberately replaced: a relay-URL editor,
 *  and `importRoom` — an UNSIGNED room hand-off that bypasses the roster
 *  entirely. It is also 830 lines that no user needs.
 *
 *  So it is compiled out unless the build asks for it: `import.meta.env.DEV`
 *  (`npm run dev`), or `VITE_DEV_PANEL=1` for a production build you want to
 *  exercise against the real relay and PWA (`vite preview`). The dynamic import
 *  is what makes it absent rather than merely hidden — with the flag off, the
 *  chunk is dropped from the bundle.
 */
const PANEL_ENABLED = import.meta.env.DEV === true || import.meta.env.VITE_DEV_PANEL === '1'
const SyncPanel = PANEL_ENABLED
  ? lazy(() => import('./dev/SyncPanel').then((module) => ({ default: module.SyncPanel })))
  : null
const showSyncPanel = PANEL_ENABLED && new URLSearchParams(window.location.search).has('sync')

/** Upgrade-blocking banner (plan §12.6): an older bundle's tab holds a v1
 *  connection it cannot close itself — ask the user to close/reload it. */
function DbBlockedBanner() {
  const blocked = useSyncExternalStore(subscribeDbBlocked, isDbBlocked, () => false)
  if (!blocked) return null
  return (
    <div
      role="alert"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 9999,
        background: '#863bff',
        color: '#fff',
        padding: '10px 16px',
        textAlign: 'center',
        fontSize: 14,
      }}
    >
      A new version of Owlshelf is ready — close other Owlshelf tabs, then
      reload this page.
    </div>
  )
}

function App() {
  const [screen, setScreen] = useState<Screen>('profile-select')
  const [activeProfile, setActiveProfile] = useState<Profile | null>(null)
  const [activeLocation, setActiveLocation] = useState<Location | null>(null)
  const [searchOrigin, setSearchOrigin] = useState<'location-select' | 'inventory'>('location-select')

  // An invite that arrived by scanning a code or by pasting a link into the
  // address bar: `#join?...` on this origin. Held here rather than in the page
  // so the hash-change path and the boot path cannot disagree.
  const [pageInvite, setPageInvite] = useState<string | null>(() =>
    inviteFromUrl(window.location.href),
  )

  // Pasting a link into the address bar of an ALREADY OPEN tab only fires
  // `hashchange` — the document is not reloaded, so a boot-time read alone
  // would miss it and the user would land on a shelf, not the join dialog. An
  // invite is an invitation to join something, so the picker is where they have
  // to be.
  useEffect(() => {
    const onHash = () => {
      const invite = inviteFromUrl(window.location.href)
      if (invite === null) return
      setPageInvite(invite)
      setScreen('profile-select')
      setActiveProfile(null)
      setActiveLocation(null)
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // The payload is the room key: drop it from the address bar as soon as it is
  // in state, so it does not survive in history, a screenshot or a share sheet.
  useEffect(() => {
    if (pageInvite === null) return
    if (window.location.hash === '') return
    window.history.replaceState(null, '', window.location.pathname)
  }, [pageInvite])

  // §15.17: a leave is a purge, and the profile row it deletes IS the room. The
  // screen used to outlive that purge — the tab kept rendering the dead shelf,
  // and every edit in it died with "unknown room" instead of the user being
  // returned to the picker. Watching the row (not the filtered list) also
  // catches a purge performed by another tab.
  const handleLeftShelf = useCallback(() => {
    setActiveLocation(null)
    setActiveProfile(null)
    setScreen('profile-select')
  }, [])

  // The explicit path calls this straight after the leave commits, so the exit
  // does not wait a live-query tick; the subscription is the safety net for a
  // purge this tab did not initiate.
  useShelfGone(activeProfile?.id ?? null, handleLeftShelf)

  // Plan §7.1: app open → resume the outbox and catch up every room. The
  // runtime owns one engine per room and the visibility/online/pageshow
  // listeners, so this effect is the whole boot path. It touches no React
  // state — the engines write to IndexedDB, and the pages read it through
  // `useLive` — so it cannot cascade renders.
  useEffect(() => {
    void syncRuntime.start()
    return () => syncRuntime.stop()
  }, [])

  // Plan §5 detail 1: the worker has no `document`, so the tab proxies
  // `visibilityState`. The worker disconnects ~20 s after EVERY port reports
  // hidden and reconnects on ANY visible — that is what keeps a backgrounded
  // PWA from holding a socket open on a phone. The engine lives in the worker
  // now, so this is the only thing that can tell it.
  useEffect(() => {
    const report = () => {
      void getWorkerClient().then(({ client }) => client.setVisibility(document.hidden))
    }
    document.addEventListener('visibilitychange', report)
    report()
    return () => document.removeEventListener('visibilitychange', report)
  }, [])

  const handleProfileSelect = (profile: Profile) => {
    setActiveProfile(profile)
    setScreen('location-select')
  }

  const handleLocationSelect = (location: Location) => {
    setActiveLocation(location)
    setScreen('inventory')
  }

  const handleOpenSearch = (origin: 'location-select' | 'inventory') => {
    setSearchOrigin(origin)
    setScreen('global-search')
  }

  const handleSearchBack = () => {
    setScreen(searchOrigin)
  }

  const handleSearchNavigate = (location: Location) => {
    setActiveLocation(location)
    setScreen('inventory')
  }

  // The picker is rendered from two branches (the explicit screen and the
  // fallback), and both must receive the invite, so it is built once.
  const profilePicker = (
    <ProfileSelectPage
      onSelect={handleProfileSelect}
      invite={pageInvite}
      onInviteConsumed={() => setPageInvite(null)}
    />
  )

  let page: ReactNode
  if (screen === 'profile-select') {
    page = profilePicker
  } else if (screen === 'location-select' && activeProfile) {
    page = (
      <LocationSelectPage
        profile={activeProfile}
        onSelectLocation={handleLocationSelect}
        onBack={() => setScreen('profile-select')}
        onOpenSearch={() => handleOpenSearch('location-select')}
        onLeftShelf={handleLeftShelf}
      />
    )
  } else if (screen === 'global-search' && activeProfile) {
    page = (
      <GlobalSearchPage
        profile={activeProfile}
        onBack={handleSearchBack}
        onNavigateToLocation={handleSearchNavigate}
      />
    )
  } else if (screen === 'inventory' && activeProfile && activeLocation) {
    page = (
      <InventoryPage
        profile={activeProfile}
        location={activeLocation}
        onBack={() => setScreen('location-select')}
        onOpenSearch={() => handleOpenSearch('inventory')}
      />
    )
  } else {
    page = profilePicker
  }

  return (
    <>
      <DbBlockedBanner />
      {page}
      {/* §6.7's two blocking prompts — a rotation notice (this shelf moved on
          without us) and a staged relay move. Mounted for the ACTIVE profile
          only, and not on the profile list: a notice for a shelf the user is
          not looking at must not block the picker. */}
      {activeProfile && screen !== 'profile-select' && (
        <RoomGate roomId={activeProfile.id} roomName={activeProfile.name} />
      )}
      {showSyncPanel && SyncPanel !== null && (
        <Suspense fallback={null}>
          <SyncPanel />
        </Suspense>
      )}
    </>
  )
}

export default App
