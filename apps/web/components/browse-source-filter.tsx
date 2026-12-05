import { BrowseFilterPill } from './browse-controls'

const label = 'Eligible for at least one source'

export function BrowseSourceFilter({
  checked,
  onChange,
}: {
  checked: boolean
  onChange: (value: boolean) => void
}) {
  return (
    <label className="ds-checkrow">
      <input
        className="ds-check"
        type="checkbox"
        checked={checked}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
      {label}
    </label>
  )
}

export function BrowseSourceFilterPill({ onRemove }: { onRemove: () => void }) {
  return (
    <BrowseFilterPill
      removeLabel={'Remove ' + label + ' filter'}
      onRemove={onRemove}
    >
      {label}
    </BrowseFilterPill>
  )
}
