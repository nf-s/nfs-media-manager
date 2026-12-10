import SystemWorkspace from '@/components/system-workspace'
import TagsWorkspace from '@/components/tags-workspace'

export default function TagsLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <SystemWorkspace>
      <TagsWorkspace>{children}</TagsWorkspace>
    </SystemWorkspace>
  )
}
