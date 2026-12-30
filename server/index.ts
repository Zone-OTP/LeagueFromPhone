import express from 'express'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import { getAsset, LcuError, LcuEvents, lcu, readLockfile } from './lcu.js'
import { buildSnapshot, noteSessionEvent, sessionEvents, stamp, type Snapshot } from './state.js'
import { applyRunePage, getRecommendedPages, getRuneTree } from './runes.js'
import { lanUrls, pickUrl, printQr } from './qr.js'

const PORT = Number(process.env.PORT ?? 3001)
const HOST = process.env.HOST ?? '0.0.0.0'
const HERE = typeof __dirname === 'string' ? __dirname : path.dirname(fileURLToPath(import.meta.url))
// Find the page folder. The path differs inside the packaged .exe.
const PUBLIC_DIR =
  [process.env.PUBLIC_DIR, path.join(HERE, '..', 'public'), path.join(HERE, 'public'), path.join(process.cwd(), 'public')]
    .filter((dir): dir is string => typeof dir === 'string' && fs.existsSync(path.join(dir, 'index.html')))[0] ??
  path.join(HERE, '..', 'public')

/**
 * A log file next to the .exe. If the window closes, this file still shows why.
 * The file is cut short at 1 MB so it cannot grow without end.
 */
const LOG_PATH = (() => {
  try {
    const dir = path.dirname(process.execPath)
    fs.accessSync(dir, fs.constants.W_OK)
    return path.join(dir, 'LeaguePhoneRemote.log')
  } catch {
    return path.join(os.tmpdir(), 'LeaguePhoneRemote.log')
  }
})()

try {
  if (fs.statSync(LOG_PATH).size > 1_000_000) fs.writeFileSync(LOG_PATH, '')
} catch {
  /* no file yet */
}

const printLine = console.log.bind(console)
console.log = (...args: unknown[]) => {
  printLine(...args)
  try {
    fs.appendFileSync(LOG_PATH, args.map((a) => String(a)).join(' ') + '\r\n')
  } catch {
    /* the log file is not needed to run */
  }
}

/** Keep the window open after a stop, so the last line can be read. */
function holdOpen(message: string) {
  console.log('')
  console.log(message)
  if (process.env.NO_PAUSE === '1' || !process.stdin.isTTY) {
    process.exit(1)
  }
  console.log('')
  console.log('Press Enter to close this window.')
  process.stdin.resume()
  process.stdin.once('data', () => process.exit(1))
}

