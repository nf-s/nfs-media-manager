'use client'
import Link from 'next/link'
import { usePathname, useSearchParams } from 'next/navigation'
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
import {
  isStartPath,
  libraryImportsHome,
  libraryRatingsHref,
  scopedHref,
  systemTabForPath,
  type Library as LibraryName,
} from '@/utils/media-scope'
import { systemHref } from '@/utils/system-section'
import { useRailLibraryView } from './media-scope'
import JobActivity from './job-activity'

type NavItem = {
  /** Destination without the current page's query. */
  href: string
  label: string
  Icon: LucideIcon
  /** Path prefix that marks the item current. */
  section: string
  /** Only the exact path marks the item current. */
  exact?: boolean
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
  // Choosing the open page again keeps its filters.
  const href =
    path === destination && params.size ? `${path}?${params}` : item.href
  return (
    <Link
      href={href}
      className="ds-nav-item"
      aria-current={current ? 'page' : undefined}
    >
      <item.Icon className="ds-i" aria-hidden="true" />
      <span>{item.label}</span>
    </Link>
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
