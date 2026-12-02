const blockSize = 512

export type TarMember = { name: string; size: number }

export type TarMemberSink = {
  write: (chunk: Buffer) => Promise<void>
  end: () => Promise<void>
}

type ReaderState = {
  pending: Buffer
  header: Header | null
  remaining: number
  padding: number
  sink: TarMemberSink | null
  collected: Buffer[] | null
  nextName: string | null
  nextSize: number | null
  finished: boolean
}

type Header = {
  name: string
  size: number
  type: string
}

function text(block: Buffer, start: number, end: number) {
  const field = block.subarray(start, end)
  const terminator = field.indexOf(0)
  return field
    .subarray(0, terminator === -1 ? field.length : terminator)
    .toString('utf8')
}

function size(block: Buffer) {
  const field = block.subarray(124, 136)
  const first = field.at(0) ?? 0
  if ((first & 0x80) !== 0) {
    let value = 0n
    for (const [index, byte] of field.entries()) {
      value = (value << 8n) | BigInt(index === 0 ? byte & 0x7f : byte)
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Archive member is too large to read')
    }
    return Number(value)
  }
  const digits = text(block, 124, 136).trim()
  if (!/^[0-7]*$/.test(digits)) throw new Error('Invalid archive member size')
  return digits ? Number.parseInt(digits, 8) : 0
}

function parseHeader(block: Buffer): Header | null {
  if (block.every((byte) => byte === 0)) return null
  const prefix = text(block, 345, 500)
  const name = text(block, 0, 100)
  return {
    name: prefix ? `${prefix}/${name}` : name,
    size: size(block),
    type: text(block, 156, 157) || '0',
  }
}

/** Reads `length key=value\n` records from a POSIX extended header. */
export function parseExtendedHeader(body: Buffer) {
  const fields = new Map<string, string>()
  let offset = 0
  while (offset < body.length) {
    const space = body.indexOf(0x20, offset)
    if (space === -1) break
    const length = Number.parseInt(
      body.subarray(offset, space).toString('utf8'),
      10,
    )
    if (!Number.isSafeInteger(length) || length <= 0) break
    const record = body
      .subarray(space + 1, offset + length - 1)
      .toString('utf8')
    const separator = record.indexOf('=')
    if (separator !== -1) {
      fields.set(record.slice(0, separator), record.slice(separator + 1))
    }
    offset += length
  }
  return fields
}

/**
 * Streams the regular files of an uncompressed tar archive in archive order.
 * `open` returns a sink for a member, or null to skip it.
 */
export async function readTarMembers(
  source: AsyncIterable<Uint8Array>,
  open: (member: TarMember) => Promise<TarMemberSink | null>,
) {
  const state: ReaderState = {
    pending: Buffer.alloc(0),
    header: null,
    remaining: 0,
    padding: 0,
    sink: null,
    collected: null,
    nextName: null,
    nextSize: null,
    finished: false,
  }

  const startMember = async (parsed: Header) => {
    state.header = parsed
    state.remaining = parsed.size
    state.padding = (blockSize - (parsed.size % blockSize)) % blockSize
    if (parsed.type === 'x' || parsed.type === 'g' || parsed.type === 'L') {
      state.collected = []
      return
    }
    const name = state.nextName ?? parsed.name
    if (state.nextSize !== null) {
      state.remaining = state.nextSize
      state.padding = (blockSize - (state.nextSize % blockSize)) % blockSize
    }
    state.nextName = null
    state.nextSize = null
    state.sink =
      parsed.type === '0' || parsed.type === '7'
        ? await open({ name, size: state.remaining })
        : null
  }

  const finishMember = async () => {
    if (state.header && state.collected) {
      const body = Buffer.concat(state.collected)
      if (state.header.type === 'L') {
        state.nextName = text(body, 0, body.length)
      } else if (state.header.type === 'x') {
        const fields = parseExtendedHeader(body)
        state.nextName = fields.get('path') ?? state.nextName
        const extendedSize = fields.get('size')
        if (extendedSize !== undefined && /^\d+$/.test(extendedSize)) {
          state.nextSize = Number(extendedSize)
        }
      }
    }
    if (state.sink) await state.sink.end()
    state.header = null
    state.sink = null
    state.collected = null
  }

  for await (const chunk of source) {
    if (state.finished) continue
    state.pending = state.pending.length
      ? Buffer.concat([state.pending, chunk])
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    for (;;) {
      if (!state.header) {
        if (state.padding > 0) {
          const skipped = Math.min(state.padding, state.pending.length)
          state.pending = state.pending.subarray(skipped)
          state.padding -= skipped
          if (state.padding > 0) break
        }
        if (state.pending.length < blockSize) break
        const parsed = parseHeader(state.pending.subarray(0, blockSize))
        state.pending = state.pending.subarray(blockSize)
        if (!parsed) {
          state.finished = true
          break
        }
        await startMember(parsed)
        if (state.remaining === 0) await finishMember()
        continue
      }
      if (state.pending.length === 0) break
      const body = state.pending.subarray(
        0,
        Math.min(state.remaining, state.pending.length),
      )
      state.pending = state.pending.subarray(body.length)
      state.remaining -= body.length
      if (state.collected) state.collected.push(Buffer.from(body))
      else if (state.sink) await state.sink.write(body)
      if (state.remaining === 0) await finishMember()
    }
  }
  if (state.header || (!state.finished && state.pending.length > 0)) {
    throw new Error('Archive ended inside a member')
  }
}
