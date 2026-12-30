import { lcu } from './lcu.js'

export type Champion = { id: number; name: string; alias: string; icon: string }

export type SessionPlayer = {
  cellId: number
  isLocal: boolean
  summonerName: string
  championId: number
  championName: string
  assignedPosition: string
  championPickIntent: number
  spell1Id: number
  spell2Id: number
  /** 1 for the first pick of your team, 2 for the second, ... 0 when unknown. */
  pickIndex: number
}

export type Swap = {
  id: number
  cellId: number | null
  state: string
  fromName: string | null
  kind: 'position' | 'champion' | 'order'
  /** in: they asked you. out: you asked them. */
  direction: 'in' | 'out' | 'none'
}

export type PickStep = {
  cellId: number
  isMine: boolean
  name: string
  championId: number
  state: 'done' | 'now' | 'next'
}

/** The pick turns of the draft, in order. */
export type PickOrder = {
  /** Your team picks first or second in this draft. */
  side: 'first' | 'second' | ''
  /** Your next pick is your 1st, 2nd, ... of your picks. */
  myTurn: number | null
  mineCount: number
  steps: PickStep[]
}

export type LobbyMember = {
  summonerId: number
  name: string
  level: number
  icon: string
  isLeader: boolean
  ready: boolean
  isLocal: boolean
}

export type Lobby = {
  modeName: string
  queueId: number
  size: number
  maxSize: number
  members: LobbyMember[]
  /** You may start the search (party leader, right game setup). */
  canStart: boolean
  isSearching: boolean
  searchState: string
}

export type Spell = { id: number; name: string; icon: string }

export type BenchChampion = { championId: number; name: string; icon: string; isPriority: boolean }

export type Mode = {
  gameMode: string
  queueId: number
  mapId: number
  isAram: boolean
  isMayhem: boolean
  runesEnabled: boolean
}

export type Snapshot = {
  connected: boolean
  error: string | null
  phase: string
  summonerName: string
  mode: Mode
  readyCheck: { state: string; playerResponse: string; timer: number } | null
  lobby: Lobby | null
  champSelect: {
    phase: string
    timeLeftMs: number
    totalMs: number
    /** When timeLeftMs was read. The phone counts down from this moment. */
    timerAt: number
    localPlayerCellId: number
    myTeam: SessionPlayer[]
    theirTeam: SessionPlayer[]
    myAction: {
      id: number
      type: string
      championId: number
      completed: boolean
      isBan: boolean
      pickableIds: number[]
      /** PLANNING phase: you may choose, but you cannot lock in yet. */
      planning: boolean
    } | null
    /** First pick or second pick, and the order of all picks. */
    pickOrder: PickOrder
    /** The name of the turn now. A new turn starts a new timer. */
    turnKey: string
    /** Planning phase, no pick done yet: pick order can change. */
    canSwapOrder: boolean
    bans: { mine: number[]; theirs: number[] }
    swaps: Swap[]
    currentPageName: string
    benchEnabled: boolean
    bench: BenchChampion[]
    /** ARAM champion cards the client offers now: two, or three with a Blessed Card. */
    cards: BenchChampion[]
  } | null
  pages: { id: number; name: string; current: boolean; selectedPerkIds: number[] }[]
  champions: Champion[]
  spells: Spell[]
}

// ARAM: Mayhem queues. Runes are off there.
const MAYHEM_QUEUES = new Set([2400, 2401, 2403, 2405, 3240, 3270])

const DEFAULT_MODE: Mode = {
  gameMode: 'CLASSIC',
  queueId: 0,
  mapId: 0,
  isAram: false,
  isMayhem: false,
  runesEnabled: true,
}

const DEBUG_STATE = process.env.DEBUG === '1' || process.env.DEBUG === 'true'

/** Short time of day, so the log shows when the client was blind. */
export function stamp(): string {
  return new Date().toLocaleTimeString('en-GB', { hour12: false })
}

/**
 * The client streams the whole champion select session as an event. The GET can
 * answer 404 for a while (seen in a real draft), so keep the last event payload.
 */
export const sessionEvents: { at: number; data: any } = { at: 0, data: null }

export function noteSessionEvent(type: string, data: any) {
  if (type === 'Delete' || !data) {
    sessionEvents.data = null
    sessionEvents.at = 0
    return
  }
  sessionEvents.data = data
  sessionEvents.at = Date.now()
}

