import { lcu } from './lcu.js'

export type RunePerk = { id: number; name: string; icon: string }
export type RuneSlot = { type: string; label: string; perks: RunePerk[] }
export type RuneStyle = {
  id: number
  name: string
  icon: string
  allowedSubStyles: number[]
  slots: RuneSlot[]
}

// Names for the stat shards, used only if the client gives no name for them.
const SHARD_NAMES: Record<number, string> = {
  5001: 'Health Scaling',
  5002: 'Armor',
  5003: 'Magic Resist',
  5005: 'Attack Speed',
  5007: 'Ability Haste',
  5008: 'Adaptive Force',
  5010: 'Move Speed',
  5011: 'Health',
  5013: 'Tenacity and Slow Resist',
}

const STYLE_ORDER = [8000, 8100, 8200, 8300, 8400]

let treeCache: { at: number; tree: RuneStyle[] } | null = null

/** Rune trees, perks and stat shards, with names and icon paths from the client. */
export async function getRuneTree(): Promise<RuneStyle[]> {
  if (treeCache && Date.now() - treeCache.at < 30 * 60 * 1000) return treeCache.tree

  const [stylesRaw, perksRaw] = await Promise.all([
    lcu.get<any>('/lol-game-data/assets/v1/perkstyles.json'),
    lcu.get<any[]>('/lol-perks/v1/perks').catch(() => [] as any[]),
  ])

  const perkInfo = new Map<number, { name: string; icon: string }>()
  for (const p of perksRaw ?? []) {
    if (typeof p?.id === 'number') {
      perkInfo.set(p.id, { name: p.name ?? `#${p.id}`, icon: p.iconPath ?? '' })
    }
  }
  const perk = (id: number): RunePerk => {
    const info = perkInfo.get(id)
    return { id, name: info?.name ?? SHARD_NAMES[id] ?? `#${id}`, icon: info?.icon ?? '' }
  }

  const styles: RuneStyle[] = (stylesRaw?.styles ?? [])
    .filter((s: any) => STYLE_ORDER.includes(s?.id))
    .sort((a: any, b: any) => STYLE_ORDER.indexOf(a.id) - STYLE_ORDER.indexOf(b.id))
    .map((s: any) => ({
      id: s.id,
      name: s.name,
      icon: s.iconPath ?? '',
      allowedSubStyles: s.allowedSubStyles ?? [],
      slots: (s.slots ?? []).map((slot: any) => ({
        type: slot.type,
        label: slot.slotLabel ?? '',
        perks: (slot.perks ?? []).map(perk),
      })),
    }))
    .filter((s: RuneStyle) => s.slots.length > 0)

  if (styles.length) treeCache = { at: Date.now(), tree: styles }
  return styles
}

let phonePageId: number | null = null

export type RunePageInput = {
  name?: string
  pageId?: number
  primaryStyleId: number
  subStyleId: number
  selectedPerkIds: number[]
}

/** Make a full rune page and make it the active page. */
export async function applyRunePage(input: RunePageInput): Promise<{ id: number | null }> {
  const { primaryStyleId, subStyleId, selectedPerkIds } = input
  if (!Number.isInteger(primaryStyleId) || !Number.isInteger(subStyleId)) {
    throw new Error('Primary and secondary rune trees are required')
  }
  if (primaryStyleId === subStyleId) throw new Error('Pick two different rune trees')
  if (!Array.isArray(selectedPerkIds) || selectedPerkIds.some((id) => !Number.isInteger(id))) {
    throw new Error('Rune ids must be numbers')
  }
  if (selectedPerkIds.length !== 9) throw new Error('A rune page needs 9 runes')

  const pageId = Number.isInteger(input.pageId) ? (input.pageId as number) : null

  // Work out the name to keep on the page.
  let name = (input.name ?? '').trim().slice(0, 25)
  if (pageId !== null && !name) {
    const pages = await lcu.get<any[]>('/lol-perks/v1/pages').catch(() => [] as any[])
    const existing = (pages ?? []).find((p: any) => p?.id === pageId)
    if (typeof existing?.name === 'string') name = existing.name.trim().slice(0, 25)
  }
  if (!name) name = 'Phone runes'

  let id: number | null = pageId

  if (pageId !== null) {
    // Update the selected page in place, so no new page is created.
    await lcu.put(`/lol-perks/v1/pages/${pageId}`, {
      id: pageId,
      name,
      primaryStyleId,
      subStyleId,
      selectedPerkIds,
      current: true,
    })
  } else {
    // No target page: make a new one, as before.
    if (phonePageId !== null) {
      await lcu.del(`/lol-perks/v1/pages/${phonePageId}`).catch(() => undefined)
      phonePageId = null
    }
    const page = await lcu.post<any>('/lol-perks/v1/pages', {
      name,
      primaryStyleId,
      subStyleId,
      selectedPerkIds,
      current: true,
    })
    id = typeof page?.id === 'number' ? page.id : null
    if (id !== null) phonePageId = id
  }

  if (id !== null) {
    await lcu.put('/lol-perks/v1/currentpage', id).catch(() => undefined)
  }
  return { id }
}
