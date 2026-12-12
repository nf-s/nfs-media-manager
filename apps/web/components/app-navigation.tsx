'use client'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useContext } from 'react'
import {
  Activity,
  Download,
  LayoutGrid,
  Library,
  ListMusic,
  Star,
  Users,
  type LucideIcon,
} from 'lucide-react'
import { Select } from '@repo/ui/components/ds/toolbar'
import {
  isStartPath,
  libraryImportsHome,
  libraryRatingsHref,
  scopedHref,
  systemTabForPath,
  type Library as LibraryName,
} from '@/utils/media-scope'
import { withoutDetailEntries } from '@/utils/detail-inspector'
import { sharedBrowseLibrary } from '@/utils/shared-browse'
import { systemHref } from '@/utils/system-section'
import { useRailLibraryView } from './media-scope'
import JobActivity from './job-activity'
import { WorkspaceBrowseNavigation } from './workspace-tab-context'

type NavItem = {
  /** Destination without the current page's query. */
  href: string
  label: string
  Icon: LucideIcon
  /** Path prefix that marks the item current. */
  section: string
  /** Only the exact path marks the item current. */
  exact?: boolean
  /** A second-level item sits under the item before it; phones leave it out. */
  level?: 2
}

/**
 * Each library's own pages. Jobs, Providers, Metadata, Matches, History and
 * Tags sit once, under System.
 */
export function libraryNavigation(view: LibraryName): NavItem[] {
  if (view === 'mix')
    return [
      {
        href: '/mixes',
        label: 'Browse',
        Icon: LayoutGrid,
        section: '/mixes',
        exact: true,
      },
      {
        href: '/mixes/shows',
        label: 'Shows',
        Icon: Users,
        section: '/mixes/shows',
      },
      {
        href: scopedHref('/playlists', 'mix'),
        label: 'Playlists',
        Icon: ListMusic,
        section: '/playlists',
      },
      {
        href: scopedHref(libraryImportsHome('mix'), 'mix'),
        label: 'Imports',
        Icon: Download,
        section: '/imports',
      },
    ]
  if (view === 'track')
    return [
      {
        href: '/tracks',
        label: 'Browse',
        Icon: LayoutGrid,
        section: '/tracks',
      },
      {
        href: scopedHref('/playlists', 'track'),
        label: 'Playlists',
        Icon: ListMusic,
        section: '/playlists',
      },
      {
        href: scopedHref('/imports', 'track'),
        label: 'Imports',
        Icon: Download,
        section: '/imports',
      },
    ]
  if (view === 'artist')
    return [
      {
        href: '/artists',
        label: 'Browse',
        Icon: LayoutGrid,
        section: '/artists',
      },
    ]
  if (view === 'subscription')
    return [
      {
        href: '/subscriptions',
        label: 'Browse',
        Icon: LayoutGrid,
        section: '/subscriptions',
        exact: true,
      },
      {
        href: '/subscriptions/channels',
        label: 'Channels',
        Icon: Users,
        section: '/subscriptions/channels',
      },
      {
        href: scopedHref('/playlists', 'subscription'),
        label: 'Playlists',
        Icon: ListMusic,
        section: '/playlists',
      },
      {
        href: scopedHref('/imports/youtube', 'subscription'),
        label: 'Imports',
        Icon: Download,
        section: '/imports',
      },
    ]
  const film = view === 'film'
  return [
    {
      href: film ? '/films' : '/albums',
      label: 'Browse',
      Icon: LayoutGrid,
      section: film ? '/films' : '/albums',
    },
    {
      href: libraryRatingsHref(view),
      label: 'Ratings',
      Icon: Star,
      section: libraryRatingsHref(view),
      exact: true,
      level: 2,
    },
    ...(film
      ? [
          {
            href: scopedHref('/people', 'film'),
            label: 'People',
            Icon: Users,
            section: '/people',
          },
        ]
      : []),
    {
      href: scopedHref('/playlists', view),
      label: 'Playlists',
      Icon: ListMusic,
      section: '/playlists',
    },
    {
      href: scopedHref('/collections', view),
      label: 'Collections',
      Icon: Library,
      section: '/collections',
    },
    {
      href: scopedHref('/imports', view),
      label: 'Imports',
      Icon: Download,
      section: '/imports',
    },
  ]
}

/** A library's own pages under its Browse path, which leave Browse unmarked. */
const libraryPages = ['matches', 'changes', 'ratings']

function isCurrent(path: string, item: Pick<NavItem, 'section' | 'exact'>) {
  return item.exact
    ? path === item.section
    : path === item.section ||
        (path.startsWith(`${item.section}/`) &&
          !libraryPages.some((page) => path === `${item.section}/${page}`))
}

/**
 * Browse and Ratings of one library share their query: moving from one to the
 * other first remembers the query on screen, so the other page opens with it.
 */
function useHandOverSharedBrowse(path: string) {
  const { remember } = useContext(WorkspaceBrowseNavigation)
  const library = sharedBrowseLibrary(path)
  return (destination: string) => {
    if (
      !library ||
      path === destination ||
      sharedBrowseLibrary(destination) !== library
    )
      return
    const params = withoutDetailEntries(
      path,
      new URLSearchParams(window.location.search),
    )
    remember(path.slice(1), params.toString())
  }
}

function NavLink({
  item,
  path,
  params,
  current = isCurrent(path, item),
}: {
  item: NavItem
  path: string
  params: URLSearchParams
  current?: boolean
}) {
  const destination = item.href.split('?')[0] ?? item.href
  const handOver = useHandOverSharedBrowse(path)
  // Choosing the open page again keeps its filters.
  const href =
    path === destination && params.size ? `${path}?${params}` : item.href
  return (
    <Link
      href={href}
      className="ds-nav-item"
      data-level={item.level}
      aria-current={current ? 'page' : undefined}
      onClick={(event) => {
        if (
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey
        )
          handOver(destination)
      }}
    >
      <item.Icon className="ds-i" aria-hidden="true" />
      <span>{item.label}</span>
    </Link>
  )
}

/** On phones, Browse and Ratings of Albums and Films are chosen beside the library. */
export function LibraryPageSelector() {
  const router = useRouter()
  const path = usePathname()
  const library = sharedBrowseLibrary(path)
  const handOver = useHandOverSharedBrowse(path)
  // Tracks has Browse only; it is shown alone so the row reads the same.
  if (path === '/tracks')
    return (
      <Select
        aria-label="Page"
        className="shell-page-select"
        defaultValue={path}
      >
        <option value={path}>Browse</option>
      </Select>
    )
  if (!library) return null
  return (
    <Select
      aria-label="Page"
      className="shell-page-select"
      value={path}
      onChange={(event) => {
        const destination = event.target.value
        handOver(destination)
        router.push(destination)
      }}
    >
      <option value={`/${library}`}>Browse</option>
      <option value={`/${library}/ratings`}>Ratings</option>
    </Select>
  )
}

export default function AppNavigation() {
  const path = usePathname()
  const params = new URLSearchParams(useSearchParams())
  const view = useRailLibraryView()
  return (
    <nav className="shell-nav" aria-label="Main navigation">
      {isStartPath(path)
        ? null
        : libraryNavigation(view).map((item) => (
            <NavLink key={item.href} item={item} path={path} params={params} />
          ))}
      <div className="shell-nav-row">
        <NavLink
          item={{
            href: systemHref(view),
            label: 'System',
            Icon: Activity,
            section: '/jobs',
          }}
          current={systemTabForPath(path) !== null}
          path={path}
          params={params}
        />
        <JobActivity />
      </div>
    </nav>
  )
}