let championCache: { at: number; list: Champion[] } | null = null

export async function getChampions(): Promise<Champion[]> {
  if (championCache && Date.now() - championCache.at < 10 * 60 * 1000) return championCache.list
  const raw = await lcu.get<
    { id: number; name: string; alias: string; squarePortraitPath: string }[]
  >('/lol-game-data/assets/v1/champion-summary.json')
  const list = raw
    .filter((c) => c.id > 0)
    .map((c) => ({ id: c.id, name: c.name, alias: c.alias, icon: c.squarePortraitPath }))
    .sort((a, b) => a.name.localeCompare(b.name))
  championCache = { at: Date.now(), list }
  return list
}

type RawSpell = { id: number; name: string; iconPath?: string; gameModes?: string[] }
let spellCache: { at: number; list: RawSpell[] } | null = null

async function getAllSpells(): Promise<RawSpell[]> {
  if (spellCache && Date.now() - spellCache.at < 10 * 60 * 1000) return spellCache.list
  const raw = await lcu.get<RawSpell[]>('/lol-game-data/assets/v1/summoner-spells.json').catch(() => [])
  const list = (raw ?? []).filter(
    (s) => s && s.id > 0 && s.name && !/placeholder|disabled/i.test(s.name),
  )
  if (list.length) spellCache = { at: Date.now(), list }
  return list
}

// Used only if the client does not give the spell list.
const FALLBACK_SPELLS: Record<number, string> = {
  1: 'Cleanse',
  3: 'Exhaust',
  4: 'Flash',
  6: 'Ghost',
  7: 'Heal',
  11: 'Smite',
  12: 'Teleport',
  13: 'Clarity',
  14: 'Ignite',
  21: 'Barrier',
  32: 'Mark',
}
const FALLBACK_IDS = {
  aram: [4, 32, 13, 7, 14, 21, 6, 1, 3],
  mayhem: [4, 32, 13, 7, 14, 21, 6, 1],
  classic: [4, 14, 12, 11, 7, 3, 21, 6, 1],
}

/** Spells the client allows in this mode (ARAM and Mayhem have their own list). */
async function getSpells(mode: Mode, currentIds: number[] = []): Promise<Spell[]> {
  const all = await getAllSpells()
  const allowed = mode.isMayhem
    ? ['ARAM', 'KIWI', 'KIWI_JADE']
    : mode.isAram
      ? ['ARAM']
      : [mode.gameMode]

  let list = all
    .filter((s) => Array.isArray(s.gameModes) && s.gameModes.some((m) => allowed.includes(m)))
    .filter((s) => !(mode.isMayhem && s.id === 3)) // no Exhaust in Mayhem

  let spells: Spell[]
  if (list.length >= 2) {
    const order = mode.isAram ? [...FALLBACK_IDS.aram] : [...FALLBACK_IDS.classic]
    spells = list
      .map((s) => ({ id: s.id, name: s.name, icon: s.iconPath ?? '' }))
      .sort((a, b) => {
        const ia = order.indexOf(a.id)
        const ib = order.indexOf(b.id)
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.name.localeCompare(b.name)
      })
  } else {
    const ids = mode.isMayhem ? FALLBACK_IDS.mayhem : mode.isAram ? FALLBACK_IDS.aram : FALLBACK_IDS.classic
    spells = ids
      .filter((id) => !(mode.isMayhem && id === 3))
      .map((id) => ({ id, name: FALLBACK_SPELLS[id] ?? `#${id}`, icon: '' }))
  }

  // Always show the spells that are on the account now, even if the list is odd.
  for (const id of currentIds) {
    if (!id || spells.some((s) => s.id === id)) continue
    const known = all.find((s) => s.id === id)
    spells.push({ id, name: known?.name ?? FALLBACK_SPELLS[id] ?? `#${id}`, icon: known?.iconPath ?? '' })
  }
  return spells
}

function nameOf(champions: Champion[], championId: number): string {
  if (!championId) return ''
  return champions.find((c) => c.id === championId)?.name ?? `#${championId}`
}

