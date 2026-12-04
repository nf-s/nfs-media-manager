import { z } from 'zod'
import {
  MusicBrainzLocalLookupUnavailableReasonSchema,
  MusicBrainzLocalRecordingIdentifiersSchema,
} from './musicbrainz-local'

export const TRACK_RECORDING_LOOKUP_SOURCE =
  'musicbrainz-local-recording-lookup'

export const TrackRecordingLookupEvidenceSchema = z.object({
  status: z.enum([
    'confirmed',
    'name',
    'conflict',
    'incomplete',
    'unavailable',
    'unmatched',
  ]),
  reason: MusicBrainzLocalLookupUnavailableReasonSchema.nullable(),
  recordings: z.array(MusicBrainzLocalRecordingIdentifiersSchema),
  exportName: z.string().nullable(),
  snapshotId: z.string().min(1),
})
export type TrackRecordingLookupEvidence = z.infer<
  typeof TrackRecordingLookupEvidenceSchema
>
