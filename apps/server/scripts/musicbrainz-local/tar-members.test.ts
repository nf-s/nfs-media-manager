import { describe, expect, it } from 'vitest'
import { readTarMembers, type TarMember } from './tar-members'

function header(name: string, size: number, type = '0') {
  const block = Buffer.alloc(512)
  block.write(name, 0, 100, 'utf8')
  block.write(size.toString(8).padStart(11, '0'), 124, 12, 'utf8')
  block.write(type, 156, 1, 'utf8')
  return block
}

function member(name: string, body: string, type = '0') {
  const content = Buffer.from(body, 'utf8')
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512)
  return Buffer.concat([header(name, content.length, type), content, padding])
}

async function* chunks(archive: Buffer, size: number) {
  for (let offset = 0; offset < archive.length; offset += size) {
    yield archive.subarray(offset, offset + size)
  }
}

async function read(
  archive: Buffer,
  chunkSize: number,
  skip = new Set<string>(),
) {
  const seen: { member: TarMember; body: string }[] = []
  await readTarMembers(chunks(archive, chunkSize), (member) => {
    if (skip.has(member.name)) return Promise.resolve(null)
    const parts: Buffer[] = []
    return Promise.resolve({
      write: (chunk) => {
        parts.push(Buffer.from(chunk))
        return Promise.resolve()
      },
      end: () => {
        seen.push({ member, body: Buffer.concat(parts).toString('utf8') })
        return Promise.resolve()
      },
    })
  })
  return seen
}

const large = 'row\t1\n'.repeat(400)
const archive = Buffer.concat([
  member('TIMESTAMP', '2026-01-01 00:00:00+00'),
  header('mbdump', 0, '5'),
  member('mbdump/artist', large),
  member('mbdump/empty', ''),
  member('mbdump/url', '1\thttps://example.test/a\n'),
  Buffer.alloc(1024),
])

describe('readTarMembers', () => {
  it.each([1, 7, 512, 513, 65536])(
    'reads members in order from %i-byte chunks',
    async (chunkSize) => {
      expect(await read(archive, chunkSize)).toEqual([
        {
          member: { name: 'TIMESTAMP', size: 22 },
          body: '2026-01-01 00:00:00+00',
        },
        { member: { name: 'mbdump/artist', size: large.length }, body: large },
        { member: { name: 'mbdump/empty', size: 0 }, body: '' },
        {
          member: { name: 'mbdump/url', size: 25 },
          body: '1\thttps://example.test/a\n',
        },
      ])
    },
  )

  it('skips members without a sink', async () => {
    const names = (await read(archive, 100, new Set(['mbdump/artist']))).map(
      (entry) => entry.member.name,
    )
    expect(names).toEqual(['TIMESTAMP', 'mbdump/empty', 'mbdump/url'])
  })

  it('applies an extended header path to the next member', async () => {
    const record = '25 path=mbdump/long_name\n'
    const extended = Buffer.concat([
      member('PaxHeader', record, 'x'),
      member('short', 'body'),
      Buffer.alloc(1024),
    ])
    expect(await read(extended, 64)).toEqual([
      { member: { name: 'mbdump/long_name', size: 4 }, body: 'body' },
    ])
  })

  it('rejects an archive that ends inside a member', async () => {
    await expect(
      read(archive.subarray(0, 1024 + 512 + 100), 64),
    ).rejects.toThrow('Archive ended inside a member')
  })
})