function mapTeam(
  team: any[],
  localCellId: number,
  champions: Champion[],
): SessionPlayer[] {
  return (team ?? []).map((p) => ({
    cellId: p.cellId,
    isLocal: p.cellId === localCellId,
    summonerName: [p.gameName, p.tagLine].filter(Boolean).join('#') || 'Unknown',
    championId: p.championId ?? 0,
    championName: nameOf(champions, p.championId ?? 0),
    assignedPosition: p.assignedPosition ?? '',
    championPickIntent: p.championPickIntent ?? 0,
    spell1Id: p.spell1Id ?? 0,
    spell2Id: p.spell2Id ?? 0,
    pickIndex: 0,
  }))
}

const summonerCache = new Map<number, { at: number; name: string; level: number; iconId: number }>()

async function summonerInfo(
  summonerId: number,
  fallbackName: string,
  level: number,
  iconId: number,
): Promise<{ name: string; level: number; iconId: number }> {
  if (!summonerId) return { name: fallbackName, level, iconId }
  const hit = summonerCache.get(summonerId)
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit
  const raw = await tryGet<{ gameName?: string; tagLine?: string; displayName?: string; summonerLevel?: number; profileIconId?: number }>(
    `/lol-summoner/v1/summoners/${summonerId}`,
  )
  const name =
    [raw?.gameName, raw?.tagLine].filter(Boolean).join('#') || raw?.displayName || fallbackName || 'Player'
  const info = { name, level: raw?.summonerLevel ?? level, iconId: raw?.profileIconId ?? iconId }
  summonerCache.set(summonerId, { at: Date.now(), ...info })
  return info
}

function readLobbyMode(queueId: number, gameMode: string): string {
  if (MAYHEM_QUEUES.has(queueId) || gameMode === 'KIWI') return 'ARAM: Mayhem'
  if (queueId === 450 || gameMode === 'ARAM') return 'ARAM'
  if (gameMode === 'CLASSIC') return queueId ? 'Summoner\u2019s Rift' : 'Custom game'
  return gameMode || 'League'
}

async function readLobby(): Promise<Lobby | null> {
  const raw = await tryGet<any>('/lol-lobby/v2/lobby')
  if (!raw) return null
  const queueId = Number(raw.gameConfig?.queueId ?? 0)
  const membersRaw: any[] = Array.isArray(raw.members) ? raw.members : []
  const members: LobbyMember[] = await Promise.all(
    membersRaw.map(async (m) => {
      const info = await summonerInfo(Number(m.summonerId ?? 0), String(m.summonerName ?? ''), Number(m.summonerLevel ?? 0), Number(m.summonerIconId ?? 0))
      return {
        summonerId: Number(m.summonerId ?? 0),
        name: info.name,
        level: info.level,
        icon: info.iconId ? `/lol-game-data/assets/v1/profile-icons/${info.iconId}.jpg` : '',
        isLeader: Boolean(m.isLeader),
        ready: Boolean(m.ready),
        isLocal: Boolean(raw.localMember && m.puuid === raw.localMember.puuid),
      }
    }),
  )
  const search = await tryGet<{ searchState?: string; isCurrentlyInQueue?: boolean }>(
    '/lol-lobby/v2/lobby/matchmaking/search-state',
  )
  const searchState = String(search?.searchState ?? 'Invalid')
  const isSearching = Boolean(search?.isCurrentlyInQueue) || searchState === 'Searching'
  // The client has a button for this. Only the leader is allowed to press it.
  const canStart = Boolean(raw.localMember?.allowedStartActivity) && !isSearching

  return {
    modeName: readLobbyMode(queueId, String(raw.gameConfig?.gameMode ?? '')),
    queueId,
    size: members.length,
    maxSize: Number(raw.gameConfig?.maxLobbySize ?? 5),
    members,
    canStart,
    isSearching,
    searchState,
  }
}

type HeldTimer = { phase: string; value: number; at: number; total: number }
let heldTimer: HeldTimer | null = null
/** Counts the turns we have seen. The phone starts a new countdown when it changes. */
let turnSeq = 0
/** When a possible new turn (a higher number from the client) was first seen. */
let upSeenAt = 0
/** Every ban seen in this draft, so a banned champion never shows as a pick. */
let draftBans: { mine: Set<number>; theirs: Set<number> } | null = null

/**
 * The client sometimes sends 0 for the time left, mostly during bans. Keep the last
 * good number for the same phase and count it down here, so the phone never shows 0.
 * A new phase starts again from the length of that phase.
 */
const PHASE_NAMES: Record<string, string> = {
  PLANNING: 'planning',
  BAN_PICK: 'ban',
  FINALIZATION: 'final pick',
  GAME_STARTING: 'start',
}

