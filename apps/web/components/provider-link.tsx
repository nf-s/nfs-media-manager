import Link from 'next/link'
import { ProviderMark } from '@repo/ui/components/ds/pill'
import { providerLogoUrl } from '@/utils/provider-logos'

/** A provider's logo and name, linking to its provider page. */
export function ProviderLink({ id, name }: { id: string; name: string }) {
  return (
    <span className="ds-cell-id">
      <ProviderMark name={name} src={providerLogoUrl(id)} hidden />
      <Link href={`/providers/${encodeURIComponent(id)}`}>{name}</Link>
    </span>
  )
}
