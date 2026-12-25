/**
 * Fake League client, for testing the phone page without the game.
 * Usage: npm run mock   (writes /tmp/lol-mock/lockfile)
 * Then:  LCU_LOCKFILE=/tmp/lol-mock/lockfile npm start
 * Mode:  MOCK_MODE=classic|aram|mayhem npm run mock
 */
import fs from 'node:fs'
import https from 'node:https'
import { WebSocketServer } from 'ws'

const PORT = Number(process.env.MOCK_PORT ?? 4099)
const PASSWORD = 'mock-password'
const DIR = '/tmp/lol-mock'
const CERT = `${DIR}/cert.pem`
const KEY = `${DIR}/key.pem`
const MODE = process.env.MOCK_MODE ?? 'classic'

// Real champion ids, so names and pictures match the game data.
const CHAMPIONS = [
  [103, 'Ahri'], [84, 'Akali'], [157, 'Yasuo'], [99, 'Lux'], [222, 'Jinx'], [412, 'Thresh'],
  [64, 'Lee Sin'], [122, 'Darius'], [81, 'Ezreal'], [55, 'Katarina'], [89, 'Leona'],
  [112, 'Viktor'], [238, 'Zed'], [267, 'Nami'], [86, 'Garen'], [875, 'Sett'],
]

const SR_TEAM = [
  { cellId: 0, gameName: 'You', tagLine: 'EUW', championId: 103, assignedPosition: 'MIDDLE', spell1Id: 4, spell2Id: 14, championPickIntent: 0 },
  { cellId: 1, gameName: 'JungleMain', tagLine: 'EUW', championId: 64, assignedPosition: 'JUNGLE', spell1Id: 4, spell2Id: 11, championPickIntent: 0 },
  { cellId: 2, gameName: 'TopGap', tagLine: 'EUW', championId: 0, assignedPosition: 'TOP', spell1Id: 4, spell2Id: 12, championPickIntent: 122 },
  { cellId: 3, gameName: 'AdcDiff', tagLine: 'EUW', championId: 0, assignedPosition: 'BOTTOM', spell1Id: 4, spell2Id: 7, championPickIntent: 0 },
  { cellId: 4, gameName: 'WardBot', tagLine: 'EUW', championId: 0, assignedPosition: 'UTILITY', spell1Id: 4, spell2Id: 3, championPickIntent: 0 },
]

const ARAM_TEAM = [
  { cellId: 0, gameName: 'You', tagLine: 'EUW', championId: 103, assignedPosition: '', spell1Id: 4, spell2Id: 32, championPickIntent: 0 },
  { cellId: 1, gameName: 'JungleMain', tagLine: 'EUW', championId: 64, assignedPosition: '', spell1Id: 4, spell2Id: 32, championPickIntent: 0 },
  { cellId: 2, gameName: 'TopGap', tagLine: 'EUW', championId: 122, assignedPosition: '', spell1Id: 32, spell2Id: 13, championPickIntent: 0 },
  { cellId: 3, gameName: 'AdcDiff', tagLine: 'EUW', championId: 222, assignedPosition: '', spell1Id: 4, spell2Id: 7, championPickIntent: 0 },
  { cellId: 4, gameName: 'WardBot', tagLine: 'EUW', championId: 412, assignedPosition: '', spell1Id: 4, spell2Id: 21, championPickIntent: 0 },
]