/**
 * One timer for each turn of the draft. A new turn (a new ban, a new pick) starts
 * a new timer, and the timer never goes back up inside a turn: this stops the
 * seconds from jumping up and down.
 * The key is the phase only. The id of the action in progress changes and can come
 * and go between two reads, so it must not be in the key: that made a fresh turn
 * start again and again and the number flickered between the truth and 30.
 * At the start of a turn a fresh number from the client is exact, so use it. If the
 * client sends nothing usable, start from the length of the turn, less one second
 * for the delay between the client and this app.
 * A turn is never longer than a minute in a real draft, so a bigger number is the
 * length of the whole phase and is not the time left in this turn.
 */
const MAX_TURN_MS = 60000

/** Seconds with one decimal, for the timer log. */
const sec = (ms: number) => (Math.round(ms / 100) / 10).toFixed(1)

function readTimer(
  key: string,
  rawLeft: number,
  totalMs: number,
  rawTimer?: any,
): { left: number; total: number; at: number; turn: number } {
  const now = Date.now()
  if (!key) {
    heldTimer = null
    upSeenAt = 0
    return { left: 0, total: totalMs, at: now, turn: turnSeq }
  }
  const clientValue = rawLeft > 0 && rawLeft <= MAX_TURN_MS ? rawLeft : 0
  // The client fields, so an odd number can be traced to its source.
  const rawText = () => {
    const t = rawTimer ?? {}
    const clock = Number(t.internalNowInEpochMs ?? 0)
    const skew = clock ? Math.round((Date.now() - clock) / 100) / 10 : 0
    return `raw {adjusted ${t.adjustedTimeLeftInPhase ?? '-'} · timeLeftInPhase ${t.timeLeftInPhase ?? '-'} · total ${t.totalTimeInPhase ?? '-'} · phase ${t.phase ?? '-'} · clock age ${skew}s}`
  }
  if (!heldTimer || heldTimer.phase !== key) {
    // A new phase, or the first read of this draft. Take the client number when it is
    // usable, else the length of the turn less one second.
    const start = clientValue || Math.max(0, totalMs - 1000)
    heldTimer = { phase: key, value: start, at: now, total: Math.max(1000, start) }
    turnSeq++
    upSeenAt = 0
    console.log(
      `${stamp()} timer: ${key} starts at ${sec(start)}s (client ${sec(rawLeft)}s, turn ${sec(totalMs)}s) · turn ${turnSeq} · ${rawText()}`,
    )
    return { left: start, total: heldTimer.total, at: now, turn: turnSeq }
  }
  let left = Math.max(0, heldTimer.value - (now - heldTimer.at))
  if (clientValue > 0 && clientValue < left - 2500) {
    // The client is ahead of us: follow it down at once.
    console.log(`${stamp()} timer: follow the client down ${sec(left)}s -> ${sec(clientValue)}s`)
    heldTimer = { phase: key, value: clientValue, at: now, total: heldTimer.total }
    left = clientValue
    upSeenAt = 0
  } else if (clientValue > 0 && clientValue > left + 3000) {
    // A higher number in the same phase is either a new turn or a bad read. Take it
    // only when our count ran out, or when the next read shows it again. One odd
    // number alone must not move the timer.
    const confirmed = left <= 1500 || (upSeenAt > 0 && now - upSeenAt < 2500)
    if (confirmed) {
      console.log(`${stamp()} timer: new turn at ${sec(clientValue)}s (was ${sec(left)}s) · turn ${turnSeq + 1}`)
      heldTimer = { phase: key, value: clientValue, at: now, total: Math.max(heldTimer.total, clientValue) }
      left = clientValue
      turnSeq++
      upSeenAt = 0
    } else {
      console.log(
        `${stamp()} timer: client sends ${sec(clientValue)}s, we show ${sec(left)}s · wait for a second read · ${rawText()}`,
      )
      upSeenAt = now
    }
  } else {
    upSeenAt = 0
  }
  return { left, total: heldTimer.total, at: now, turn: turnSeq }
}

async function tryGet<T>(path: string): Promise<T | null> {
  try {
    return await lcu.get<T>(path)
  } catch {
    return null
  }
}

