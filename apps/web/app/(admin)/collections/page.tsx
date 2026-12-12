import { redirect } from 'next/navigation'
import {
  collectionRedirect,
  type CollectionSearchParams,
} from '@/utils/collection-redirects'

export default async function CollectionsPage({
  searchParams,
}: {
  searchParams: Promise<CollectionSearchParams>
}) {
  redirect(collectionRedirect(await searchParams))
}