// One bad call must not close the window during a draft.
process.on('uncaughtException', (error) => {
  console.log(`${stamp()} error, app still running: ${error?.stack ?? String(error)}`)
})
process.on('unhandledRejection', (reason) => {
  console.log(
    `${stamp()} error, app still running: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
  )
})

// When the terminal that started us closes, stop the app instead of leaving it running.
const stopOnTerminalClose = () => process.exit(0)
if (process.stdin && process.stdin.isTTY) {
  process.stdin.resume()
  process.stdin.on('end', stopOnTerminalClose)
  process.stdin.on('close', stopOnTerminalClose)
  process.stdin.on('error', stopOnTerminalClose)
}
if (process.stdout && process.stdout.isTTY) {
  process.stdout.on('close', stopOnTerminalClose)
  process.stdout.on('error', stopOnTerminalClose)
}
process.on('SIGINT', stopOnTerminalClose)
process.on('SIGTERM', stopOnTerminalClose)

const app = express()
app.use(express.json())
app.use(express.static(PUBLIC_DIR))

const server = http.createServer(app)
const wss = new WebSocketServer({ server, path: '/ws' })

let lastJson = ''
let snapshot: Snapshot = {
  connected: false,
  error: 'Looking for the League client…',
  phase: 'None',
  summonerName: '',
  mode: { gameMode: 'CLASSIC', queueId: 0, mapId: 0, isAram: false, isMayhem: false, runesEnabled: true },
  readyCheck: null,
  lobby: null,
  champSelect: null,
  pages: [],
  champions: [],
  spells: [],
}

/** One short block of text about the client, printed only when it changes. */
function statusLine(s: Snapshot): string {
  if (!s.connected) {
    return `League client: not found (${s.error ?? 'open the League client and log in'})`
  }
  const modeName = s.mode.isMayhem
    ? 'ARAM: Mayhem'
    : s.mode.isAram
      ? 'ARAM'
      : s.mode.gameMode === 'CLASSIC'
        ? "Summoner's Rift"
        : s.mode.gameMode
  const lines = [
    `League client: connected`,
    `Account: ${s.summonerName || 'unknown'}`,
    `Mode: ${modeName}`,
  ]
  if (s.champSelect) {
    const me = s.champSelect.myTeam.find((p) => p.isLocal)
    lines.push(`Phase: champion select (${s.champSelect.phase})`)
    if (me?.championId) lines.push(`Your champion: ${me.championName}`)
    if (s.champSelect.benchEnabled) lines.push('Bench: open, so you can swap your champion')
  } else {
    lines.push(`Phase: ${s.phase}`)
  }
  if (s.readyCheck?.state === 'InProgress') {
    lines.push(`Queue pop: waiting for your answer`)
  }
  if (s.lobby && !s.champSelect) {
    lines.push(
      `Party: ${s.lobby.size}/${s.lobby.maxSize} in ${s.lobby.modeName}${s.lobby.isSearching ? ' (searching)' : ''}`,
    )
  }
  return lines.join('\n')
}

let lastStatus = ''
function logStatus() {
  const line = statusLine(snapshot)
  if (line === lastStatus) return
  lastStatus = line
  console.log('')
  console.log(line)
}

function broadcast(data: string) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(data)
  }
}

let refreshPending: NodeJS.Timeout | null = null
let refreshing = false
let refreshAgain = false
let lastRefreshAt = 0

/** A pass must always end, even if a client call hangs. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the read of the client took too long')), ms)
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/**
 * One read of the client at a time, and never faster than 4 times a second.
 * The client sends many events at once; without this the calls pile up and the
 * app falls minutes behind (it missed a whole ban phase that way).
 */
async function refresh(immediate = false) {
  if (refreshing) {
    refreshAgain = true
    return
  }
  const wait = Math.max(immediate ? 0 : 120, 400 - (Date.now() - lastRefreshAt))
  if (wait > 0) {
    if (refreshPending) return
    refreshPending = setTimeout(() => {
      refreshPending = null
      void refresh(true)
    }, wait)
    return
  }
  refreshing = true
  const passStart = Date.now()
  try {
    try {
      snapshot = await withDeadline(buildSnapshot(), 8000)
      snapshot.error = null
      const took = Date.now() - passStart
      if (took > 3000) console.log(`${stamp()} slow read ${took} ms`)
    } catch (error) {
      snapshot = {
        ...snapshot,
        connected: false,
        error: error instanceof Error ? error.message : 'League client is not answering',
        readyCheck: null,
        champSelect: null,
      }
    }
    const json = JSON.stringify(snapshot)
    if (json !== lastJson) {
      lastJson = json
      broadcast(json)
    }
    logStatus()
  } finally {
    lastRefreshAt = Date.now()
    refreshing = false
  }
  if (refreshAgain) {
    refreshAgain = false
    void refresh(true)
  }
}

const events = new LcuEvents((uri, data, type) => {
  if (uri === '/lol-champ-select/v1/session') {
    noteSessionEvent(type, data)
    if (DEBUG) console.log(`${stamp()} event ${type} session`)
  }
  if (
    uri.startsWith('/lol-gameflow') ||
    uri.startsWith('/lol-matchmaking') ||
    uri.startsWith('/lol-champ-select') ||
    uri.startsWith('/lol-perks') ||
    uri.startsWith('/lol-lobby')
  ) {
    refresh(true)
  }
})
events.start()

// Fallback poll so the phone stays correct even if an event is missed.
setInterval(() => refresh(true), 1500)

// Keep the countdown smooth: send the cached snapshot again only if the timer moved.
setInterval(() => {
  if (snapshot.champSelect) {
    const json = JSON.stringify({ ...snapshot, tick: Date.now() })
    if (wss.clients.size > 0) broadcast(json)
  }
}, 1000)

wss.on('connection', (socket, request) => {
  let closed = false
  const ip = request.socket.remoteAddress ?? '?'
  const where = ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' ? 'this PC browser' : ip
  console.log(`Page connected from ${where} (${wss.clients.size} page(s) open)`)
  socket.on('close', () => {
    if (closed) return
    closed = true
    console.log(`Page closed from ${where} (${Math.max(0, wss.clients.size - 1)} page(s) open)`)
  })
  socket.send(JSON.stringify(snapshot))
})

function handler(fn: (req: express.Request, res: express.Response) => Promise<unknown>) {
  return async (req: express.Request, res: express.Response) => {
    if (DEBUG) console.log(`page ${req.method} ${req.originalUrl} ${JSON.stringify(req.body ?? {})}`)
    try {
      const result = await fn(req, res)
      res.json(result ?? { ok: true })
      refresh(true)
    } catch (error) {
      // Always print the reason, so the PC window shows why a pick or ban failed.
      console.log(
        `FAILED ${req.method} ${req.originalUrl}: ${error instanceof Error ? error.message : String(error)}`,
      )
      const status = error instanceof LcuError ? (error.status >= 400 && error.status < 600 ? error.status : 502) : 502
      res.status(status).json({ error: error instanceof Error ? error.message : 'Request failed' })
    }
  }
}

app.get('/api/state', handler(async () => snapshot))

/** The phone sends one short line about what it sees. It shows in the PC window. */
app.post(
  '/api/log',
  handler(async (req) => {
    const text = String(req.body?.text ?? '').slice(0, 200)
    if (text) console.log(`${stamp()} phone: ${text}`)
    return { ok: true }
  }),
)
app.post(
  '/api/ready/accept',
  handler(() => lcu.post('/lol-matchmaking/v1/ready-check/accept')),
)

app.post(
  '/api/ready/decline',
  handler(() => lcu.post('/lol-matchmaking/v1/ready-check/decline')),
)

/** Choose or lock my current pick/ban action. */
app.post(
  '/api/action',
  handler(async (req) => {
    const championId = Number(req.body?.championId)
    if (!Number.isInteger(championId) || championId <= 0) throw new Error('championId is required')
    const wantLock = req.body?.complete === true

    const session = await readSession()
    if (!session) throw new LcuError('No champion select now. Start a draft first.', 409)
    const localCellId = session.localPlayerCellId
    const phase = String(session.timer?.phase ?? '')
    const mine = ((session.actions ?? []).flat() as any[]).filter((a) => a.actorCellId === localCellId)
    let active = mine.find((a) => a.isInProgress && !a.completed) ?? null
    // Not your turn: your next ban or pick action is still waiting.
    const pending =
      mine
        .filter((a) => !a.completed)
        .sort((a, b) => Number(a.id) - Number(b.id))[0] ?? null
    // Your pick action, even when it is not your turn yet.
    const myPick =
      mine
        .filter((a) => a.type === 'pick' && !a.completed)
        .sort((a, b) => Number(a.id) - Number(b.id))[0] ?? null

    // A tap that is not a lock is a hover: your team sees the champion you want.
    // In the planning step (before the bans) it goes to your pick, so your team sees your
    // plan. In your ban turn it goes to the ban action.
    if (!wantLock) {
      const target = phase === 'PLANNING' && myPick ? myPick : (active ?? myPick ?? pending)
      const tries: { name: string; path: string; body: unknown }[] = []
      if (target) {
        tries.push({
          name: `${target.type} #${target.id}`,
          path: `/lol-champ-select/v1/session/actions/${target.id}`,
          body: { championId, completed: false, type: target.type },
        })
      }
      // Last way: your selection. Some client builds take a hover there.
      tries.push({
        name: 'my selection',
        path: '/lol-champ-select/v1/session/my-selection',
        body: { championId },
      })
      for (const attempt of tries) {
        try {
          await lcu.patch(attempt.path, attempt.body)
          if (DEBUG) console.log(`${stamp()} hover ${championId} on ${attempt.name}`)
          return {
            ok: true,
            hovered: true,
            how: attempt.name,
            actionId: target?.id ?? null,
            completed: false,
            planning: true,
          }
        } catch (error) {
          // The client refused this way. Try the next way, and say why in the window.
          console.log(
            `${stamp()} hover ${championId} on ${attempt.name} refused: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
      return { ok: true, hovered: false, how: 'none', actionId: target?.id ?? null, completed: false, planning: true }
    }

    // ARAM: every player takes a champion card at the same time, so the pick action can be
    // open without being a turn of its own. Take that action when the cards are offered.
    if (!active && session.allowSubsetChampionPicks && myPick) {
      active = myPick
    }

    if (!active) {
      throw new LcuError('It is not your turn yet. Tap the button when your turn starts.', 409)
    }
    const action = active
    const path = `/lol-champ-select/v1/session/actions/${action.id}`

    // Lock in with one PATCH. Some client builds ignore the complete flag, so check and retry.
    if (wantLock) {
      if (DEBUG) {
        console.log(
          `${stamp()} lock action #${action.id} type=${action.type} my cell ${localCellId} phase ${phase || '?'} champion ${championId}`,
        )
      }
      // The phone tells which kind of action it showed. Never lock the other kind.
      const kind = req.body?.kind === 'ban' ? 'ban' : req.body?.kind === 'pick' ? 'pick' : null
      if (kind && action.type !== kind) {
        throw new LcuError(`Your turn is a ${action.type}, not a ${kind}. Look at the card and tap again.`, 409)
      }
      await lcu.patch(path, { championId, completed: true, type: action.type })
      const findAction = (s: any) =>
        s ? (((s.actions ?? []).flat() as any[]).find((a) => a.id === action.id) ?? null) : null
      // Verify with a live read only. A cached event can be older than the lock.
      const liveRead = () => lcu.get<any>('/lol-champ-select/v1/session').catch(() => null)
      let now = findAction(await liveRead())
      if (now && !now.completed) {
        await lcu.post(`/lol-champ-select/v1/session/actions/${action.id}/complete`)
        now = findAction(await liveRead())
      }
      // If the client will not show the draft at all, the 2xx PATCH above is all we know.
      if (now && !now.completed) {
        throw new LcuError('The client did not lock the champion. Try again, or pick fast.', 409)
      }
      return { ok: true, actionId: action.id, completed: true }
    }

    await lcu.patch(path, { championId, type: action.type })
    return { ok: true, actionId: action.id, completed: false, planning: false }
  }),
)

