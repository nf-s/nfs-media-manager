'use client'

import { Button } from '@repo/ui/components/ui/button'
import { Section } from '@repo/ui/components/ds/facts'
import { Progress } from '@repo/ui/components/ds/meter'
import { Segmented } from '@repo/ui/components/ds/segmented'
import { formatCount, formatDateTime } from '@repo/ui/lib/format'
import { retryDeviceStore } from '@/utils/device-store/bootstrap'
import type { StoreError } from '@/utils/device-store/protocol'
import {
  setDeviceStoreSetting,
  useDeviceStoreSetting,
  type DeviceStoreSetting as Setting,
} from '@/utils/device-store/setting'
import {
  useDeviceStoreStatus,
  type DeviceStoreStatus,
  type FillFigures,
} from '@/utils/device-store/status'

const options: { value: Setting; label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'on', label: 'On' },
]

/** One fixed sentence per failure; exception text is never shown. */
export const storeErrorText: Record<StoreError, string> = {
  'version-mismatch':
    "The server's library rows do not match this page's version. Reloading may fix it.",
  'not-loaded': "The copy's code could not be loaded.",
  'storage-unavailable': 'This browser cannot store the copy.',
  'storage-full': 'Storage in this browser is full.',
  unreadable:
    'The copy could not be read. Retry deletes it and fills it again.',
  'removal-failed': 'The browser could not delete the library copy.',
  unreachable: 'The server could not be reached.',
  failed: 'The copy could not be updated.',
}

/** Rows saved, of the total when known; saved never exceeds the total shown. */
function fillCount({ rows, total }: FillFigures): string {
  return total === null
    ? formatCount(rows)
    : `${formatCount(rows)} of ${formatCount(Math.max(total, rows))}`
}

/** The fill's figures the line states, when the copy is filling or a fill failed. */
function shownFill(
  setting: Setting,
  status: DeviceStoreStatus,
): FillFigures | undefined {
  if (setting === 'off') return undefined
  if (status.state === 'filling') return status
  if (status.state === 'error') return status.fill
  return undefined
}

/** The state line under the setting (DEVICE-42). */
export function deviceStoreStatusText(
  setting: Setting,
  status: DeviceStoreStatus,
): string {
  if (
    setting === 'off' &&
    status.state === 'error' &&
    status.error === 'removal-failed'
  )
    return storeErrorText[status.error]
  if (setting === 'off')
    return 'When on, Browse pages read a copy of the library saved in this browser.'
  switch (status.state) {
    case 'off':
    case 'starting':
      return 'Opening the copy…'
    case 'unavailable':
      return 'Not available in this browser. Browse pages read from the server.'
    case 'other-tab':
      return 'Another tab holds the copy. This tab reads from the server.'
    case 'waiting-for-feed':
      return 'The server is still preparing the copy. Browse pages read from the server until it is ready.'
    case 'filling':
      return `Filling: ${fillCount(status)} rows saved. Browse pages read from the server until it is full.`
    case 'ready':
      return status.failed === undefined
        ? `Ready. Last synced ${formatDateTime(status.syncedAt)}.`
        : `Ready. Last synced ${formatDateTime(status.syncedAt)}. The last sync failed. ${storeErrorText[status.failed]}`
    case 'error':
      return status.fill === undefined
        ? `${storeErrorText[status.error]} Browse pages read from the server.`
        : `${storeErrorText[status.error]} ${fillCount(status.fill)} rows are saved. Browse pages read from the server.`
    case 'signed-out':
      return 'Signed out.'
  }
}

/** The state line, the fill's progress when its total is known, and Retry after a failure. */
export function DeviceStoreState({
  setting,
  status,
}: {
  setting: Setting
  status: DeviceStoreStatus
}) {
  const fill = shownFill(setting, status)
  return (
    <>
      <p className="ds-help" role="status">
        {deviceStoreStatusText(setting, status)}
      </p>
      {fill !== undefined && fill.total !== null && (
        <Progress
          done={fill.rows}
          total={Math.max(fill.total, fill.rows)}
          compact
        />
      )}
      {setting === 'on' && status.state === 'error' && (
        <Button size="md" onClick={retryDeviceStore}>
          Retry
        </Button>
      )}
    </>
  )
}

/** Whether Browse pages read the copy of the library saved in this browser. */
export function DeviceStoreSetting() {
  const setting = useDeviceStoreSetting()
  const status = useDeviceStoreStatus()
  return (
    <Section title="Library copy" note="Saved in this browser">
      <Segmented
        label="Library copy"
        value={setting}
        options={options}
        onChange={setDeviceStoreSetting}
      />
      <DeviceStoreState setting={setting} status={status} />
    </Section>
  )
}
