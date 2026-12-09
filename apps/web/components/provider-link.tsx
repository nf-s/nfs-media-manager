import Link from 'next/link'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { useProviderLogoUrl } from './provider-icons'

/** A provider's logo and name, linking to its provider page. */
export function ProviderLink({ id, name }: { id: string; name: string }) {
  const logoUrl = useProviderLogoUrl()
  return (
    <span className="ds-cell-id">
      <ProviderMark name={name} src={logoUrl(id)} hidden />
      <Link href={`/providers/${encodeURIComponent(id)}`}>{name}</Link>
    </span>
  )
}