app.post(
  '/api/spells',
  handler(async (req) => {
    const spell1Id = Number(req.body?.spell1Id)
    const spell2Id = Number(req.body?.spell2Id)
    if (!Number.isInteger(spell1Id) || !Number.isInteger(spell2Id)) throw new Error('Two spell ids are required')
    await lcu.patch('/lol-champ-select/v1/session/my-selection', { spell1Id, spell2Id })
    return { ok: true }
  }),
)

app.post(
  '/api/runes',
  handler(async (req) => {
    const pageId = Number(req.body?.pageId)
    if (!Number.isInteger(pageId)) throw new Error('pageId is required')
    await lcu.put('/lol-perks/v1/currentpage', pageId)
    return { ok: true }
  }),
)

app.post(
  '/api/bench',
  handler(async (req) => {
    const championId = Number(req.body?.championId)
    if (!Number.isInteger(championId)) throw new Error('championId is required')
    await lcu.post(`/lol-champ-select/v1/session/bench/swap/${championId}`)
    return { ok: true }
  }),
)

/** Start the search, or stop it. */
app.post(
  '/api/lobby/find',
  handler(() => lcu.post('/lol-lobby/v2/lobby/matchmaking/search')),
)

app.post(
  '/api/lobby/cancel',
  handler(() => lcu.del('/lol-lobby/v2/lobby/matchmaking/search')),
)