function readMode(gameflow: any): Mode {
  if (!gameflow) return DEFAULT_MODE
  const gameMode: string = gameflow?.map?.gameMode ?? 'CLASSIC'
  const mapId = Number(gameflow?.map?.id ?? 0)
  const queueId = Number(gameflow?.gameData?.queue?.id ?? 0)
  const isMayhem = MAYHEM_QUEUES.has(queueId) || gameMode === 'KIWI'
  const isAram = isMayhem || gameMode === 'ARAM' || mapId === 12
  return { gameMode, queueId, mapId, isAram, isMayhem, runesEnabled: !isMayhem }
}

export async function buildSnapshot(): Promise<Snapshot> {
  // The draft comes first: it is the most important part and it changes fastest.
  const [champions, liveSession] = await Promise.all([
    getChampions().catch(() => [] as Champion[]),
    tryGet<any>('/lol-champ-select/v1/session'),
  ])
  // Use the last session event if the GET did not answer (it answered 404 during real bans).
  // A draft event comes every second, so a session up to 3 minutes old is still this draft.
  const fresh = Date.now() - sessionEvents.at < 180000
  const session = liveSession ?? (fresh ? sessionEvents.data : null)

  const gameflow = await tryGet<any>('/lol-gameflow/v1/session')
  let phase: string | null = gameflow?.phase ?? null
  if (!phase) {
    phase = await tryGet<string>('/lol-gameflow/v1/gameflow-phase').catch(() => null)
  }
  // The cached champion list must not hide a closed client.
  if (!phase) {
    championCache = null
    throw new Error('the client did not answer. Check that it is open and logged in')
  }

  const summoner = await tryGet<{ displayName?: string; gameName?: string }>(
    '/lol-summoner/v1/current-summoner',
  )
  const readyRaw = await tryGet<{ state?: string; playerResponse?: string; timer?: number }>(
    '/lol-matchmaking/v1/ready-check',
  )
  const readyCheck = readyRaw
    ? { state: String(readyRaw.state ?? ''), playerResponse: String(readyRaw.playerResponse ?? ''), timer: Number(readyRaw.timer ?? 0) }
    : null
  const mode = readMode(gameflow)
  const lobby = await readLobby().catch(() => null)

  const [pages, currentPage] = await Promise.all([
    tryGet<any[]>('/lol-perks/v1/pages'),
    tryGet<{ id?: number; name?: string; isDeletable?: boolean }>('/lol-perks/v1/currentpage'),
  ])

  let champSelect: Snapshot['champSelect'] = null
  if (!session) {
    heldTimer = null
    draftBans = null
  }
  if (session) {
    const localCellId: number = session.localPlayerCellId ?? -1
    const myTeam = mapTeam(session.myTeam, localCellId, champions)
    const theirTeam = mapTeam(session.theirTeam, localCellId, champions)

    const actions: any[] = (session.actions ?? []).flat()
    const timerPhase = String(session.timer?.phase ?? '')

    // A ban is a ban only when its action is complete. The session ban lists can be
    // empty or late, so take the banned champion from every finished ban action too.
    // Keep them for the whole draft: a ban must never come back as a pick.
    if (!draftBans) draftBans = { mine: new Set<number>(), theirs: new Set<number>() }
    const myCells = new Set(myTeam.map((p) => p.cellId))
    for (const id of session.bans?.myTeamBans ?? []) if (Number(id) > 0) draftBans.mine.add(Number(id))
    for (const id of session.bans?.theirTeamBans ?? []) if (Number(id) > 0) draftBans.theirs.add(Number(id))
    for (const action of actions) {
      const bannedId = Number(action.championId ?? 0)
      if (action.completed !== true || bannedId <= 0) continue
      if (action.type !== 'ban') continue
      if (myCells.has(action.actorCellId)) draftBans.mine.add(bannedId)
      else draftBans.theirs.add(bannedId)
    }
    // The pick turns in order. The first one shows which team picks first.
    const pickActions = (session.actions ?? [])
      .filter((group: any) => Array.isArray(group))
      .flat()
      .filter((a: any) => a && a.type === 'pick')
    const pickSteps: PickStep[] = pickActions.map((a: any): PickStep => {
      const cellId = Number(a.actorCellId)
      const isMine = myCells.has(cellId)
      const player = myTeam.find((p) => p.cellId === cellId)
      return {
        cellId,
        isMine,
        name: isMine ? player?.summonerName ?? '' : '',
        championId: Number(a.championId ?? 0),
        state: a.completed === true ? 'done' : a.isInProgress ? 'now' : 'next',
      }
    })
    // The pick order of your team: 1st pick, 2nd pick, ... for each player.
    const myPickCells = pickSteps.filter((s) => s.isMine).map((s) => s.cellId)
    for (const p of myTeam) {
      const at = myPickCells.indexOf(p.cellId)
      p.pickIndex = at >= 0 ? at + 1 : 0
    }
    // Pick order swaps are open in planning, in bans, and in picks until your pick is locked.
    const myPickDone = pickSteps.some((s) => s.isMine && s.state === 'done')
    const orderPhaseOpen = timerPhase === 'PLANNING' || timerPhase === 'BAN_PICK'
    const canSwapOrder = orderPhaseOpen && !myPickDone && pickSteps.some((s) => s.state !== 'done')
    const myPickSteps = pickSteps.filter((s) => s.isMine)
    const nowPick = myPickSteps.findIndex((s) => s.state === 'now')
    const nextPick = nowPick >= 0 ? nowPick : myPickSteps.findIndex((s) => s.state === 'next')
    const pickOrder: PickOrder = {
      side: pickSteps.length ? (pickSteps[0].isMine ? 'first' : 'second') : '',
      myTurn: nextPick >= 0 ? nextPick + 1 : null,
      mineCount: myPickSteps.length,
      steps: pickSteps,
    }
    const bannedMine = draftBans.mine
    const bannedTheirs = draftBans.theirs
    const myPickAction =
      actions
        .filter((a) => a.actorCellId === localCellId && a.type === 'pick' && !a.completed)
        .sort((a, b) => Number(a.id) - Number(b.id))[0] ?? null
    let myAction = actions.find((a) => a.actorCellId === localCellId && a.isInProgress) ?? null
    let planning = false
    if (timerPhase === 'PLANNING' && myPickAction) {
      // The step before the bans. Show your pick, so you can hover it for your team.
      myAction = myPickAction
      planning = true
    } else if (!myAction) {
      // Not your turn yet: show your next ban or pick, so you can choose on the phone
      // and lock the moment your turn starts.
      const pending = actions
        .filter((a) => a.actorCellId === localCellId && !a.completed)
        .sort((a, b) => Number(a.id) - Number(b.id))
      myAction = pending[0] ?? null
      planning = Boolean(myAction)
    }
    const totalMs = Math.max(1000, Number(session.timer?.totalTimeInPhase ?? 0) || 30000)
    // The client names this field adjustedTimeLeftInPhase (seen in a real draft).
    // Age it with internalNowInEpochMs: the client sends a snapshot, not a live value.
    const timerObj = session.timer
    const readLeft = (t: any) => {
      const base = Number(t?.adjustedTimeLeftInPhase ?? t?.adjustedTimeLeftInMillis ?? t?.timeLeftInPhase ?? 0)
      const nowMs = Number(t?.internalNowInEpochMs ?? 0)
      if (base > 0 && nowMs > 0) return Math.max(0, base - (Date.now() - nowMs))
      return base
    }
    let rawLeft = readLeft(timerObj)
    // During bans the client can send 0. The timer endpoint can still hold the real number.
    if (!(rawLeft > 0) && timerPhase) {
      const liveTimer = await tryGet<any>('/lol-champ-select/v1/session/timer')
      const liveLeft = readLeft(liveTimer)
      if (liveLeft > 0) rawLeft = liveLeft
    }
    // The client keeps the name BAN_PICK for bans and for picks. The key is the phase
    // alone; a new turn is found by the timer going up, not by the action id.
    const timer = readTimer(timerPhase, rawLeft, totalMs, timerObj)
    const timerKey = timerPhase ? `${PHASE_NAMES[timerPhase] ?? timerPhase}#${timer.turn}` : ''

    if (DEBUG_STATE) {
      console.log(
        `${stamp()} Draft ${timerPhase}${liveSession ? '' : ' (from event)'} · timer ${JSON.stringify(session.timer)} left ${rawLeft} · my cell ${localCellId} · my action ${
          myAction ? `${myAction.type} #${myAction.id}${planning ? ' (waiting)' : ''}` : 'none'
        } · actions ${JSON.stringify(
          actions.map((a) => ({ id: a.id, cell: a.actorCellId, type: a.type, live: a.isInProgress, done: a.completed })),
        )}`,
      )
    }

    const toSwap = (s: any, kind: Swap['kind']): Swap => {
      const cellId = typeof s.cellId === 'number' ? s.cellId : null
      const teammate = myTeam.find((p) => p.cellId === cellId)
      const state = String(s.state ?? 'UNKNOWN')
      return {
        id: s.id,
        cellId,
        state,
        fromName: teammate && !teammate.isLocal ? teammate.summonerName : null,
        kind,
        direction: state === 'RECEIVED' ? 'in' : state === 'SENT' ? 'out' : 'none',
      }
    }
    const orderSwapRows = Array.isArray(session.pickOrderSwaps) ? session.pickOrderSwaps : []
    const swaps: Swap[] = [
      ...(session.positionSwaps ?? []).filter((s: any) => s && typeof s.id === 'number').map((s: any) => toSwap(s, 'position')),
      ...(session.trades ?? []).filter((s: any) => s && typeof s.id === 'number').map((s: any) => toSwap(s, 'champion')),
      ...orderSwapRows.filter((s: any) => s && typeof s.id === 'number').map((s: any) => toSwap(s, 'order')),
    ]

    let pickableIds: number[] = []
    if (myAction) {
      const path = myAction.type === 'ban' ? '/lol-champ-select/v1/bannable-champion-ids' : '/lol-champ-select/v1/pickable-champion-ids'
      pickableIds = (await tryGet<number[]>(path)) ?? []
    }

    const bench: BenchChampion[] = (session.benchChampions ?? [])
      .filter((b: any) => b && Number(b.championId) > 0)
      .map((b: any) => {
        const champ = champions.find((c) => c.id === b.championId)
        return {
          championId: b.championId,
          name: champ?.name ?? `#${b.championId}`,
          icon: champ?.icon ?? '',
          isPriority: Boolean(b.isPriority),
        }
      })
    // ARAM champion cards (patch 25.13 and later). The bench only holds the cards that
    // nobody took yet, so the offered cards come from the subset list. A card is a pick
    // action of yours that is not complete.
    let cards: BenchChampion[] = []
    if (session.allowSubsetChampionPicks) {
      const subset =
        (await tryGet<number[]>('/lol-lobby-team-builder/champ-select/v1/subset-champion-list').catch(() => null)) ?? []
      const banned = new Set<number>([...bannedMine, ...bannedTheirs])
      cards = subset
        .map((id) => Number(id))
        .filter((id) => id > 0 && !banned.has(id))
        .map((id) => {
          const champ = champions.find((c) => c.id === id)
          return { championId: id, name: champ?.name ?? `#${id}`, icon: champ?.icon ?? '', isPriority: false }
        })
      if (DEBUG_STATE) {
        console.log(`${stamp()} ARAM cards: subset ${JSON.stringify(subset)} · bench ${JSON.stringify(bench.map((b) => b.championId))}`)
      }
    }
    const benchEnabled =
      Boolean(session.benchEnabled ?? session.isBenchEnabled) || bench.length > 0 || mode.isAram

    champSelect = {
      phase: session.timer?.phase ?? '',
      timeLeftMs: timer.left,
      totalMs: timer.total,
      // The value above is a picture of one moment. The time of that moment lets the
      // phone count down by itself, so the seconds never stop or jump.
      timerAt: timer.at,
      localPlayerCellId: localCellId,
      myTeam,
      theirTeam,
      myAction: myAction
        ? {
            id: myAction.id,
            type: myAction.type,
            championId: myAction.championId ?? 0,
            completed: Boolean(myAction.completed),
            isBan: myAction.type === 'ban',
            pickableIds,
            planning,
          }
        : null,
      pickOrder,
      turnKey: timerKey,
      canSwapOrder,
      bans: { mine: [...bannedMine], theirs: [...bannedTheirs] },
      swaps,
      currentPageName: currentPage?.name ?? '',
      benchEnabled,
      bench,
      cards,
    }
  }

  const me = champSelect?.myTeam.find((p) => p.isLocal)
  const spells = await getSpells(mode, me ? [me.spell1Id, me.spell2Id] : [])

  return {
    connected: true,
    error: null,
    phase: phase ?? 'None',
    summonerName: summoner?.gameName ?? summoner?.displayName ?? '',
    mode,
    readyCheck,
    lobby,
    champSelect,
    pages: (pages ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      current: Boolean(p.current),
      selectedPerkIds: p.selectedPerkIds ?? [],
    })),
    champions,
    spells,
  }
}
