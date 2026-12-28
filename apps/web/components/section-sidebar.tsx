'use client'

import Link from 'next/link'
import React, { type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useRailSlot } from '@/hooks/useRailSlot'

type SidebarItem = {
  id: string
  label: string
  description?: string
  /** A count after the label, such as `Count`. */
  count?: ReactNode
} & (
  | { href: string; onSelect?: never }
  | { href?: never; onSelect: () => void }
)

export function SectionSidebar({
  label,
  heading,
  items,
  activeId,
}: {
  label: string
  /** A heading over the items in the rail, for a section inside another. */
  heading?: string
  items: SidebarItem[]
  activeId: string
}) {
  const railSlot = useRailSlot()
  // In the rail the items are second-level navigation; above the page they are tabs.
  const itemClass = railSlot ? 'ds-nav-item' : 'ds-tab'
  const level = railSlot ? '2' : undefined
  const navigation = (
    <nav
      className={railSlot ? 'shell-section-nav' : 'ds-tabs shell-section-tabs'}
      aria-label={label}
    >
      {items.map((item) => {
        const content = (
          <span className="shell-section-text">
            <span className="ds-truncate">{item.label}</span>
            {item.description && (
              <span className="ds-muted ds-truncate">{item.description}</span>
            )}
          </span>
        )
        return item.href !== undefined ? (
          <Link
            key={item.id}
            href={item.href}
            prefetch={item.id !== activeId}
            className={itemClass}
            data-level={level}
            aria-current={item.id === activeId ? 'page' : undefined}
          >
            {content}
            {item.count}
          </Link>
        ) : (
          <button
            type="button"
            key={item.id}
            className={itemClass}
            data-level={level}
            aria-current={item.id === activeId ? 'true' : undefined}
            onClick={item.onSelect}
          >
            {content}
            {item.count}
          </button>
        )
      })}
    </nav>
  )
  if (!railSlot) return navigation
  return createPortal(
    heading ? (
      <>
        <div className="ds-rail-label">{heading}</div>
        {navigation}
      </>
    ) : (
      navigation
    ),
    railSlot,
  )
}

export function SectionWorkspace({
  sidebar,
  children,
}: {
  sidebar: ReactNode
  children: ReactNode
}) {
  return (
    <div className="section-workspace">
      {sidebar}
      <div className="section-content">{children}</div>
    </div>
  )
}