type QueueRow = { id: number; name: string; gameMode: string; sizes: number[]; availability: string }

// Used only when the client does not give the queue list.
const FALLBACK_QUEUES: QueueRow[] = [
  { id: 400, name: 'Draft Pick', gameMode: 'CLASSIC', sizes: [1, 2, 3, 4, 5], availability: 'Available' },
  { id: 420, name: 'Ranked Solo/Duo', gameMode: 'CLASSIC', sizes: [1, 2], availability: 'Available' },
  { id: 430, name: 'Blind Pick', gameMode: 'CLASSIC', sizes: [1, 2, 3, 4, 5], availability: 'Available' },
  { id: 440, name: 'Ranked Flex', gameMode: 'CLASSIC', sizes: [1, 2, 3, 5], availability: 'Available' },
  { id: 450, name: 'ARAM', gameMode: 'ARAM', sizes: [1, 2, 3, 4, 5], availability: 'Available' },
  { id: 490, name: 'Quickplay', gameMode: 'CLASSIC', sizes: [1, 2, 3, 4, 5], availability: 'Available' },
  { id: 1700, name: 'Arena', gameMode: 'CLASSIC', sizes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], availability: 'Available' },
]

// TFT, tutorial, custom, practice, bot-training, all random and tournament queues.
const HIDDEN_NAME =
  /\btft\b|teamfight tactics|hyper roll|double up|choncc|pengu|\btutorial\b|\bcustom\b|\bintro\b|\bbeginner\b|\bintermediate\b|\bpractice tool\b|co-op vs\.? ai|\bbots (easy|medium|hard)\b|\ball random\b|\btournament draft\b/i

