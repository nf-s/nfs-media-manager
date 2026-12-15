import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import {
  Check,
  CircleAlert,
  Clock,
  Hourglass,
  Layers,
  LoaderCircle,
  X,
} from 'lucide-react'
import { cn } from '../../lib/utils'

/**
 * The one button. `default` is the outlined button; use `primary` for the
 * single main action of a view, `ghost` inside toolbars and rows, `danger`
 * for destructive actions and `link` for an inline text action.
 * Sizes: `xs` 24px inside table rows, `sm` 28px (default), `md` 32px in forms
 * and detail headers. `icon` makes a square icon-only button and needs an
 * `aria-label`. `hit="touch"` gives a control drawn smaller than a finger,
 * such as a 24px evidence button, a 40px pressable area on a phone without
 * changing its look or the layout.
 */
export type ButtonVariant = 'default' | 'primary' | 'ghost' | 'danger' | 'link'
export type ButtonSize = 'xs' | 'sm' | 'md'

export type ButtonFeedback = {
  phase:
    | 'pending'
    | 'queued'
    | 'running'
    | 'waiting'
    | 'done'
    | 'failed'
    | 'cancelled'
    | 'partial'
    | 'unconfirmed'
  label: string
}

/** For a single request whose response confirms the named result. */
export function mutationFeedback(
  mutation: { isPending: boolean; isSuccess: boolean; isError: boolean },
  labels: { pending: string; success: string; error?: string },
): ButtonFeedback | undefined {
  if (mutation.isPending) return { phase: 'pending', label: labels.pending }
  if (mutation.isError)
    return { phase: 'failed', label: labels.error ?? 'Failed' }
  if (mutation.isSuccess) return { phase: 'done', label: labels.success }
  return undefined
}

const feedbackIcons = {
  pending: Clock,
  queued: Layers,
  running: LoaderCircle,
  waiting: Hourglass,
  done: Check,
  failed: CircleAlert,
  partial: CircleAlert,
  unconfirmed: CircleAlert,
  cancelled: X,
}

function feedbackDescription(label: string, description?: string) {
  if (!description) return label
  const verb = label.replace(/…$/, '')
  if (description === label || description.startsWith(verb + ' '))
    return description
  return `${label} · ${description}`
}

export function ButtonFeedbackLabel({
  feedback,
  children,
}: {
  feedback: ButtonFeedback
  children?: React.ReactNode
}) {
  const Icon = feedbackIcons[feedback.phase]
  const label = (
    <>
      <Icon className="ds-i" data-size="sm" aria-hidden="true" />
      <span>{feedback.label}</span>
    </>
  )
  if (children == null) return label
  return (
    <>
      <span className="ds-feedback-footprint" aria-hidden="true">
        {children}
      </span>
      <span className="ds-feedback-content">{label}</span>
    </>
  )
}

interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  icon?: boolean
  asChild?: boolean
  feedback?: ButtonFeedback
  hit?: 'touch'
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      className,
      variant = 'default',
      size = 'sm',
      icon = false,
      asChild = false,
      feedback,
      hit,
      children,
      ...props
    },
    ref,
  ) => {
    const Comp = asChild ? Slot : 'button'
    return (
      <Comp
        className={cn('ds-btn', className)}
        data-variant={variant === 'default' ? undefined : variant}
        data-size={size === 'sm' ? undefined : size}
        data-icon={icon ? '' : undefined}
        data-feedback={feedback?.phase}
        data-hit={hit}
        ref={ref}
        {...props}
        aria-label={
          feedback
            ? feedbackDescription(feedback.label, props['aria-label'])
            : props['aria-label']
        }
        title={
          feedback
            ? feedbackDescription(feedback.label, props.title)
            : props.title
        }
        aria-live={props['aria-live'] ?? (feedback ? 'polite' : undefined)}
        aria-busy={
          props['aria-busy'] ??
          (feedback?.phase === 'pending' ||
            feedback?.phase === 'running' ||
            undefined)
        }
      >
        {feedback && !asChild ? (
          <ButtonFeedbackLabel feedback={feedback}>
            {children}
          </ButtonFeedbackLabel>
        ) : (
          children
        )}
      </Comp>
    )
  },
)
Button.displayName = 'Button'

export { Button }
