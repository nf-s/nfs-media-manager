import JobsWorkspace from '@/components/jobs-workspace'
import SystemWorkspace from '@/components/system-workspace'

export default function JobsLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <SystemWorkspace>
      <JobsWorkspace>{children}</JobsWorkspace>
    </SystemWorkspace>
  )
}