/** True for a hidden queue: TFT, tutorial, custom, bot training, all random, or a queue with no name. */
function isHiddenQueue(q: any): boolean {
  const mode = String(q.gameMode ?? '').trim().toUpperCase()
  const type = String(q.type ?? '').trim().toUpperCase()
  if (mode === 'TFT' || type.includes('TFT')) return true
  if (q.isCustom === true) return true
  const category = String(q.category ?? '').trim().toLowerCase()
  const selectCategory = String(q.gameSelectCategory ?? '').trim().toLowerCase()
  if (category === 'custom' || selectCategory === 'createcustom') return true
  const name = String(q.description || q.name || '').trim()
  if (!name) return true
  const text = [q.description, q.name, q.shortName].map((v) => String(v ?? '')).join(' ')
  return HIDDEN_NAME.test(text)
}

/** The mode list from the client, or the small fallback list. */
async function readQueues(): Promise<QueueRow[]> {
  try {
    const raw = await lcu.get<any[]>('/lol-game-queues/v1/queues')
    const rows: QueueRow[] = (Array.isArray(raw) ? raw : [])
      .filter((q) => q && Number.isInteger(Number(q.id)) && !isHiddenQueue(q))
      .map((q) => ({
        id: Number(q.id),
        name: String(q.description || q.name || '').trim(),
        gameMode: String(q.gameMode || ''),
        sizes: Array.isArray(q.allowablePremadeSizes) ? q.allowablePremadeSizes.map(Number) : [],
        availability: String(q.queueAvailability || ''),
      }))
    if (rows.length) return rows
  } catch {
    // the client did not answer: use the fallback list
  }
  return FALLBACK_QUEUES
}

const SWITCH_REFUSED = 'You can only change mode in a lobby. Leave the draft first.'

async function canSwitchPhase(): Promise<boolean> {
  const phase = await lcu.get<string>('/lol-gameflow/v1/gameflow-phase').catch(() => '')
  return phase === 'None' || phase === 'Lobby'
}

/** Stop the search, leave the old lobby, then make a lobby with this queue. */
async function switchQueue(queueId: number) {
  const queue = (await readQueues()).find((q) => q.id === queueId)
  if (!queue) throw new LcuError('That game mode is not in the list.', 400)
  if (queue.availability && queue.availability !== 'Available') {
    throw new LcuError(`${queue.name} is not available now.`, 400)
  }
  if (!(await canSwitchPhase())) throw new LcuError(SWITCH_REFUSED, 409)

  const lobby = await lcu.get<any>('/lol-lobby/v2/lobby').catch(() => null)
  if (lobby) {
    const size = Array.isArray(lobby.members) ? lobby.members.length : 0
    if (queue.sizes.length && size > 0 && !queue.sizes.includes(size)) {
      throw new LcuError(`${queue.name} does not allow a party of ${size}.`, 400)
    }
    // Stop a running search first, then wait until the client says it stopped.
    const search = await lcu.get<any>('/lol-lobby/v2/lobby/matchmaking/search-state').catch(() => null)
    const searching = Boolean(search?.isCurrentlyInQueue) || search?.searchState === 'Searching'
    if (searching) {
      await lcu.del('/lol-lobby/v2/lobby/matchmaking/search').catch(() => undefined)
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200))
        const now = await lcu.get<any>('/lol-lobby/v2/lobby/matchmaking/search-state').catch(() => null)
        if (!(now?.isCurrentlyInQueue || now?.searchState === 'Searching')) break
      }
    }
    try {
      await lcu.del('/lol-lobby/v2/lobby')
    } catch (error) {
      if (!(error instanceof LcuError && error.status === 404)) throw error
    }
  }
  // The phase can change between the screen and the tap. Check it once more.
  if (!(await canSwitchPhase())) throw new LcuError(SWITCH_REFUSED, 409)
  const created = await lcu.post<any>('/lol-lobby/v2/lobby', { queueId })
  return { ok: true, queueId, lobby: created ?? null }
}

