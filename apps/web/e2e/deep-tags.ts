/**
 * An invented tag tree the size of a real one: nine levels, most tags on
 * levels three to five, and names up to 39 characters. Every name is made
 * from the word lists below.
 */

export type DeepTag = {
  key: string
  name: string
  parent?: string
  /** From 0. */
  level: number
}

const leads = [
  'Northern',
  'Progressive',
  'Experimental',
  'Instrumental',
  'Psychedelic',
  'Contemporary',
  'Electroacoustic',
  'Neotraditional',
  'Underground',
  'Minimal',
  'Atmospheric',
  'Coastal',
  'Industrial',
  'Lo-Fi',
  'Symphonic',
  'Melodic',
]
const middles = [
  '',
  'River',
  'Chamber',
  'Percussion',
  'Mountain',
  'Singer-Songwriter',
  'Broken',
  'Harbour',
  'Orchestral',
  'Glass',
]
const ends = [
  'House',
  'Folk',
  'Techno',
  'Jazz',
  'Ballads',
  'Dance Music',
  'Soundscapes',
  'Dub',
  'Pop',
  'Rock',
]

/** Tags on each level. */
const perLevel = [14, 130, 400, 440, 300, 130, 60, 30, 16]
export const longestDeepName = 39

export function deepTags(): DeepTag[] {
  const tags: DeepTag[] = []
  let parents: DeepTag[] = []
  let serial = 0
  for (const [level, size] of perLevel.entries()) {
    const added: DeepTag[] = []
    while (added.length < size) {
      const word = (list: string[], step: number) =>
        list[Math.floor(serial / step) % list.length]
      const name = [
        word(leads, 1),
        word(middles, leads.length),
        word(ends, leads.length * middles.length),
      ]
        .filter(Boolean)
        .join(' ')
      serial += 1
      if (name.length > longestDeepName) continue
      // Few parents hold many tags, as in a real tree.
      const parent = parents[(added.length * 7) % Math.ceil(parents.length / 2)]
      added.push({
        key: name.toLowerCase(),
        name,
        level,
        ...(parent ? { parent: parent.key } : {}),
      })
    }
    tags.push(...added)
    parents = added
  }
  return tags
}
