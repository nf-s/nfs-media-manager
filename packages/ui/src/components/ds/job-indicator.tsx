import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import { Slot, Slottable } from '@radix-ui/react-slot'
import { ChevronRight } from 'lucide-react'
import { Status, statusLabels, type StatusState } from './status'

/** The eight states a job, batch or sync can be in. */
export type JobIndicatorState = Exclude<StatusState, 'attention'>

export type JobIndicatorProps = Omit<
  ComponentPropsWithoutRef<'button'>,
  'className' | 'children'
> & {
  state: JobIndicatorState
  /** Replaces the state's word, such as `Until 14:20` or `2 failed`. */
  label?: string
  /** A batch's progress, such as `9 of 12`. */
  count?: string
  /** The job or batch it opens, for the accessible name and the tooltip. */
  name: string
  /** A batch opens the jobs in it rather than one job. */
  batch?: boolean
  /** Render the link that opens the job (`DetailLink` or `Link`) as the indicator. */
  asChild?: boolean
  children?: ReactNode
}

/**
 * The one way a job's state is shown: the `Status` inside a small bordered
 * control with a chevron, which opens the job. `never` has no job to open and
 * draws the same box without the chevron.
 */
export function JobIndicator({
  state,
  label,
  count,
  name,
  batch = false,
  asChild = false,
  children,
  title,
  ...props
}: JobIndicatorProps) {
  const word = label ?? statusLabels[state]
  const status = (
    <Status state={state} aria-hidden>
      {word}
    </Status>
  )
  if (state === 'never')
    return (
      <span
        className="ds-job"
        data-disabled=""
        role="img"
        aria-label={`${word}: ${name}`}
        title={title}
      >
        {status}
      </span>
    )
  const Comp = asChild ? Slot : 'button'
  const opens = `${batch ? 'Open batch' : 'Open job'}: ${name}`
  return (
    <Comp
      {...(asChild ? {} : { type: 'button' as const })}
      {...props}
      className="ds-job"
      title={title ? `${title}\n${opens}` : opens}
      aria-label={`${word}${count ? `, ${count}` : ''}. ${opens}`}
    >
      {asChild && <Slottable>{children}</Slottable>}
      {status}
      {count && (
        <span className="ds-job-count" aria-hidden>
          {count}
        </span>
      )}
      <ChevronRight className="ds-i" data-size="sm" aria-hidden />
    </Comp>
  )
}