app.get(
  '/api/queues',
  handler(async () => ({ queues: (await readQueues()).filter((q) => q.availability === 'Available') })),
)

app.post(
  '/api/lobby/queue',
  handler(async (req) => {
    const queueId = Number(req.body?.queueId)
    if (!Number.isInteger(queueId) || queueId <= 0) throw new LcuError('queueId is required', 400)
    return switchQueue(queueId)
  }),
)

app.post(
  '/api/lobby/create',
  handler(async (req) => {
    const queueId = Number(req.body?.queueId)
    if (!Number.isInteger(queueId) || queueId <= 0) throw new LcuError('queueId is required', 400)
    return switchQueue(queueId)
  }),
)

app.post(
  '/api/lobby/leave',
  handler(async () => {
    await lcu.del('/lol-lobby/v2/lobby')
    return { ok: true }
  }),
)

app.get(
  '/api/invites',
  handler(async () => {
    const raw = await lcu.get<any[]>('/lol-lobby/v2/received-invitations').catch(() => [])
    const queues = await readQueues().catch(() => [])
    const invites = (Array.isArray(raw) ? raw : [])
      .filter((inv) => inv && String(inv.invitationId ?? '').length > 0)
      .map((inv) => {
        const queueId = Number(inv?.gameConfig?.queueId ?? 0)
        const queue = queues.find((q) => q.id === queueId)
        return {
          invitationId: String(inv.invitationId),
          fromName: String(inv.fromSummonerName ?? '') || 'A friend',
          queueId,
          modeName: queue?.name || String(inv?.gameConfig?.gameMode ?? 'League'),
          at: Number(inv.timestamp ?? 0) || 0,
          canAccept: inv.canAcceptInvitation !== false,
        }
      })
    return { invites }
  }),
)

// invitationId is a string in the client data.
for (const op of ['accept', 'decline'] as const) {
  app.post(
    `/api/invites/:id/${op}`,
    handler(async (req) => {
      const id = String(req.params.id ?? '')
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new LcuError('invitationId is required', 400)
      await lcu.post(`/lol-lobby/v2/received-invitations/${encodeURIComponent(id)}/${op}`)
      return { ok: true }
    }),
  )
}

app.get(
  '/api/friends',
  handler(async () => {
    const raw = await lcu.get<any[]>('/lol-chat/v1/friends').catch(() => [])
    const friends = (Array.isArray(raw) ? raw : [])
      .map((f) => ({
        summonerId: Number(f?.summonerId ?? 0),
        name: [f?.gameName, f?.gameTag].filter(Boolean).join('#') || String(f?.name ?? 'Friend'),
        availability: String(f?.availability ?? 'offline'),
      }))
      .filter((f) => f.summonerId > 0)
    return { friends }
  }),
)

app.post(
  '/api/lobby/invite',
  handler(async (req) => {
    const summonerId = Number(req.body?.summonerId)
    if (!Number.isInteger(summonerId) || summonerId <= 0) throw new LcuError('summonerId is required', 400)
    await lcu.post('/lol-lobby/v2/lobby/invitations', [{ toSummonerId: summonerId }])
    return { ok: true }
  }),
)

