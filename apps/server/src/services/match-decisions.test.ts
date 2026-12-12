import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db', () => ({ db: {} }))

import {
  candidatesFromDiagnostics,
  matchCandidate,
  matchIdentity,
} from './match-decisions'

describe('stored identities and candidates', () => {
  it('trims, drops empty credits, cuts over-long text and reads a year from a date', () => {
    expect(
      matchIdentity({
        title: `  ${'t'.repeat(1200)} `,
        credits: [' First ', '', null, undefined, 'Second'],
        year: '2014-03-02',
      }),
    ).toEqual({
      title: 't'.repeat(1000),
      credits: ['First', 'Second'],
      year: 2014,
    })
    expect(matchIdentity({ title: ' ', year: new Date('1999-10-01') })).toEqual(
      { title: null, credits: [], year: 1999 },
    )
    expect(matchIdentity({ year: 'unknown' }).year).toBeNull()
    expect(matchIdentity({ year: 20140 }).year).toBeNull()
  })

  it('keeps only http links and turns numeric identifiers into text', () => {
    expect(
      matchCandidate(3, {
        externalId: 766,
        title: 'Fixture Album',
        url: 'javascript:alert(1)',
        credits: ['Fixture Artist'],
        year: 2014,
        type: 'Album',
      }),
    ).toEqual({
      rank: 3,
      referenceType: null,
      externalId: '766',
      title: 'Fixture Album',
      credits: ['Fixture Artist'],
      year: 2014,
      type: 'Album',
      url: null,
      reason: null,
      plausible: null,
    })
    expect(
      matchCandidate(1, { url: ' https://example.test/release/1 ' }).url,
    ).toBe('https://example.test/release/1')
  })
})

describe('candidates a job kept', () => {
  it('reads the shared list when a lookup recorded one', () => {
    expect(
      candidatesFromDiagnostics([
        { stage: 'artist.candidates', evidence: { candidates: [] } },
        {
          stage: 'match.candidates',
          evidence: {
            reason: 'year-mismatch',
            candidates: [
              {
                referenceType: 'release-group',
                externalId: 'fixture-group',
                title: 'Fixture Album',
                credits: ['Fixture Artist'],
                year: 2013,
                type: 'Album',
                url: 'https://example.test/group/fixture-group',
                reason: 'year-mismatch',
                plausible: true,
                account: 'not-copied',
              },
              'not a candidate',
            ],
          },
        },
      ]),
    ).toEqual({
      reasonCode: 'year-mismatch',
      candidates: [
        {
          rank: 1,
          referenceType: 'release-group',
          externalId: 'fixture-group',
          title: 'Fixture Album',
          credits: ['Fixture Artist'],
          year: 2013,
          type: 'Album',
          url: 'https://example.test/group/fixture-group',
          reason: 'year-mismatch',
          plausible: true,
        },
      ],
    })
  })

  it('reads an album lookup’s release.match queries once per group with the overall reason', () => {
    const result = candidatesFromDiagnostics([
      {
        stage: 'release.match',
        evidence: {
          reason: 'title-mismatch',
          queries: [
            {
              tier: 'artist',
              candidateCount: 2,
              candidates: [
                {
                  groupId: 101,
                  title: 'Fixture Album (Native Title)',
                  year: 2014,
                  releaseType: 'Album',
                  artist: 'Fixture Artist',
                },
                { groupId: 102, title: 'Another Album' },
              ],
            },
            {
              tier: 'title',
              candidateCount: 1,
              candidates: [
                { groupId: 101, title: 'Fixture Album (Native Title)' },
              ],
            },
          ],
        },
      },
    ])
    expect(result.reasonCode).toBe('title-mismatch')
    expect(result.candidates).toEqual([
      {
        rank: 1,
        referenceType: 'group',
        externalId: '101',
        title: 'Fixture Album (Native Title)',
        credits: ['Fixture Artist'],
        year: 2014,
        type: 'Album',
        url: null,
        reason: null,
        plausible: null,
      },
      {
        rank: 2,
        referenceType: 'group',
        externalId: '102',
        title: 'Another Album',
        credits: [],
        year: null,
        type: null,
        url: null,
        reason: null,
        plausible: null,
      },
    ])
  })

  it('reads the last artist list and every indexed search, capped, and nothing from other diagnostics', () => {
    expect(
      candidatesFromDiagnostics([
        {
          stage: 'artist.candidates',
          evidence: { candidates: [{ id: 'first', name: 'Earlier' }] },
        },
        {
          stage: 'artist.stored-candidates',
          evidence: {
            candidates: [
              { id: 'second', name: 'Later' },
              { id: '', name: 'x' },
            ],
          },
        },
      ]).candidates,
    ).toMatchObject([
      {
        rank: 1,
        referenceType: 'artist',
        externalId: 'second',
        title: 'Later',
      },
    ])
    const searches = Array.from({ length: 4 }, (_, search) => ({
      stage: 'serply.search',
      evidence: {
        candidates: Array.from({ length: 20 }, (_, index) => ({
          index,
          reason: 'artist-mismatch',
          response: {
            title: `Result ${search}-${index}`,
            link: `https://example.test/release/${search}-${index}`,
          },
        })),
      },
    }))
    const serply = candidatesFromDiagnostics(searches)
    expect(serply.reasonCode).toBeNull()
    expect(serply.candidates).toHaveLength(50)
    expect(serply.candidates?.[49]).toMatchObject({
      rank: 50,
      referenceType: 'rym-url',
      externalId: 'https://example.test/release/2-9',
      reason: 'artist-mismatch',
    })
    expect(
      candidatesFromDiagnostics([
        { stage: 'serply.response', evidence: { status: 200 } },
        null,
        'text',
      ]),
    ).toEqual({ reasonCode: null, candidates: null })
  })
})