let accepted = false
let searching = false
let rerolls = 0
let bench = [157, 99, 238]
let myChampion = 103
// MOCK_PHASE=ban|planning|pick: the state of your own action in the draft.
const PHASE = process.env.MOCK_PHASE ?? 'pick'
// POST /mock/phase {"phase":"ban"} moves the draft on, to test the switch of turns.
let phaseOverride = null
// The mock timer counts down, so a test shows real seconds. A new phase starts it again.
const PHASE_MS = 22000
// MOCK_TIMER=0: the client sends 0 for the time left (seen in real bans).
const TIMER_ZERO = process.env.MOCK_TIMER === '0'
// MOCK_NO_ACTION=1: the draft has no action for me yet (the planning step).
const NO_ACTION = process.env.MOCK_NO_ACTION === '1'
let phaseStartedAt = Date.now()
const timeLeft = (startMs) => (TIMER_ZERO ? 0 : Math.max(0, startMs - (Date.now() - phaseStartedAt)))
let myActionChamp = 0
let myActionDone = false
// Bans I locked, so the session ban list grows like it does in a real draft.
const myBans = []

function session() {
  if (MODE !== 'classic') {
    return {
      localPlayerCellId: 0,
      timer: { phase: 'BAN_PICK', adjustedTimeLeftInMillis: timeLeft(18000), totalTimeInPhase: 30000 },
      myTeam: ARAM_TEAM.map((p) => (p.cellId === 0 ? { ...p, championId: myChampion } : p)),
      theirTeam: [{ cellId: 5, gameName: 'Enemy', tagLine: 'EUW', championId: 84, assignedPosition: '', spell1Id: 4, spell2Id: 32 }],
      actions: [],
      bans: { myTeamBans: [], theirTeamBans: [] },
      benchEnabled: true,
      benchChampions: bench.map((championId) => ({ championId, isPriority: championId === 99 })),
      trades: [
        { id: 21, cellId: 1, state: 'RECEIVED' },
        { id: 22, cellId: 2, state: 'SENT' },
        { id: 23, cellId: 3, state: 'AVAILABLE' },
      ],
      positionSwaps: [],
    }
  }
  const now = phaseOverride ?? PHASE
  const banPhase = now === 'ban' || now === 'waitban'
  return {
    localPlayerCellId: 0,
    timer: {
      phase: now === 'planning' ? 'PLANNING' : 'BAN_PICK',
      adjustedTimeLeftInMillis: timeLeft(PHASE_MS),
      totalTimeInPhase: 30000,
    },
    myTeam: banPhase ? SR_TEAM.map((p) => ({ ...p, championId: 0 })) : SR_TEAM,
    theirTeam: banPhase
      ? [
          { cellId: 5, gameName: '', tagLine: '', championId: 84, assignedPosition: 'TOP', spell1Id: 4, spell2Id: 14 },
          { cellId: 6, gameName: '', tagLine: '', championId: 157, assignedPosition: 'MIDDLE', spell1Id: 4, spell2Id: 12 },
        ]
      : [{ cellId: 5, gameName: 'Enemy', tagLine: 'EUW', championId: 0, assignedPosition: '', spell1Id: 4, spell2Id: 14 }],
    actions: [
      [
        { id: 1, actorCellId: 2, type: 'ban', championId: 0, completed: true, isInProgress: false, isAllyAction: true },
        {
          id: 2,
          actorCellId: 0,
          type: banPhase ? 'ban' : 'pick',
          championId: myActionChamp,
          completed: myActionDone,
          isInProgress: now !== 'planning' && now !== 'waitban',
          isAllyAction: true,
        },
        { id: 3, actorCellId: 0, type: 'pick', championId: 0, completed: false, isInProgress: false, isAllyAction: true },
      ].filter((action) => !NO_ACTION || action.actorCellId !== 0),
    ],
    bans: { myTeamBans: [157, ...myBans], theirTeamBans: [24, 0, 0, 0, 0] },
    positionSwaps: [
      { id: 11, cellId: 2, state: 'AVAILABLE' },
      { id: 12, cellId: 3, state: 'RECEIVED' },
    ],
    trades: [],
    benchEnabled: false,
    benchChampions: [],
  }
}