/** Lane table for each champion, made by scripts/build-lanes.mjs. */
let lanesCache: Record<string, { lanes: string[]; main: string }> | null = null

function readLanes(): Record<string, { lanes: string[]; main: string }> {
  if (lanesCache) return lanesCache
  const candidates = [
    process.env.LANES_FILE,
    path.join(HERE, '..', 'data', 'lanes.json'),
    path.join(HERE, 'data', 'lanes.json'),
    path.join(process.cwd(), 'data', 'lanes.json'),
  ].filter((file): file is string => typeof file === 'string' && file.length > 0)
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { lanes: string[]; main: string }>
      if (parsed && typeof parsed === 'object') {
        lanesCache = parsed
        return parsed
      }
    } catch {
      // try the next place
    }
  }
  return {}
}

app.get('/api/lanes', handler(async () => readLanes()))

/** ARAM: get a new random champion. */
app.post(
  '/api/reroll',
  handler(() => lcu.post('/lol-champ-select/v1/session/my-selection/reroll')),
)

/** Rune trees and perks, for the rune builder on the phone. */
app.get(
  '/api/runes/tree',
  handler(async () => ({ styles: await getRuneTree() })),
)

/** The client's rune recommendations for my champion and lane. */
app.get(
  '/api/runes/recommended',
  handler(async (req) => {
    const championId = Number(req.query.championId)
    if (!Number.isInteger(championId) || championId <= 0) throw new Error('championId is required')
    const position = String(req.query.position ?? '')
    const mapId = Number(req.query.mapId) || 11
    return { pages: await getRecommendedPages(championId, position, mapId) }
  }),
)

/** Make a full rune page and make it the active page. */
app.post(
  '/api/runes/page',
  handler(async (req) =>
    applyRunePage({
      name: typeof req.body?.name === 'string' ? req.body.name : undefined,
      pageId: Number.isInteger(req.body?.pageId) ? Number(req.body.pageId) : undefined,
      primaryStyleId: Number(req.body?.primaryStyleId),
      subStyleId: Number(req.body?.subStyleId),
      selectedPerkIds: Array.isArray(req.body?.selectedPerkIds)
        ? req.body.selectedPerkIds.map(Number)
        : [],
    }),
  ),
)

// DEBUG=1 prints every call, so you can see what the app asks the client.
const DEBUG = process.env.DEBUG === '1' || process.env.DEBUG === 'true'

// The client changed these paths over time. Try both names.
const SWAP_KINDS: Record<string, string[]> = {
  position: ['position-swaps', 'swaps'],
  champion: ['champion-swaps', 'trades'],
  order: ['pick-order-swaps'],
}

/**
 * The GET of the draft can answer 404 for a while (seen during real bans), so use
 * the last session event the client sent. Returns null when both are empty.
 */
async function readSession(): Promise<any | null> {
  const live = await lcu.get<any>('/lol-champ-select/v1/session').catch(() => null)
  if (live) return live
  return Date.now() - sessionEvents.at < 180000 ? sessionEvents.data : null
}

