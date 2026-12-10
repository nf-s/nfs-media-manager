import SystemWorkspace from '@/components/system-workspace'

export default function SystemLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return <SystemWorkspace>{children}</SystemWorkspace>
}
