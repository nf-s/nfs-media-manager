import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MATCH_CANDIDATES_BYTES,
  MATCH_CANDIDATES_LIMIT,
  MATCH_CANDIDATES_STAGE,
  MatchCandidatesEvidenceSchema,
  ProviderItemAmbiguousError,
  ProviderItemNeedsReviewError,
  ProviderItemNoIdentifierError,
  ProviderItemNotFoundError,
  isProviderItemNeedsReviewError,
  isProviderItemNoIdentifierError,
  matchCandidateInput,
  matchCandidatesDiagnostic,
  providerItemClassification,
  recordMatchCandidates,
} from '../dist/index.js'

describe('match candidates diagnostic', () => {
  it('builds the stored candidate shape from loosely shaped records', () => {
    const diagnostic = matchCandidatesDiagnostic({
      reason: ' year-mismatch ',
      total: 42,
      candidates: [
        {
          referenceType: 'release-group',
          externalId: 1001,
          title: '  Example Album  ',
          credits: ['Example Artist', '', null, '  Second Artist '],
          year: '2013-05-06',
          type: 'Album',
          url: 'https://provider.example/release-group/1001',
          reason: 'year-mismatch',
          plausible: false,
        },
        { externalId: 'example-two', title: 'Example Album', year: 2014 },
      ],
    })

    assert.equal(diagnostic.stage, MATCH_CANDIDATES_STAGE)
    assert.deepEqual(MatchCandidatesEvidenceSchema.parse(diagnostic.evidence), {
      reason: 'year-mismatch',
      total: 42,
      candidates: [
        {
          referenceType: 'release-group',
          externalId: '1001',
          title: 'Example Album',
          credits: ['Example Artist', 'Second Artist'],
          year: 2013,
          type: 'Album',
          url: 'https://provider.example/release-group/1001',
          reason: 'year-mismatch',
          plausible: false,
        },
        {
          referenceType: null,
          externalId: 'example-two',
          title: 'Example Album',
          credits: [],
          year: 2014,
          type: null,
          url: null,
          reason: null,
          plausible: null,
        },
      ],
    })
  })

  it('lists plausible records first, keeps one record per identifier and at most the limit', () => {
    const candidates = Array.from({ length: 30 }, (_, index) => ({
      referenceType: 'master',
      externalId: String(index + 1),
      title: `Example Album ${index + 1}`,
      plausible: index === 25 || index === 28,
    }))
    const { evidence } = matchCandidatesDiagnostic({
      candidates: [
        ...candidates,
        { referenceType: 'master', externalId: '1', title: 'Listed twice' },
      ],
    })

    assert.equal(evidence.candidates.length, MATCH_CANDIDATES_LIMIT)
    assert.deepEqual(
      evidence.candidates.slice(0, 3).map(({ externalId }) => externalId),
      ['26', '29', '1'],
    )
    assert.equal(
      evidence.candidates.filter(({ externalId }) => externalId === '1').length,
      1,
    )
    assert.equal(evidence.reason, null)
    assert.equal(evidence.total, null)
  })

  it('drops unusable values and records with neither an identifier nor a title', () => {
    const { evidence } = matchCandidatesDiagnostic({
      total: -1,
      candidates: [
        { referenceType: 'tmdb', reason: 'title-mismatch' },
        {
          externalId: 'example-id',
          year: 'unknown',
          url: 'javascript:alert(1)',
          plausible: 'yes',
        },
      ],
    })

    assert.equal(evidence.total, null)
    assert.deepEqual(evidence.candidates, [
      {
        referenceType: null,
        externalId: 'example-id',
        title: null,
        credits: [],
        year: null,
        type: null,
        url: null,
        reason: null,
        plausible: null,
      },
    ])
  })

  it('shortens the list from the end to stay within the byte budget', () => {
    const diagnostic = matchCandidatesDiagnostic({
      candidates: Array.from({ length: 20 }, (_, index) => ({
        referenceType: 'url',
        externalId: `https://provider.example/release/${index}/${'a'.repeat(1900)}`,
        url: `https://provider.example/release/${index}/${'a'.repeat(1900)}`,
        title: 'Example Album',
      })),
    })

    assert.ok(
      new TextEncoder().encode(JSON.stringify(diagnostic)).byteLength <=
        MATCH_CANDIDATES_BYTES,
    )
    assert.ok(diagnostic.evidence.candidates.length > 0)
    assert.ok(diagnostic.evidence.candidates.length < 20)
    assert.ok(
      diagnostic.evidence.candidates[0].externalId.startsWith(
        'https://provider.example/release/0/',
      ),
    )
    MatchCandidatesEvidenceSchema.parse(diagnostic.evidence)
  })

  it('converts a search candidate and records without changing the outcome', () => {
    const input = matchCandidateInput(
      {
        referenceType: 'album',
        externalId: 'example-album-id',
        title: 'Example Album',
        subtitle: 'Example Artist',
        releaseDate: '2014-02-03',
        url: 'https://provider.example/album/example-album-id',
      },
      { reason: 'several-matches', plausible: true, type: 'Album' },
    )
    const recorded = []
    recordMatchCandidates(
      { recordDiagnostic: (diagnostic) => recorded.push(diagnostic) },
      { reason: 'several-matches', candidates: [input] },
    )
    recordMatchCandidates(
      {
        recordDiagnostic() {
          throw new Error('Diagnostics are unavailable')
        },
      },
      { candidates: [input] },
    )
    recordMatchCandidates({}, { candidates: [input] })

    assert.equal(recorded.length, 1)
    assert.deepEqual(recorded[0].evidence.candidates, [
      {
        referenceType: 'album',
        externalId: 'example-album-id',
        title: 'Example Album',
        credits: ['Example Artist'],
        year: 2014,
        type: 'Album',
        url: 'https://provider.example/album/example-album-id',
        reason: 'several-matches',
        plausible: true,
      },
    ])
  })
})

describe('typed lookup endings', () => {
  it('classifies each typed ending and nothing else', async () => {
    const independent = await import('../dist/index.js?independent-endings')

    assert.equal(
      providerItemClassification(new ProviderItemNotFoundError('No match')),
      'not-found',
    )
    assert.equal(
      providerItemClassification(new ProviderItemAmbiguousError('Several')),
      'ambiguous',
    )
    assert.equal(
      providerItemClassification(
        new independent.ProviderItemNeedsReviewError('Details differ'),
      ),
      'needs-review',
    )
    assert.equal(
      providerItemClassification(
        new independent.ProviderItemNoIdentifierError('No reference'),
      ),
      'no-identifier',
    )
    assert.equal(
      isProviderItemNeedsReviewError(
        new ProviderItemNeedsReviewError('Details differ'),
      ),
      true,
    )
    assert.equal(
      isProviderItemNoIdentifierError(
        new ProviderItemNoIdentifierError('No reference'),
      ),
      true,
    )

    const named = new Error('Details differ')
    named.name = 'ProviderItemNeedsReviewError'
    const wrapped = new ProviderItemNeedsReviewError('Details differ')
    wrapped.cause = new Error('Request failed')
    for (const value of [
      undefined,
      null,
      'Details differ',
      new Error('Details differ'),
      named,
      wrapped,
      { name: 'ProviderItemNoIdentifierError', message: 'No reference' },
    ])
      assert.equal(providerItemClassification(value), null)
  })
})