/** op: request | accept | decline | cancel */
app.post(
  '/api/swap/:kind/:id/:op',
  handler(async (req) => {
    const kinds = SWAP_KINDS[req.params.kind]
    const op = req.params.op
    if (!kinds) throw new Error('Unknown swap kind')
    if (!['request', 'accept', 'decline', 'cancel'].includes(op)) throw new Error('Unknown swap action')
    const id = Number(req.params.id)
    if (!Number.isInteger(id)) throw new Error('Swap id is required')
    // For an order request the phone sends the target cellId. The client may want the
    // swap row id from pickOrderSwaps, so try that first and keep cellId as a fallback.
    let ids = [id]
    if (req.params.kind === 'order' && op === 'request') {
      const session = await readSession().catch(() => null)
      const rows = Array.isArray(session?.pickOrderSwaps) ? session.pickOrderSwaps : []
      const row = rows.find((s: any) => s && Number(s.cellId) === id && Number.isInteger(Number(s.id)))
      if (row && Number(row.id) !== id) ids = [Number(row.id), id]
    }
    let lastError: unknown = null
    for (const kind of kinds) {
      const paths = ids.map((swapId) => `/lol-champ-select/v1/session/${kind}/${swapId}/${op}`)
      for (const callPath of paths) {
        try {
          // Pick order swaps take no body. The others keep the body older clients need.
          const body = req.params.kind === 'order' ? undefined : op === 'request' ? {} : undefined
          await lcu.post(callPath, body)
          return { ok: true }
        } catch (error) {
          lastError = error
          const notFound =
            (error instanceof LcuError && error.status === 404) ||
            (error instanceof Error && /Invalid URI|404/i.test(error.message))
          // Unknown path: try the next id or the next path name. Other errors stop the try.
          if (!notFound) {
            if (paths.length > 1 && paths.indexOf(callPath) === 0) continue
            throw error
          }
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('The client did not accept that swap')
  }),
)

/** Champion and rune icons come from the client, so no internet is needed on the phone. */
app.get('/api/asset', async (req, res) => {
  const assetPath = String(req.query.path ?? '')
  if (!assetPath.startsWith('/lol-game-data/assets/')) {
    res.status(400).json({ error: 'Only game data assets are allowed' })
    return
  }
  try {
    const asset = await getAsset(assetPath)
    res.setHeader('Content-Type', asset.contentType)
    res.setHeader('Cache-Control', 'public, max-age=86400')
    res.send(asset.body)
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : 'Asset not found' })
  }
})

// A closed window hides the reason. Say what happened and wait.
server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') return
  holdOpen(`The app stopped: ${error.message}`)
})

/** True if this PC can open the port. */
function portIsFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, HOST)
  })
}

const MARKER = 'league-phone-remote'
app.get('/api/whoami', (_req, res) => {
  res.type('text/plain').send(MARKER)
})

/** True if this app answers on the port, and not another program. */
async function isMine(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/whoami`)
    return (await res.text()).trim() === MARKER
  } catch {
    return false
  }
}

/** Open one port. False if the port is busy. */
function bind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = () => {
      server.removeListener('listening', onListening)
      resolve(false)
    }
    const onListening = () => {
      server.removeListener('error', onError)
      resolve(true)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, HOST)
  })
}

/**
 * A port from the shell, a running copy or another program can be busy.
 * Take the first port where this app really answers, so the window never closes
 * and the page is never served from the wrong port.
 */
async function choosePort(): Promise<number> {
  const lcuPort = readLockfile()?.port ?? 0
  const list = [PORT, 3001, 3002, 3003].filter(
    (port, index, all) => all.indexOf(port) === index && port > 1024 && port !== lcuPort,
  )
  for (const port of list) {
    if (!(await portIsFree(port))) continue
    if (!(await bind(port))) continue
    if (await isMine(port)) return port
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return 0
}

async function start() {
  const port = await choosePort()
  if (!port) {
    holdOpen('No port was free for the app. Close the other copy of the app and start again.')
    return
  }
  if (port !== PORT) {
    console.log(`Port ${PORT} is busy or is the port of another program, so the app uses ${port}.`)
  }
  const listenDone = async () => {
  const addresses = lanUrls(port)
  const url = pickUrl(addresses)
  console.log('League Phone Remote is running.')
  if (url) {
    console.log('')
    console.log('Point your phone camera at this QR code:')
    console.log('')
    await printQr(url).catch((error) => console.log(`(QR code failed: ${error})`))
    console.log(`  ${url}`)
    for (const other of addresses.filter((a) => a !== url)) console.log(`  also: ${other}`)
    const ip = url.slice('http://'.length).split(':')[0]
    const prefix = ip.split('.').slice(0, 3).join('.') + '.'
    console.log('')
    console.log(`Your phone must be on the same network. Its Wi-Fi address must start with ${prefix}`)
    console.log('If it does not, join the Wi-Fi of the router this PC uses, or set your other router to access point mode.')
  } else {
    console.log('No Wi-Fi address found. Connect this PC to Wi-Fi, then start again.')
  }
  console.log(`This PC: http://localhost:${port}`)
  console.log('')
  console.log('Looking for the League client…')
  refresh(true)
  }
  // The port is already open (choosePort did it). Only print the start lines now.
  if (server.listening) await listenDone()
  else server.once('listening', () => void listenDone())
}

void start()