const svg = (label, size = 120) => {
  const hue = (String(label).length * 53 + String(label).charCodeAt(0) * 7) % 360
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="hsl(${hue},45%,38%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360},50%,18%)"/>
  </linearGradient></defs>
  <rect width="${size}" height="${size}" fill="url(#g)"/>
  <text x="${size / 2}" y="${size / 2 + 5}" font-family="sans-serif" font-size="${size / 8}" fill="#fff" text-anchor="middle">${label}</text>
</svg>`
}

const spell = (id, name, gameModes, icon) => ({
  id,
  name,
  gameModes,
  iconPath: `/lol-game-data/assets/DATA/Spells/Icons2D/${icon}.png`,
})
const SR = ['CLASSIC']
const ARAM = ['ARAM', 'KIWI']
const SPELL_LIST = [
  spell(1, 'Cleanse', [...SR, ...ARAM], 'SummonerBoost'),
  spell(3, 'Exhaust', [...SR, ...ARAM], 'SummonerExhaust'),
  spell(4, 'Flash', [...SR, ...ARAM], 'SummonerFlash'),
  spell(6, 'Ghost', [...SR, ...ARAM], 'SummonerHaste'),
  spell(7, 'Heal', [...SR, ...ARAM], 'SummonerHeal'),
  spell(11, 'Smite', SR, 'SummonerSmite'),
  spell(12, 'Teleport', SR, 'SummonerTeleport'),
  spell(13, 'Clarity', ARAM, 'SummonerMana'),
  spell(14, 'Ignite', [...SR, ...ARAM], 'SummonerDot'),
  spell(21, 'Barrier', [...SR, ...ARAM], 'SummonerBarrier'),
  spell(32, 'Mark', ARAM, 'SummonerSnowball'),
  spell(35, 'Disabled Summoner Spells', ['ARAM'], 'SummonerDarkStarChampSelect1'),
]

const perk = (id, name) => ({ id, name, iconPath: `/lol-game-data/assets/v1/perk-images/Perks/${id}.png`, shortDesc: name })
const PERKS = [
  [8000, 'Precision'], [8100, 'Domination'], [8200, 'Sorcery'], [8300, 'Inspiration'], [8400, 'Resolve'],
  [8005, 'Press the Attack'], [8008, 'Lethal Tempo'], [8021, 'Fleet Footwork'], [8010, 'Conqueror'],
  [9101, 'Absorb Life'], [9111, 'Triumph'], [9104, 'Legend: Alacrity'], [9105, 'Legend: Haste'],
  [8014, 'Coup de Grace'], [8017, 'Cut Down'],
  [8112, 'Electrocute'], [8128, 'Dark Harvest'], [8126, 'Grisly Mementos'], [8139, 'Sixth Sense'],
  [8137, 'Eyeball Collection'], [8140, 'Zombie Ward'], [8135, 'Treasure Hunter'], [8105, 'Relentless Hunter'],
  [8214, 'Summon Aery'], [8229, 'Arcane Comet'], [8224, 'Manaflow Band'], [8226, 'Nimbus Cloak'],
  [8210, 'Transcendence'], [8234, 'Absolute Focus'], [8237, 'Scorch'], [8232, 'Waterwalking'],
  [8351, 'Glacial Augment'], [8360, 'Unsealed Spellbook'], [8306, 'Hextech Flashtraption'],
  [8304, 'Magical Footwear'], [8313, 'Triple Tonic'], [8352, 'Time Warp Tonic'], [8345, 'Biscuit Delivery'],
  [8347, 'Cosmic Insight'], [8410, 'Approach Velocity'],
  [8437, 'Grasp of the Undying'], [8439, 'Aftershock'], [8465, 'Guardian'], [8446, 'Demolish'],
  [8463, 'Font of Life'], [8401, 'Shield Bash'], [8429, 'Conditioning'], [8444, 'Second Wind'],
  [8473, 'Bone Plating'], [8451, 'Overgrowth'], [8453, 'Revitalize'],
  [5001, 'Health Scaling'], [5002, 'Armor'], [5003, 'Magic Resist'], [5005, 'Attack Speed'],
  [5007, 'Ability Haste'], [5008, 'Adaptive Force'], [5010, 'Move Speed'], [5011, 'Health'], [5013, 'Tenacity and Slow Resist'],
]

function perkStyles() {
  const stat = [
    { type: 'kStatMod', slotLabel: 'Offense', perks: [5008, 5005, 5007] },
    { type: 'kStatMod', slotLabel: 'Flex', perks: [5008, 5010, 5001] },
    { type: 'kStatMod', slotLabel: 'Defense', perks: [5011, 5013, 5001] },
  ]
  const all = [8000, 8100, 8200, 8300, 8400]
  const trees = {
    8000: { name: 'Precision', keystone: [8005, 8008, 8021, 8010], slots: [[9101, 9111], [9104, 9105], [8014, 8017]] },
    8100: { name: 'Domination', keystone: [8112, 8128], slots: [[8126, 8139], [8137, 8140], [8135, 8105]] },
    8200: { name: 'Sorcery', keystone: [8214, 8229], slots: [[8224, 8226], [8210, 8234], [8237, 8232]] },
    8300: { name: 'Inspiration', keystone: [8351, 8360], slots: [[8306, 8304], [8313, 8352], [8345, 8347]] },
    8400: { name: 'Resolve', keystone: [8437, 8439, 8465], slots: [[8446, 8463], [8401, 8429], [8444, 8473]] },
  }
  return {
    schemaVersion: 2,
    styles: all.map((id) => {
      const tree = trees[id]
      return {
        id,
        name: tree.name,
        iconPath: `/lol-game-data/assets/v1/perk-images/Styles/${id}.png`,
        allowedSubStyles: all.filter((other) => other !== id),
        slots: [
          { type: 'kKeyStone', slotLabel: '', perks: tree.keystone },
          ...tree.slots.map((perks, index) => ({ type: 'kMixedRegularSplashable', slotLabel: `Tier ${index + 1}`, perks })),
          ...stat,
        ],
      }
    }),
  }
}

const routes = {
  '/lol-gameflow/v1/gameflow-phase': () => (accepted ? 'ChampSelect' : 'Matchmaking'),
  '/lol-gameflow/v1/session': () => ({
    map: { id: MODE === 'classic' ? 11 : 12, gameMode: MODE === 'classic' ? 'CLASSIC' : MODE === 'mayhem' ? 'KIWI' : 'ARAM' },
    gameData: { queue: { id: MODE === 'classic' ? 420 : MODE === 'mayhem' ? 2400 : 450 } },
  }),
  '/lol-summoner/v1/current-summoner': () => ({ gameName: 'TestSummoner', displayName: 'TestSummoner' }),
  '/lol-lobby/v2/lobby': () => {
    const member = (summonerId, summonerLevel, summonerIconId, isLeader, puuid) => ({
      summonerId,
      summonerLevel,
      summonerIconId,
      summonerName: '',
      puuid,
      isLeader,
      ready: true,
    })
    const me = { ...member(900001, 214, 5964, false, 'puuid-me'), allowedStartActivity: true }
    return {
      localMember: me,
      gameConfig: {
        queueId: MODE === 'classic' ? 420 : MODE === 'mayhem' ? 2400 : 450,
        gameMode: MODE === 'classic' ? 'CLASSIC' : MODE === 'mayhem' ? 'KIWI' : 'ARAM',
        maxLobbySize: 5,
      },
      members: [member(900002, 461, 4027, true, 'puuid-a'), member(900003, 88, 29, false, 'puuid-b'), me],
    }
  },
  '/lol-lobby/v2/lobby/matchmaking/search-state': () => ({
    searchState: searching ? 'Searching' : 'Invalid',
    isCurrentlyInQueue: searching,
  }),
  '/lol-summoner/v1/summoners/900001': () => ({ gameName: 'TestSummoner', tagLine: 'EUW', summonerLevel: 214, profileIconId: 5964 }),
  '/lol-summoner/v1/summoners/900002': () => ({ gameName: 'Brawishka', tagLine: 'BXT', summonerLevel: 461, profileIconId: 4027 }),
  '/lol-summoner/v1/summoners/900003': () => ({ gameName: 'NightOwl', tagLine: 'EUW', summonerLevel: 88, profileIconId: 29 }),
  '/lol-matchmaking/v1/ready-check': () => ({
    state: accepted ? 'Invalid' : 'InProgress',
    playerResponse: accepted ? 'Accepted' : 'None',
  }),
  // MOCK_LOBBY_ONLY=1 shows the lobby alone, with no draft.
  // MOCK_SESSION_404=1 hides the GET, as the real client did during bans.
  '/lol-champ-select/v1/session': () =>
    process.env.MOCK_LOBBY_ONLY === '1' || process.env.MOCK_SESSION_404 === '1' ? null : session(),
  '/lol-champ-select/v1/pickable-champion-ids': () => [1, 103, 64, 122],
  '/lol-champ-select/v1/bannable-champion-ids': () =>
    CHAMPIONS.map(([id]) => id).filter((id) => id !== 157),
  '/lol-perks/v1/pages': () => [
    { id: 1, name: 'Ahri electrocute', current: true, selectedPerkIds: [8112] },
    { id: 2, name: 'Ahri aery', current: false, selectedPerkIds: [8214] },
    { id: 3, name: 'Scaling', current: false, selectedPerkIds: [8005] },
  ],
  '/lol-perks/v1/currentpage': () => ({ id: 1, name: 'Ahri electrocute' }),
  '/lol-perks/v1/perks': () => PERKS.map(([id, name]) => perk(id, name)),
  '/lol-game-data/assets/v1/perkstyles.json': perkStyles,
  '/lol-game-data/assets/v1/summoner-spells.json': () => SPELL_LIST,
  '/lol-game-data/assets/v1/champion-summary.json': () =>
    CHAMPIONS.map(([id, name]) => ({
      id,
      name,
      alias: name.replace(/\s/g, ''),
      squarePortraitPath: `/lol-game-data/assets/v1/champion-icons/${id}.png`,
    })),
}

const server = https.createServer(
  { cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) },
  (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1')
    const path = url.pathname
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const image = (label) => {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
      res.end(svg(label))
    }

    if (path.startsWith('/lol-game-data/assets/v1/champion-icons/')) {
      const id = Number(path.split('/').pop().replace('.png', ''))
      image(CHAMPIONS.find(([champId]) => champId === id)?.[1] ?? '?')
      return
    }
    if (path.startsWith('/lol-game-data/assets/v1/perk-images/')) {
      image(path.split('/').pop().replace(/\.[a-z]+$/, ''))
      return
    }
    if (path.startsWith('/lol-game-data/assets/DATA/Spells/')) {
      image(path.split('/').pop().replace(/\.[a-z]+$/, '').replace('Summoner', ''))
      return
    }
    if (req.method === 'POST' && path === '/lol-matchmaking/v1/ready-check/accept') {
      accepted = true
      send(200, {})
      return
    }
    if (req.method === 'POST' && path === '/lol-lobby/v2/lobby/matchmaking/search') {
      searching = true
      console.log('Find match: search started')
      send(204, {})
      return
    }
    if (req.method === 'DELETE' && path === '/lol-lobby/v2/lobby/matchmaking/search') {
      searching = false
      console.log('Find match: search cancelled')
      send(204, {})
      return
    }
    if (req.method === 'POST' && path === '/mock/phase') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        phaseOverride = JSON.parse(body || '{}').phase ?? null
        phaseStartedAt = Date.now()
        console.log('Mock phase ->', phaseOverride)
        send(204, {})
        sendSessionEvent()
      })
      return
    }
    if (req.method === 'PATCH' && path.startsWith('/lol-champ-select/v1/session/actions/')) {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const data = JSON.parse(body || '{}')
        console.log('Action patch:', body)
        if (Number(data.championId) > 0) myActionChamp = Number(data.championId)
        if (data.completed === true) {
          if (!myActionChamp) {
            send(400, { message: 'Pick a champion first' })
            return
          }
          myActionDone = true
          const current = phaseOverride ?? PHASE
          if ((current === 'ban' || current === 'waitban') && !myBans.includes(myActionChamp)) {
            myBans.push(myActionChamp)
          }
        }
        send(204, {})
      })
      return
    }
    if (
      req.method === 'POST' &&
      /^\/lol-champ-select\/v1\/session\/actions\/\d+\/complete$/.test(path)
    ) {
      if (!myActionChamp) {
        send(400, { message: 'Pick a champion first' })
        return
      }
      myActionDone = true
      const current = phaseOverride ?? PHASE
      if ((current === 'ban' || current === 'waitban') && !myBans.includes(myActionChamp)) {
        myBans.push(myActionChamp)
      }
      console.log('Action complete:', path)
      send(204, {})
      return
    }
    if (req.method === 'PATCH' && path === '/lol-champ-select/v1/session/my-selection') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        const data = JSON.parse(body || '{}')
        console.log('Hover patch:', body)
        if (Number(data.championId) > 0) myChampion = Number(data.championId)
        send(204, {})
      })
      return
    }
    if (req.method === 'POST' && path === '/lol-champ-select/v1/session/my-selection/reroll') {
      rerolls += 1
      myChampion = CHAMPIONS[rerolls % CHAMPIONS.length][0]
      send(204, {})
      return
    }
    if (req.method === 'POST' && path.startsWith('/lol-champ-select/v1/session/bench/swap/')) {
      const wanted = Number(path.split('/').pop())
      if (bench.includes(wanted)) {
        bench = bench.filter((id) => id !== wanted).concat([myChampion])
        myChampion = wanted
        send(204, {})
      } else {
        send(400, { message: 'Champion is not on the bench' })
      }
      return
    }
    if (req.method === 'POST' && path === '/lol-perks/v1/pages') {
      let body = ''
      req.on('data', (chunk) => (body += chunk))
      req.on('end', () => {
        console.log('New rune page:', body)
        send(200, { id: 99, ...JSON.parse(body || '{}') })
      })
      return
    }
    if (req.method === 'PUT' && (path === '/lol-perks/v1/currentpage' || path.startsWith('/lol-perks/v1/pages/'))) {
      send(204, {})
      return
    }
    if (req.method === 'DELETE') {
      send(204, {})
      return
    }
    const route = routes[path]
    if (route && req.method === 'GET') {
      const value = route()
      if (value === null) {
        send(404, { message: 'Not found' })
        return
      }
      send(200, value)
      return
    }
    if (req.method !== 'GET') {
      send(204, {})
      return
    }
    send(404, { message: 'Not found' })
  },
)

const sockets = new Set()
function sendSessionEvent(type = 'Update') {
  const frame = JSON.stringify([
    8,
    'OnJsonApiEvent',
    { uri: '/lol-champ-select/v1/session', eventType: type, data: session() },
  ])
  for (const socket of sockets) socket.send(frame)
}

new WebSocketServer({ server }).on('connection', (socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  socket.send(JSON.stringify([8, 'OnJsonApiEvent', { uri: '/lol-gameflow/v1/gameflow-phase' }]))
  sendSessionEvent()
})

server.listen(PORT, '127.0.0.1', () => {
  fs.writeFileSync(`${DIR}/lockfile`, `LeagueClient:1:${PORT}:${PASSWORD}:https`)
  console.log(`Mock League client (${MODE}) on ${PORT}, lockfile at ${DIR}/lockfile`)
})
