import { describe, expect, it } from 'vitest'
import {
  JsonValueSchema,
  MatchCandidatesEvidenceSchema,
  matchCandidatesDiagnostic,
} from '@repo/media-plugin-sdk'
import { createJobDiagnostics, sanitizeJobDiagnostic } from './job-diagnostics'

describe('bounded job diagnostics', () => {
  it.each(['lookup', 'serply.response'])(
    'redacts nested credential keys and resolved values without mutating input (%s)',
    (stage) => {
      const secret = 'fixture/key+value'
      const evidence = {
        response: {
          ApiKey: 'unknown-key',
          nested: [{ session_id: 'session-value' }],
        },
        headers: { 'X-Custom': 'opaque-header', Accept: 'application/json' },
        notes: [secret, encodeURIComponent(secret), `Bearer unlisted-token`],
        text: 'Cookie: first=one; second=two\nAuthorization: Basic opaque',
        url: 'https://user:pass@fixture.invalid/path?custom-credential=hidden#private',
        expectedYear: 2022,
      }
      const result = sanitizeJobDiagnostic({ stage, evidence }, [secret])
      expect(result).toMatchObject({
        stage,
        evidence: {
          response: {
            ApiKey: '[REDACTED]',
            nested: [{ session_id: '[REDACTED]' }],
          },
          headers: '[REDACTED]',
          url: 'https://fixture.invalid/path',
          expectedYear: 2022,
        },
      })
      const serialized = JSON.stringify(result)
      for (const value of [
        secret,
        encodeURIComponent(secret),
        'unknown-key',
        'session-value',
        'opaque-header',
        'unlisted-token',
        'first=one',
        'second=two',
        'opaque',
        'user:pass',
        'hidden',
        'private',
      ])
        expect(serialized).not.toContain(value)
      expect(evidence.headers['X-Custom']).toBe('opaque-header')
    },
  )

  it('redacts secrets in keys and embedded URLs, retaining only safe paths', () => {
    const result = sanitizeJobDiagnostic(
      {
        stage: 'lookup',
        evidence: {
          'the-hidden-value':
            'GET https://fixture.invalid/path?token=another-value and https://fixture.invalid/next?x=also-secret',
          'x-api-key': 'unlisted-value',
          credentials: { arbitrary: 'not-known-to-host' },
        },
      },
      ['hidden-value'],
    )
    const serialized = JSON.stringify(result)
    for (const value of [
      'hidden-value',
      'another-value',
      'also-secret',
      'unlisted-value',
      'not-known-to-host',
    ])
      expect(serialized).not.toContain(value)
    expect(serialized).toContain('https://fixture.invalid/path')
  })

  it('redacts URL-valued and numeric credentials before rewriting URLs or truncating text', () => {
    const secret = 'https://private.invalid/secret-path?key=secret-query'
    const result = sanitizeJobDiagnostic(
      {
        stage: 'lookup',
        evidence: {
          text: `before ${secret} after`,
          number: 12345,
          key: 'unlisted-key',
        },
      },
      [secret, '12345'],
    )
    expect(result).toMatchObject({
      evidence: {
        text: 'before [REDACTED] after',
        number: '[REDACTED]',
        key: '[REDACTED]',
      },
    })
  })

  it('validates untrusted envelopes and converts non-JSON leaves without invoking them', () => {
    for (const value of [
      null,
      [],
      {},
      { stage: '' },
      { stage: 'x' },
      { stage: 'x'.repeat(81), evidence: {} },
    ])
      expect(sanitizeJobDiagnostic(value, [])).toBeNull()
    const cyclic: Record<string, unknown> = { good: true }
    cyclic['self'] = cyclic
    const unsafe = Object.defineProperty({}, 'value', {
      get() {
        throw new Error('Must not read accessor')
      },
      enumerable: true,
    })
    const result = sanitizeJobDiagnostic(
      {
        stage: 'lookup',
        evidence: {
          cyclic,
          unsafe,
          bigint: 10n,
          date: new Date(),
          nan: NaN,
          infinity: Infinity,
          missing: undefined,
          callable: () => 'secret',
        },
      },
      [],
    )
    expect(result).toMatchObject({
      evidence: {
        cyclic: { good: true, self: '[circular]' },
        unsafe: { value: '[invalid-json]' },
        bigint: '[invalid-json]',
        date: '[invalid-json]',
        nan: '[invalid-json]',
        infinity: '[invalid-json]',
        missing: '[invalid-json]',
        callable: '[invalid-json]',
      },
    })
    expect(JsonValueSchema.safeParse(result).success).toBe(true)
  })

  it('caps depth, breadth, strings and UTF-8 bytes while retaining small evidence', () => {
    let deep: unknown = { final: 'never-retain' }
    for (let index = 0; index < 10000; index++) deep = { next: deep }
    const result = sanitizeJobDiagnostic(
      {
        stage: 'lookup',
        evidence: {
          reason: 'identity-mismatch',
          deep,
          many: Array.from({ length: 1000 }, (_, index) => ({
            index,
            text: '🎬'.repeat(1000),
          })),
          huge: 'x'.repeat(20000),
        },
      },
      [],
    )
    expect(result).toMatchObject({ evidence: { reason: 'identity-mismatch' } })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8192)
    expect(JSON.stringify(result)).not.toContain('never-retain')
    expect(JSON.stringify(result)).toContain('[truncated]')
    expect(JsonValueSchema.safeParse(result).success).toBe(true)
  })

  it('omits oversized strings rather than leaking a partially truncated credential', () => {
    const secret = 'secret'.repeat(4000)
    const result = sanitizeJobDiagnostic(
      { stage: 'lookup', evidence: { text: secret } },
      [secret],
    )
    expect(result).toMatchObject({
      evidence: { text: '[omitted oversized text]' },
    })
  })

  it('omits markup and private collection names from opt-in provider diagnostics', () => {
    const collector = createJobDiagnostics([], {
      protectProviderResponses: true,
    })
    collector.recordDiagnostic({
      stage: 'fixture.response',
      evidence: {
        html: '<form><input value="fixture-private"></form>',
        collages: [
          { id: 1, visibility: 'private', name: 'fixture-private-collage' },
          { id: 2, name: 'Public shared catalogue' },
        ],
      },
    })
    const [entry] = collector.snapshot()
    expect(entry).toMatchObject({
      evidence: {
        html: '[omitted markup diagnostic]',
        collages: [
          { id: 1, visibility: 'private' },
          { id: 2, name: 'Public shared catalogue' },
        ],
      },
    })
    expect(JSON.stringify(entry)).not.toContain('fixture-private')
  })

  it('bounds the whole collection, snapshots by value and never throws on malformed input', () => {
    const collector = createJobDiagnostics(['fixture-secret'])
    collector.recordDiagnostic({
      stage: 'lookup',
      evidence: { reason: 'not-found' },
    })
    const first = collector.snapshot()
    first.length = 0
    expect(collector.snapshot()).toHaveLength(1)
    collector.recordDiagnostic(
      new Proxy(
        {},
        {
          get() {
            throw new Error('untrusted')
          },
        },
      ),
    )
    for (let index = 0; index < 30; index++)
      collector.recordDiagnostic({
        stage: 'lookup',
        evidence: Array(20).fill('🎬'.repeat(1000)),
      })
    const snapshot = collector.snapshot()
    expect(snapshot.length).toBeLessThanOrEqual(14)
    expect(snapshot.at(-1)).toEqual({
      stage: 'diagnostics.truncated',
      evidence: true,
    })
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(
      384 * 1024,
    )
    expect(JsonValueSchema.safeParse(snapshot).success).toBe(true)
  })

  it('caps many small diagnostics and sanitizes at recording rather than snapshot time', () => {
    const collector = createJobDiagnostics([])
    const evidence = { reason: 'before' }
    collector.recordDiagnostic({ stage: 'lookup', evidence })
    evidence.reason = 'after'
    for (let index = 0; index < 100; index++)
      collector.recordDiagnostic({ stage: 'lookup', evidence: index })
    expect(collector.snapshot()).toHaveLength(14)
    expect(collector.snapshot()[0]).toEqual({
      stage: 'lookup',
      evidence: { reason: 'before' },
    })
  })

  it('retains six response budgets, candidate summaries and the final decision', () => {
    const collector = createJobDiagnostics([])
    for (let attempt = 0; attempt < 6; attempt++) {
      const response = sanitizeJobDiagnostic(
        {
          stage: 'serply.response',
          evidence: { attempt, response: Array(100).fill('x'.repeat(4096)) },
        },
        [],
      )
      expect(response).not.toBeNull()
      collector.recordDiagnostic(response)
      collector.recordDiagnostic({
        stage: 'serply.search',
        evidence: Array(20).fill('x'.repeat(512)),
      })
    }
    collector.recordDiagnostic({
      stage: 'serply.selection',
      evidence: { reason: 'not-found' },
    })
    const snapshot = collector.snapshot()
    expect(snapshot).toHaveLength(13)
    expect(snapshot[0]).toMatchObject({
      stage: 'serply.response',
      evidence: { attempt: 0 },
    })
    expect(snapshot[2]).toMatchObject({
      stage: 'serply.response',
      evidence: { attempt: 1 },
    })
    expect(snapshot[8]).toMatchObject({
      stage: 'serply.response',
      evidence: { attempt: 4 },
    })
    expect(snapshot[10]).toMatchObject({
      stage: 'serply.response',
      evidence: { attempt: 5 },
    })
    expect(snapshot[12]).toMatchObject({ stage: 'serply.selection' })
    expect(JSON.stringify(snapshot)).not.toContain('diagnostics.truncated')
    expect(JSON.stringify(snapshot)).toContain('[truncated]')
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeGreaterThan(
      64 * 1024,
    )
    for (let attempt = 0; attempt < 8; attempt++)
      collector.recordDiagnostic({
        stage: 'serply.response',
        evidence: Array(100).fill('x'.repeat(4096)),
      })
    expect(collector.snapshot().at(-1)).toEqual({
      stage: 'diagnostics.truncated',
      evidence: true,
    })
    expect(
      Buffer.byteLength(JSON.stringify(collector.snapshot())),
    ).toBeLessThanOrEqual(384 * 1024)
  })

  it('keeps a full candidate list whole, with long identifiers and ordinary query parameters', () => {
    const link = (index: number) =>
      `https://provider.example/release/album/example-artist/${index}-${'a'.repeat(300)}/`
    const diagnostic = matchCandidatesDiagnostic({
      reason: 'title-mismatch',
      total: 143,
      candidates: Array.from({ length: 20 }, (_, index) => ({
        referenceType: 'url',
        externalId: link(index),
        title: `Example Album ${index}`,
        credits: ['Example Artist', 'Second Artist', 'Third Artist'],
        year: 2000 + index,
        type: 'Album',
        url: `${link(index)}?utm_source=fixture`,
        reason: 'title-mismatch',
        plausible: index < 2,
      })),
    })
    const safe = sanitizeJobDiagnostic(diagnostic, [])

    expect(JSON.stringify(safe)).not.toContain('[truncated]')
    const evidence = MatchCandidatesEvidenceSchema.parse(safe?.evidence)
    expect(evidence.candidates).toHaveLength(20)
    expect(evidence.candidates[19]).toEqual({
      referenceType: 'url',
      externalId: link(19),
      title: 'Example Album 19',
      credits: ['Example Artist', 'Second Artist', 'Third Artist'],
      year: 2019,
      type: 'Album',
      url: `${link(19)}?utm_source=fixture`,
      reason: 'title-mismatch',
      plausible: false,
    })
    expect(evidence).toMatchObject({ reason: 'title-mismatch', total: 143 })
  })

  it('keeps ordinary query parameters only in candidate URLs', () => {
    const address =
      'https://user:pass@provider.example/records.php?id=13&passkey=abc123&token=def456&page=2#top'
    const safe = sanitizeJobDiagnostic(
      matchCandidatesDiagnostic({
        reason: 'title-mismatch',
        candidates: [
          { referenceType: 'url', externalId: address, url: address },
          {
            referenceType: 'url',
            externalId: 'second',
            url: 'https://provider.example/records.php?id=14&code=secret-value',
          },
        ],
      }),
      ['secret-value'],
    )
    const evidence = MatchCandidatesEvidenceSchema.parse(safe?.evidence)
    expect(evidence.candidates[0]).toMatchObject({
      externalId: 'https://provider.example/records.php?id=13&page=2',
      url: 'https://provider.example/records.php?id=13&page=2',
    })
    expect(evidence.candidates[1]?.url).toContain('id=14&code=')
    expect(JSON.stringify(safe)).not.toContain('secret-value')

    const download =
      'https://provider.example/records.php?action=download&id=1&authkey=AAAA&session_pass=BBBB&page=2'
    const downloadEvidence = MatchCandidatesEvidenceSchema.parse(
      sanitizeJobDiagnostic(
        matchCandidatesDiagnostic({
          reason: 'title-mismatch',
          candidates: [
            { referenceType: 'url', externalId: download, url: download },
          ],
        }),
        [],
      )?.evidence,
    )
    const kept =
      'https://provider.example/records.php?action=download&id=1&page=2'
    expect(downloadEvidence.candidates[0]).toMatchObject({
      externalId: kept,
      url: kept,
    })

    expect(
      sanitizeJobDiagnostic(
        { stage: 'lookup', evidence: { url: address } },
        [],
      ),
    ).toEqual({
      stage: 'lookup',
      evidence: { url: 'https://provider.example/records.php' },
    })
  })

  it('redacts credentials in a candidate list like any other diagnostic', () => {
    const safe = sanitizeJobDiagnostic(
      matchCandidatesDiagnostic({
        candidates: [
          {
            referenceType: 'group',
            externalId: 'example-id',
            title: 'Example Album fixture-secret',
            url: 'https://user:pass@provider.example/group/example-id',
          },
        ],
      }),
      ['fixture-secret'],
    )

    expect(JSON.stringify(safe)).not.toContain('fixture-secret')
    expect(JSON.stringify(safe)).not.toContain('user:pass')
  })

  it('keeps the latest candidate list when the log is already full', () => {
    const collector = createJobDiagnostics([])
    const candidates = (reason: string) =>
      matchCandidatesDiagnostic({
        reason,
        candidates: [
          { referenceType: 'master', externalId: '1001', title: 'Example' },
        ],
      })
    collector.recordDiagnostic(candidates('first-query'))
    for (let index = 0; index < 100; index++)
      collector.recordDiagnostic({ stage: 'lookup', evidence: index })
    collector.recordDiagnostic(candidates('final'))

    const snapshot = collector.snapshot()
    expect(snapshot).toHaveLength(15)
    expect(snapshot[13]).toEqual({
      stage: 'diagnostics.truncated',
      evidence: true,
    })
    expect(snapshot[14]).toMatchObject({
      stage: 'match.candidates',
      evidence: { reason: 'final' },
    })
    expect(
      snapshot.filter((entry) =>
        JSON.stringify(entry).includes('"match.candidates"'),
      ),
    ).toHaveLength(1)
  })

  it('bounds a candidate list on top of a full log of responses', () => {
    const collector = createJobDiagnostics([])
    for (let attempt = 0; attempt < 14; attempt++)
      collector.recordDiagnostic({
        stage: 'serply.response',
        evidence: Array(100).fill('x'.repeat(4096)),
      })
    collector.recordDiagnostic({
      stage: 'match.candidates',
      evidence: {
        reason: 'oversized',
        candidates: Array(20).fill({
          externalId: 'x'.repeat(2000),
          title: 'x'.repeat(2000),
          url: `https://provider.example/${'x'.repeat(2000)}`,
        }),
      },
    })

    const snapshot = collector.snapshot()
    expect(snapshot.at(-1)).toMatchObject({ stage: 'match.candidates' })
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(
      (384 + 40) * 1024,
    )
  })

  it('bounds response depth, breadth, UTF-8 strings and numeric data explicitly', () => {
    let deep: unknown = { final: 'never-retain' }
    for (let index = 0; index < 20; index++) deep = { next: deep }
    const result = sanitizeJobDiagnostic(
      {
        stage: 'serply.response',
        evidence: {
          deep,
          text: '🎬'.repeat(3000),
          many: Array.from({ length: 100 }, () =>
            Array(100).fill(Number.MAX_VALUE),
          ),
        },
      },
      [],
    )
    const serialized = JSON.stringify(result)
    expect(serialized).toContain('[truncated]')
    expect(serialized).not.toContain('never-retain')
    expect(serialized).not.toContain('[omitted oversized diagnostic]')
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(48 * 1024)
    expect(JsonValueSchema.safeParse(result).success).toBe(true)
  })
})
