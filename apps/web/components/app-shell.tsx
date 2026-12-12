import { WorkspaceFrame } from './workspace-frame'
import AppNavigation, { LibraryPageSelector } from './app-navigation'
import SignOutButton from './sign-out-button'
import UserLink from './user-link'
import RefreshDataButton from './refresh-data-button'
import { LibrarySelector, MediaScopeContent } from './media-scope'
import PlaybackProvider from './playback-provider'
import { MixPlaybackProvider } from './mix-playback-provider'
import PlayerDock from './player-dock'
import { PlayerPromptRestore } from './player-connections'
import { railSlotId } from '@/hooks/useRailSlot'
import { AppDetailInspector } from './detail-inspector'
import { DetailInspectorProvider } from './detail-inspector-context'
import { ResultLineProvider } from './result-line'
import { ProviderIconsProvider } from './provider-icons'

export default function AppShell({
  children,
  owner,
}: {
  children: React.ReactNode
  owner: string
}) {
  return (
    <PlaybackProvider>
      <MixPlaybackProvider owner={owner} key={owner}>
        <WorkspaceFrame owner={owner}>
          <DetailInspectorProvider>
            <ResultLineProvider>
              <ProviderIconsProvider>
                <div className="app-shell">
                  <aside className="app-rail">
                    <div className="rail-head">
                      <LibrarySelector />
                      <LibraryPageSelector />
                    </div>
                    <AppNavigation />
                    <div className="rail-section" id={railSlotId} />
                    <div className="rail-foot">
                      <RefreshDataButton />
                      <PlayerPromptRestore />
                      <div className="rail-user-actions">
                        <UserLink />
                        <SignOutButton />
                      </div>
                    </div>
                  </aside>
                  <main className="app-main">
                    <MediaScopeContent>{children}</MediaScopeContent>
                  </main>
                  <AppDetailInspector />
                  <PlayerDock />
                </div>
              </ProviderIconsProvider>
            </ResultLineProvider>
          </DetailInspectorProvider>
        </WorkspaceFrame>
      </MixPlaybackProvider>
    </PlaybackProvider>
  )
}
