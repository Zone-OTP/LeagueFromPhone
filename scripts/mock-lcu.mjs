/**
 * Fake League client, for testing the phone page without the game.
 * Usage: npm run mock   (writes /tmp/lol-mock/lockfile)
 * Then:  LCU_LOCKFILE=/tmp/lol-mock/lockfile npm start
 * Mode:  MOCK_MODE=classic|aram|mayhem npm run mock
 *
 * This mock is strict on purpose:
 * - a path it does not know answers 404, so a wrong path fails the test
 * - a wrong method answers 405
 * - a body with missing or wrong fields answers 400 with a message
 * A real draft is cut into turns. MOCK_STEP picks the turn:
 *   0..9  bans, 10 is the first pick (your team picks first), 19 is the last pick.
 * POST /mock/phase {"step":14} moves to another turn and restarts the turn timer.
 * MOCK_PHASE=planning shows the planning step (before the bans).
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
// The length of one ban or pick turn, as the client counts it.
const TURN_MS = 30000
// MOCK_TIMER=0: the client sends 0 for the time left (seen in real bans).
const TIMER_ZERO = process.env.MOCK_TIMER === '0'
// MOCK_LOBBY_ONLY=1: the lobby alone, with no draft.
const LOBBY_ONLY = process.env.MOCK_LOBBY_ONLY === '1'
const PLANNING = process.env.MOCK_PHASE === 'planning'
// MOCK_NO_ACTION=1: the draft has no action for me yet.
const NO_ACTION = process.env.MOCK_NO_ACTION === '1'

// Real champion ids, so names and pictures match the game data.
const CHAMPIONS = [
  [103, 'Ahri'], [84, 'Akali'], [157, 'Yasuo'], [99, 'Lux'], [222, 'Jinx'], [412, 'Thresh'],
  [64, 'Lee Sin'], [122, 'Darius'], [81, 'Ezreal'], [55, 'Katarina'], [89, 'Leona'],
  [112, 'Viktor'], [238, 'Zed'], [267, 'Nami'], [86, 'Garen'], [875, 'Sett'],
  [24, 'Jax'], [17, 'Teemo'], [91, 'Talon'], [555, 'Pyke'], [58, 'Renekton'], [51, 'Caitlyn'],
  [13, 'Ryze'], [62, 'Wukong'], [14, 'Sion'],
]
const ALL_IDS = CHAMPIONS.map(([id]) => id)

// Turn order is the real Summoner's Rift order. MOCK_SIDE=red puts the enemy first.
const MY_CELLS = [0, 1, 2, 3, 4]
const BLUE_FIRST = process.env.MOCK_SIDE !== 'red'
const BAN_ORDER = BLUE_FIRST ? [0, 5, 1, 6, 2, 7, 3, 8, 4, 9] : [5, 0, 6, 1, 7, 2, 8, 3, 9, 4]
const PICK_ORDER = BLUE_FIRST ? [0, 5, 6, 1, 2, 7, 8, 3, 4, 9] : [5, 0, 1, 6, 7, 2, 3, 8, 9, 4]
const BAN_TURNS = BAN_ORDER.map((cell) => ({ type: 'ban', cell }))
// The pick order can change in planning, when two players swap pick order.
let pickOrder = [...PICK_ORDER]
let TURNS = [...BAN_TURNS, ...pickOrder.map((cell) => ({ type: 'pick', cell }))]
function rebuildTurns() {
  TURNS = [...BAN_TURNS, ...pickOrder.map((cell) => ({ type: 'pick', cell }))]
  // A changed order starts again from the planning step for the test.
  step = Math.max(0, Math.min(step, TURNS.length - 1))
}
const BAN_IDS = [24, 17, 91, 555, 58, 51, 13, 62, 14, 81]
const PICK_IDS = { 0: 103, 1: 64, 2: 122, 3: 222, 4: 412, 5: 84, 6: 157, 7: 99, 8: 238, 9: 267 }
const FIRST_PICK_STEP = BAN_TURNS.length

let step = Number(process.env.MOCK_STEP ?? FIRST_PICK_STEP)
let turnStartedAt = Date.now()
const chosen = new Map() // action id -> champion id (hover or lock)
const done = new Set() // action ids the client accepted as locked

let accepted = false
let searching = false
let rerolls = 0
// ARAM champion cards: the game gives two cards, and a third one is rare.
// Until you take a card your champion is 0 and the client offers the whole set.
// The cards you do not take go to the bench. MOCK_CARDS=3 adds the rare third card.
const ARAM_POOL = process.env.MOCK_CARDS === '3' ? [103, 157, 99, 238] : [103, 157, 99]
let aramChampion = 0
let aramTaken = false
let bench = []
let myChampion = 103
let positionSwaps = [
  { id: 11, cellId: 2, state: 'AVAILABLE' },
  { id: 12, cellId: 3, state: 'RECEIVED' },
  // A lane swap the client refuses, to test the error path.
  { id: 13, cellId: 4, state: 'INVALID' },
]
// A champion trade, for the second swap button.
let trades = [{ id: 31, cellId: 2, state: 'AVAILABLE' }]
// Pick order swaps: request uses the other player's cellId, the other ops use the row id.
let pickOrderSwaps = [
  { id: 41, cellId: 1, state: 'AVAILABLE' },
  { id: 42, cellId: 2, state: 'AVAILABLE' },
  { id: 43, cellId: 3, state: 'AVAILABLE' },
  { id: 44, cellId: 4, state: 'AVAILABLE' },
]

// The queue list. 9999 is disabled on purpose, so the app must filter it out.
// 4120 has no name, 1090/1100/1130/1150 are TFT, 2000/820/810 are tutorial/beginner/intro,
// and 3110 is a custom queue. The app must hide them too.
const QUEUES = [
  { id: 2000, description: 'Tutorial Part 1', name: 'Tutorial Part 1', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1], queueAvailability: 'Available', isVisible: true },
  { id: 820, description: 'Beginner', name: 'Beginner', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 810, description: 'Intro', name: 'Intro', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 3110, description: 'SR Draft Pick Custom', name: 'SR Draft Pick Custom', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 3120, description: 'SR All Random', name: 'SR All Random', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 3130, description: 'SR Tournament Draft', name: 'SR Tournament Draft', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 3220, description: 'Howling Abyss All Random', name: 'Howling Abyss All Random', gameMode: 'ARAM', mapId: 12, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  // Custom lobby queue for ARAM: Mayhem. It has sizes 0..14 and must stay hidden; 2400 is the real one.
  { id: 3270, description: 'ARAM: Mayhem', name: 'ARAM: Mayhem', shortName: 'ARAM: Mayhem', gameMode: 'KIWI', type: 'KIWI', category: 'Custom', gameSelectCategory: 'CreateCustom', isCustom: true, mapId: 12, allowablePremadeSizes: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14], queueAvailability: 'Available', isVisible: true },
  { id: 1090, description: 'Normal', name: 'Teamfight Tactics (Normal)', gameMode: 'TFT', type: 'NORMAL_TFT', mapId: 22, allowablePremadeSizes: [1, 2], queueAvailability: 'Available', isVisible: true },
  { id: 1100, description: 'Ranked', name: 'Teamfight Tactics (Ranked)', gameMode: 'TFT', type: 'RANKED_TFT', mapId: 22, allowablePremadeSizes: [1, 2], queueAvailability: 'Available', isVisible: true },
  { id: 1130, description: 'Hyper Roll', name: 'Teamfight Tactics (Hyper Roll)', gameMode: 'TFT', type: 'RANKED_TFT_TURBO', mapId: 22, allowablePremadeSizes: [1, 2, 3, 4], queueAvailability: 'Available', isVisible: true },
  { id: 1150, description: 'Double Up', name: 'Teamfight Tactics (Double Up)', gameMode: 'TFT', type: 'RANKED_TFT_DOUBLE_UP', mapId: 22, allowablePremadeSizes: [2], queueAvailability: 'Available', isVisible: true },
  { id: 4120, description: '', name: '', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 400, description: 'Draft Pick', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 420, description: 'Ranked Solo/Duo', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2], queueAvailability: 'Available', isVisible: true },
  { id: 430, description: 'Blind Pick', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 440, description: 'Ranked Flex', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 5], queueAvailability: 'Available', isVisible: true },
  { id: 450, description: 'ARAM', gameMode: 'ARAM', mapId: 12, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 490, description: 'Quickplay', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 1700, description: 'Arena', gameMode: 'CLASSIC', mapId: 30, allowablePremadeSizes: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], queueAvailability: 'Available', isVisible: true },
  { id: 2400, description: 'ARAM: Mayhem', gameMode: 'KIWI', mapId: 12, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'Available', isVisible: true },
  { id: 9999, description: 'Disabled mode', gameMode: 'CLASSIC', mapId: 11, allowablePremadeSizes: [1, 2, 3, 4, 5], queueAvailability: 'PlatformDisabled', isVisible: false },
]

// Lobby state for invites and mode switch.
let inLobby = true
let lobbyQueueId = null
let sentInvites = []
let receivedInvites = [
  { invitationId: 'inv-1', fromSummonerId: 900002, fromSummonerName: 'Brawishka', gameConfig: { queueId: 450, gameMode: 'ARAM', mapId: 12 }, timestamp: String(Date.now()), state: 'Pending', canAcceptInvitation: true },
  { invitationId: 'inv-2', fromSummonerId: 900003, fromSummonerName: 'NightOwl', gameConfig: { queueId: 440, gameMode: 'CLASSIC', mapId: 11 }, timestamp: String(Date.now() - 60000), state: 'Pending', canAcceptInvitation: true },
]

const defaultQueueId = () => (MODE === 'classic' ? 400 : MODE === 'mayhem' ? 2400 : 450)
const currentQueue = () => QUEUES.find((q) => q.id === (lobbyQueueId ?? defaultQueueId())) ?? QUEUES[0]

const SR_TEAM = [
  { cellId: 0, gameName: 'You', tagLine: 'EUW', assignedPosition: 'MIDDLE', spell1Id: 4, spell2Id: 14 },
  { cellId: 1, gameName: 'JungleMain', tagLine: 'EUW', assignedPosition: 'JUNGLE', spell1Id: 4, spell2Id: 11 },
  { cellId: 2, gameName: 'TopGap', tagLine: 'EUW', assignedPosition: 'TOP', spell1Id: 4, spell2Id: 12 },
  { cellId: 3, gameName: 'AdcDiff', tagLine: 'EUW', assignedPosition: 'BOTTOM', spell1Id: 4, spell2Id: 7 },
  { cellId: 4, gameName: 'WardBot', tagLine: 'EUW', assignedPosition: 'UTILITY', spell1Id: 4, spell2Id: 3 },
]
const SR_ENEMY = [
  { cellId: 5, gameName: '', tagLine: '', assignedPosition: 'TOP', spell1Id: 4, spell2Id: 14 },
  { cellId: 6, gameName: '', tagLine: '', assignedPosition: 'JUNGLE', spell1Id: 4, spell2Id: 11 },
  { cellId: 7, gameName: '', tagLine: '', assignedPosition: 'MIDDLE', spell1Id: 4, spell2Id: 12 },
  { cellId: 8, gameName: '', tagLine: '', assignedPosition: 'BOTTOM', spell1Id: 4, spell2Id: 7 },
  { cellId: 9, gameName: '', tagLine: '', assignedPosition: 'UTILITY', spell1Id: 4, spell2Id: 21 },
]
const ARAM_TEAM = [
  { cellId: 0, gameName: 'You', tagLine: 'EUW', assignedPosition: '', spell1Id: 4, spell2Id: 32 },
  { cellId: 1, gameName: 'JungleMain', tagLine: 'EUW', assignedPosition: '', spell1Id: 4, spell2Id: 32 },
  { cellId: 2, gameName: 'TopGap', tagLine: 'EUW', assignedPosition: '', spell1Id: 32, spell2Id: 13 },
  { cellId: 3, gameName: 'AdcDiff', tagLine: 'EUW', assignedPosition: '', spell1Id: 4, spell2Id: 7 },
  { cellId: 4, gameName: 'WardBot', tagLine: 'EUW', assignedPosition: '', spell1Id: 4, spell2Id: 21 },
]

const timeLeft = () => (TIMER_ZERO ? 0 : Math.max(0, TURN_MS - (Date.now() - turnStartedAt)))

function timer() {
  return {
    phase: PLANNING ? 'PLANNING' : 'BAN_PICK',
    adjustedTimeLeftInPhase: timeLeft(),
    totalTimeInPhase: TURN_MS,
    internalNowInEpochMs: Date.now(),
  }
}

/** All 20 actions of the draft, like the client sends: done, now, or later. */
function actions() {
  return TURNS.map((turn, index) => {
    const id = index + 1
    const completed = !PLANNING && (index < step || done.has(id))
    const isInProgress = !PLANNING && !completed && index === step
    let championId = 0
    if (completed) championId = turn.type === 'ban' ? BAN_IDS[index] : PICK_IDS[turn.cell]
    if (chosen.has(id)) championId = chosen.get(id)
    return {
      id,
      actorCellId: turn.cell,
      type: turn.type,
      championId,
      completed,
      isInProgress,
      isAllyAction: MY_CELLS.includes(turn.cell),
    }
  })
}

function bannedIds() {
  return actions()
    .filter((a) => a.completed && a.type === 'ban' && a.championId > 0)
    .map((a) => a.championId)
}

function championsOn(team) {
  const picks = new Map(
    actions()
      .filter((a) => a.type === 'pick' && a.completed && a.championId > 0)
      .map((a) => [a.actorCellId, a.championId]),
  )
  return team.map((p) => ({ ...p, championId: picks.get(p.cellId) ?? 0, championPickIntent: 0 }))
}

/** ARAM: every player picks at the same time. Your card pick is one pick action. */
function aramActions() {
  const mine = {
    id: 900,
    actorCellId: 0,
    championId: aramChampion,
    type: 'pick',
    completed: aramTaken,
    isInProgress: !aramTaken,
    isAllyAction: true,
  }
  const others = ARAM_TEAM.slice(1).map((player, index) => ({
    id: 901 + index,
    actorCellId: player.cellId,
    championId: PICK_IDS[player.cellId] ?? 84,
    type: 'pick',
    completed: true,
    isInProgress: false,
    isAllyAction: true,
  }))
  return [mine, ...others]
}

function session() {
  const list = actions()
  const mineBans = list
    .filter((a) => a.type === 'ban' && a.completed && MY_CELLS.includes(a.actorCellId))
    .map((a) => a.championId)
  const theirBans = list
    .filter((a) => a.type === 'ban' && a.completed && !MY_CELLS.includes(a.actorCellId))
    .map((a) => a.championId)

  if (MODE !== 'classic') {
    return {
      localPlayerCellId: 0,
      timer: timer(),
      myTeam: ARAM_TEAM.map((p) => (p.cellId === 0 ? { ...p, championId: aramChampion } : { ...p, championId: PICK_IDS[p.cellId] })),
      theirTeam: [{ cellId: 5, gameName: 'Enemy', tagLine: 'EUW', championId: 84, assignedPosition: '', spell1Id: 4, spell2Id: 32 }],
      actions: aramActions().map((a) => [a]),
      bans: { myTeamBans: [], theirTeamBans: [] },
      benchEnabled: true,
      // The client offers the cards until you take one.
      allowSubsetChampionPicks: !aramTaken,
      allowRerolling: false,
      rerollsRemaining: 0,
      benchChampions: bench.map((championId) => ({ championId, isPriority: championId === 99 })),
      trades: [
        { id: 21, cellId: 1, state: 'RECEIVED' },
        { id: 22, cellId: 2, state: 'SENT' },
        { id: 23, cellId: 3, state: 'AVAILABLE' },
      ],
      positionSwaps: [],
      pickOrderSwaps: [],
    }
  }

  return {
    localPlayerCellId: 0,
    timer: timer(),
    myTeam: NO_ACTION ? championsOn(SR_TEAM).map((p) => ({ ...p, championId: 0 })) : championsOn(SR_TEAM),
    theirTeam: championsOn(SR_ENEMY),
    // Bans come first, then picks, each action in its own group like the real client.
    actions: [
      ...list.filter((a) => a.type === 'ban').map((a) => [a]),
      ...list.filter((a) => a.type === 'pick').map((a) => [a]),
    ],
    bans: { myTeamBans: mineBans, theirTeamBans: theirBans },
    positionSwaps,
    trades,
    pickOrderSwaps,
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

let pages = [
  { id: 1, name: 'Ahri electrocute', current: true, selectedPerkIds: [8112, 8126, 8137, 8135, 8224, 8210, 5008, 5008, 5001] },
  { id: 2, name: 'Ahri aery', current: false, selectedPerkIds: [8214, 8224, 8210, 8237, 8304, 8345, 5008, 5010, 5011] },
  { id: 3, name: 'Scaling', current: false, selectedPerkIds: [8005, 9101, 9104, 8014, 8446, 8451, 5001, 5001, 5011] },
]
let currentPageId = 1

/** Swap the pick order of cell 0 and the other player, then rebuild the turn list. */
function applyPickOrderSwap(cellId) {
  const a = pickOrder.indexOf(0)
  const b = pickOrder.indexOf(cellId)
  if (a < 0 || b < 0) return
  ;[pickOrder[a], pickOrder[b]] = [pickOrder[b], pickOrder[a]]
  rebuildTurns()
  console.log(`mock pick order -> ${pickOrder.join(',')}`)
}

/**
 * One swap state change. who: 'me' (the phone's player) or 'them' (the other side).
 * request uses the other player's cellId for pick order swaps and the swap id for the rest.
 */
function doSwap(kind, id, op, who) {
  const list = kind === 'position' ? positionSwaps : kind === 'champion' ? trades : pickOrderSwaps
  const swap =
    op === 'request' && kind === 'order'
      ? list.find((s) => s.cellId === id || s.id === id)
      : list.find((s) => s.id === id)
  if (!swap) return { code: 404, message: `No ${kind} swap for ${op} id ${id}` }
  const state = swap.state
  if (op === 'request') {
    if (!['AVAILABLE', 'BUSY'].includes(state)) return { code: 400, message: `That swap is ${state}, not AVAILABLE` }
    swap.state = who === 'me' ? 'SENT' : 'RECEIVED'
  } else if (op === 'accept' || op === 'decline') {
    const want = who === 'me' ? 'RECEIVED' : 'SENT'
    if (state !== want) return { code: 400, message: `That swap is ${state}; it is not ${op === 'accept' ? 'yours to accept' : 'yours to decline'}` }
    swap.state = op === 'accept' ? 'ACCEPTED' : 'DECLINED'
    if (op === 'accept' && kind === 'order') applyPickOrderSwap(swap.cellId)
  } else {
    const want = who === 'me' ? 'SENT' : 'RECEIVED'
    if (state !== want) return { code: 400, message: `That swap is ${state}; it is not yours to cancel` }
    swap.state = 'CANCELLED'
  }
  console.log(`mock swap ${kind} #${swap.id} ${op} by ${who} -> ${swap.state}`)
  return null
}

function lobbyResponse() {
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
  const queue = currentQueue()
  return {
    localMember: me,
    gameConfig: {
      queueId: queue.id,
      gameMode: queue.gameMode,
      maxLobbySize: Math.max(...queue.allowablePremadeSizes),
    },
    members: [member(900002, 461, 4027, true, 'puuid-a'), member(900003, 88, 29, false, 'puuid-b'), me],
    invitations: sentInvites,
  }
}

const phaseName = () => (accepted ? (LOBBY_ONLY ? 'Lobby' : 'ChampSelect') : LOBBY_ONLY ? 'Lobby' : 'Matchmaking')

const routes = {
  '/lol-gameflow/v1/gameflow-phase': () => phaseName(),
  '/lol-gameflow/v1/session': () => {
    const queue = currentQueue()
    return {
      phase: phaseName(),
      map: { id: queue.mapId ?? 11, gameMode: queue.gameMode },
      gameData: { queue: { id: queue.id } },
    }
  },
  '/lol-summoner/v1/current-summoner': () => ({ gameName: 'TestSummoner', displayName: 'TestSummoner' }),
  '/lol-game-queues/v1/queues': () => QUEUES,
  '/lol-chat/v1/friends': () => [
    { summonerId: 900002, gameName: 'Brawishka', gameTag: 'BXT', availability: 'chat' },
    { summonerId: 900003, gameName: 'NightOwl', gameTag: 'EUW', availability: 'away' },
    { summonerId: 900004, gameName: 'OfflinePal', gameTag: 'EUW', availability: 'offline' },
  ],
  '/lol-lobby/v2/received-invitations': () => receivedInvites,
  '/lol-lobby/v2/lobby': () => (inLobby ? lobbyResponse() : null),
  '/lol-lobby/v2/lobby/matchmaking/search-state': () => ({
    searchState: searching ? 'Searching' : 'Invalid',
    isCurrentlyInQueue: searching,
  }),
  '/lol-summoner/v1/summoners/900001': () => ({ gameName: 'TestSummoner', tagLine: 'EUW', summonerLevel: 214, profileIconId: 5964 }),
  '/lol-summoner/v1/summoners/900002': () => ({ gameName: 'Brawishka', tagLine: 'BXT', summonerLevel: 461, profileIconId: 4027 }),
  '/lol-summoner/v1/summoners/900003': () => ({ gameName: 'NightOwl', tagLine: 'EUW', summonerLevel: 88, profileIconId: 29 }),
  '/lol-matchmaking/v1/ready-check': () =>
    LOBBY_ONLY
      ? null
      : {
          state: accepted ? 'Invalid' : 'InProgress',
          playerResponse: accepted ? 'Accepted' : 'None',
          timer: accepted ? 0 : 20000,
        },
  '/lol-champ-select/v1/session': () => (LOBBY_ONLY ? null : session()),
  '/lol-champ-select/v1/session/timer': () => timer(),
  '/lol-champ-select/v1/pickable-champion-ids': () =>
    ALL_IDS.filter((id) => !bannedIds().includes(id)),
  '/lol-champ-select/v1/bannable-champion-ids': () =>
    ALL_IDS.filter((id) => !bannedIds().includes(id)),
  '/lol-perks/v1/pages': () => pages,
  '/lol-perks/v1/currentpage': () => ({ id: currentPageId, name: pages.find((p) => p.id === currentPageId)?.name ?? '' }),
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

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value)
const isIdList = (value) => Array.isArray(value) && value.length > 0 && value.every((id) => isNumber(id) && id > 0)

const server = https.createServer(
  { cert: fs.readFileSync(CERT), key: fs.readFileSync(KEY) },
  async (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1')
    const path = url.pathname
    const method = req.method
    const send = (code, body) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(body === undefined ? '' : JSON.stringify(body))
    }
    const fail = (code, message) => send(code, { message })
    const readBody = () =>
      new Promise((resolve, reject) => {
        let raw = ''
        req.on('data', (chunk) => {
          raw += chunk
          if (raw.length > 100000) reject(new Error('body too big'))
        })
        req.on('end', () => {
          if (!raw) return resolve({})
          try {
            resolve(JSON.parse(raw))
          } catch {
            reject(new Error('body is not JSON'))
          }
        })
        req.on('error', reject)
      })
    const log = (text) => console.log(`mock ${method} ${path} ${text}`)
    const image = (label) => {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
      res.end(svg(label))
    }

    try {
      // --- pictures ---
      if (method === 'GET' && path.startsWith('/lol-game-data/assets/v1/champion-icons/')) {
        const id = Number(path.split('/').pop().replace('.png', ''))
        return image(CHAMPIONS.find(([champId]) => champId === id)?.[1] ?? '?')
      }
      if (method === 'GET' && path.startsWith('/lol-game-data/assets/v1/perk-images/')) {
        return image(path.split('/').pop().replace(/\.[a-z]+$/, ''))
      }
      if (method === 'GET' && path.startsWith('/lol-game-data/assets/DATA/Spells/')) {
        return image(path.split('/').pop().replace(/\.[a-z]+$/, '').replace('Summoner', ''))
      }

      // --- test controls (not part of the League client) ---
      if (method === 'POST' && path === '/mock/phase') {
        const body = await readBody()
        if (body.step !== undefined && body.step !== null) {
          const next = Number(body.step)
          if (!Number.isInteger(next) || next < 0 || next >= TURNS.length) {
            return fail(400, `step must be 0..${TURNS.length - 1}`)
          }
          step = next
          turnStartedAt = Date.now()
          log(`step -> ${step} (${TURNS[step].type} by cell ${TURNS[step].cell})`)
        } else if (body.next === true) {
          step = Math.min(TURNS.length - 1, step + 1)
          turnStartedAt = Date.now()
          log(`step -> ${step} (${TURNS[step].type} by cell ${TURNS[step].cell})`)
        } else {
          return fail(400, 'send {"step": n} or {"next": true}')
        }
        sendSessionEvent()
        return send(204)
      }

      // --- test control: the other side of a swap ---
      if (method === 'POST' && path === '/mock/remote-swap') {
        const body = await readBody()
        if (!['position', 'champion', 'order'].includes(body.kind)) {
          return fail(400, 'kind must be position, champion or order')
        }
        if (!['request', 'accept', 'decline', 'cancel'].includes(body.op)) {
          return fail(400, 'op must be request, accept, decline or cancel')
        }
        if (!isNumber(body.id) || !Number.isInteger(body.id)) return fail(400, 'id must be a whole number')
        const error = doSwap(body.kind, body.id, body.op, 'them')
        if (error) return fail(error.code, error.message)
        sendSessionEvent()
        return send(204)
      }

      // --- queue ---
      if (method === 'POST' && path === '/lol-matchmaking/v1/ready-check/accept') {
        accepted = true
        log('accepted')
        return send(204)
      }
      if (method === 'POST' && path === '/lol-matchmaking/v1/ready-check/decline') {
        accepted = false
        return send(204)
      }
      if (method === 'POST' && path === '/lol-lobby/v2/lobby/matchmaking/search') {
        if (accepted) return fail(400, 'You cannot start a search inside a draft')
        if (!inLobby) return fail(404, 'No lobby')
        if (searching) return fail(400, 'The search is already on')
        searching = true
        log('search started')
        return send(204)
      }
      if (method === 'DELETE' && path === '/lol-lobby/v2/lobby/matchmaking/search') {
        if (!searching) return fail(404, 'There is no search to cancel')
        searching = false
        log('search cancelled')
        return send(204)
      }

      // --- lobby: create, leave, invite friends ---
      if (method === 'POST' && path === '/lol-lobby/v2/lobby') {
        const body = await readBody()
        const queueId = body.queueId
        if (!isNumber(queueId) || !Number.isInteger(queueId)) return fail(400, 'queueId must be a whole number')
        const queue = QUEUES.find((q) => q.id === queueId)
        if (!queue) return fail(400, `Unknown queue ${queueId}`)
        if (queue.queueAvailability !== 'Available') return fail(400, `Queue ${queueId} is not available`)
        if (accepted) return fail(400, 'You cannot change the lobby in champion select')
        if (searching) return fail(400, 'Stop the search first')
        lobbyQueueId = queueId
        inLobby = true
        log(`new lobby queue ${queueId}`)
        return send(200, lobbyResponse())
      }
      if (method === 'DELETE' && path === '/lol-lobby/v2/lobby') {
        if (accepted) return fail(400, 'You cannot leave the lobby in champion select')
        if (!inLobby) return fail(404, 'No lobby')
        inLobby = false
        searching = false
        log('left the lobby')
        return send(204)
      }
      if (method === 'POST' && path === '/lol-lobby/v2/lobby/invitations') {
        const body = await readBody()
        if (!Array.isArray(body) || body.length === 0) return fail(400, 'Send a list with one invitation')
        for (const item of body) {
          if (!item || typeof item !== 'object' || !Number.isInteger(item.toSummonerId) || item.toSummonerId <= 0) {
            return fail(400, 'toSummonerId must be a positive whole number')
          }
        }
        for (const item of body) {
          sentInvites.push({
            invitationId: `sent-${sentInvites.length + 1}`,
            toSummonerId: item.toSummonerId,
            toSummonerName: '',
            state: 'Pending',
          })
        }
        log(`invited ${body.map((item) => item.toSummonerId).join(',')}`)
        return send(204)
      }
      const inviteMatch = path.match(/^\/lol-lobby\/v2\/received-invitations\/([A-Za-z0-9_-]+)\/(accept|decline)$/)
      if (method === 'POST' && inviteMatch) {
        const [, invitationId, op] = inviteMatch
        const invite = receivedInvites.find((item) => item.invitationId === invitationId)
        if (!invite) return fail(404, `No invitation ${invitationId}`)
        if (op === 'accept') {
          if (accepted) return fail(400, 'INVALID_ROLE_TRANSITION')
          const queue = QUEUES.find((q) => q.id === invite.gameConfig.queueId)
          if (!queue || queue.queueAvailability !== 'Available') return fail(400, 'INVALID_ROLE_TRANSITION')
          lobbyQueueId = queue.id
          inLobby = true
          searching = false
          log(`accepted invite ${invitationId} -> queue ${queue.id}`)
        } else {
          log(`declined invite ${invitationId}`)
        }
        receivedInvites = receivedInvites.filter((item) => item.invitationId !== invitationId)
        return send(204)
      }

      // --- ARAM champion cards (patch 25.13 and later) ---
      if (path === '/lol-lobby-team-builder/champ-select/v1/subset-champion-list') {
        if (method !== 'GET') return fail(405, 'Only GET is allowed here')
        if (MODE === 'classic') return fail(404, 'There is no pickable subset in this mode')
        if (aramTaken) return fail(404, 'There is no available pickable subset champion data now')
        return send(200, ARAM_POOL)
      }

      // --- draft actions ---
      const actionMatch = path.match(/^\/lol-champ-select\/v1\/session\/actions\/(\d+)$/)
      if (method === 'PATCH' && actionMatch) {
        const id = Number(actionMatch[1])
        const listForMode = MODE === 'classic' ? actions() : aramActions()
        const action = listForMode.find((a) => a.id === id)
        if (!action) return fail(404, `No action #${id} in this draft`)
        const body = await readBody()
        const championId = Number(body.championId)
        if (!isNumber(championId) || championId < 0) return fail(400, 'championId must be a number')
        if (championId > 0 && !ALL_IDS.includes(championId)) return fail(400, `Champion ${championId} does not exist`)
        if (championId > 0 && action.type === 'ban' && bannedIds().includes(championId)) {
          return fail(400, 'That champion is already banned')
        }
        if (MODE !== 'classic') {
          // A card pick: the champion must be one of the offered cards, and a lock takes it.
          if (action.completed) return fail(400, 'You already took a champion card')
          if (championId > 0 && !ARAM_POOL.includes(championId)) {
            return fail(400, `Champion ${championId} is not one of your cards`)
          }
          if (championId > 0) aramChampion = championId
          if (body.completed === true) {
            if (aramChampion <= 0) return fail(400, 'Pick a champion card first')
            aramTaken = true
            bench = ARAM_POOL.filter((championIdOnCard) => championIdOnCard !== aramChampion)
            log(`aram card taken: ${aramChampion} · bench ${JSON.stringify(bench)}`)
          }
          sendSessionEvent()
          return send(204)
        }
        if (body.completed === true) {
          if (!action.isInProgress) return fail(400, `Action #${id} is not in progress (it is not that turn)`)
          if (championId <= 0 && !chosen.get(id)) return fail(400, 'Pick a champion first')
          done.add(id)
        }
        if (championId > 0) chosen.set(id, championId)
        log(`action #${id} champion ${championId} completed ${body.completed === true}`)
        // A lock ends the turn: the draft moves to the next action, like the real client.
        if (body.completed === true) {
          step = Math.min(TURNS.length - 1, step + 1)
          turnStartedAt = Date.now()
          log(`turn moves on to step ${step}`)
        }
        sendSessionEvent()
        return send(204)
      }

      const completeMatch = path.match(/^\/lol-champ-select\/v1\/session\/actions\/(\d+)\/complete$/)
      if (method === 'POST' && completeMatch) {
        const id = Number(completeMatch[1])
        const action = actions().find((a) => a.id === id)
        if (!action) return fail(404, `No action #${id} in this draft`)
        if (!action.isInProgress) return fail(400, `Action #${id} is not in progress`)
        if (!chosen.get(id)) return fail(400, 'Pick a champion first')
        done.add(id)
        step = Math.min(TURNS.length - 1, step + 1)
        turnStartedAt = Date.now()
        log(`action #${id} completed, turn moves on to step ${step}`)
        sendSessionEvent()
        return send(204)
      }

      if (method === 'PATCH' && path === '/lol-champ-select/v1/session/my-selection') {
        const body = await readBody()
        const championId = Number(body.championId ?? 0)
        const spell1Id = Number(body.spell1Id ?? 0)
        const spell2Id = Number(body.spell2Id ?? 0)
        if (body.championId !== undefined) {
          if (!isNumber(championId) || championId <= 0) return fail(400, 'championId must be a champion id')
          if (!ALL_IDS.includes(championId)) return fail(400, `Champion ${championId} does not exist`)
          if (bannedIds().includes(championId)) return fail(400, 'That champion is banned')
          myChampion = championId
        } else if (body.spell1Id !== undefined || body.spell2Id !== undefined) {
          const known = (id) => SPELL_LIST.some((s) => s.id === id)
          if (!known(spell1Id)) return fail(400, `Unknown spell 1: ${body.spell1Id}`)
          if (!known(spell2Id)) return fail(400, `Unknown spell 2: ${body.spell2Id}`)
        } else {
          return fail(400, 'Send a championId or two spell ids')
        }
        log(`selection champion ${championId} spells ${spell1Id}/${spell2Id}`)
        return send(204)
      }

      if (method === 'POST' && path === '/lol-champ-select/v1/session/my-selection/reroll') {
        // ARAM has no champion rerolls since patch 25.13: the game gives champion cards.
        if (MODE !== 'classic') return fail(403, 'Reroll is not allowed in this game mode')
        rerolls += 1
        myChampion = CHAMPIONS[(rerolls + 1) % CHAMPIONS.length][0]
        log(`reroll -> ${myChampion}`)
        return send(204)
      }

      if (method === 'POST' && path.startsWith('/lol-champ-select/v1/session/bench/swap/')) {
        const wanted = Number(path.split('/').pop())
        if (!Number.isInteger(wanted)) return fail(400, 'Send a champion id')
        if (!bench.includes(wanted)) return fail(400, `Champion ${wanted} is not on the bench`)
        const mineBefore = MODE === 'classic' ? myChampion : aramChampion
        bench = bench.filter((id) => id !== wanted).concat(mineBefore > 0 ? [mineBefore] : [])
        if (MODE === 'classic') myChampion = wanted
        else aramChampion = wanted
        log(`bench -> ${wanted}`)
        return send(204)
      }

      // --- swaps: request | accept | decline | cancel ---
      const swapMatch = path.match(/^\/lol-champ-select\/v1\/session\/(position-swaps|champion-swaps|trades|pick-order-swaps)\/(\d+)\/(request|accept|decline|cancel)$/)
      if (method === 'POST' && swapMatch) {
        const [, rawKind, rawId, op] = swapMatch
        const kind = rawKind === 'pick-order-swaps' ? 'order' : rawKind === 'position-swaps' ? 'position' : 'champion'
        // These calls take no body (the app sends none). A body is not needed here.
        const error = doSwap(kind, Number(rawId), op, 'me')
        if (error) return fail(error.code, error.message)
        sendSessionEvent()
        return send(204)
      }

      // --- runes ---
      if (method === 'GET' && path.startsWith('/lol-perks/v1/recommended-pages/champion/')) {
        const rune = (id) => {
          const found = PERKS.find(([perkId]) => perkId === id)
          return { id, name: found ? found[1] : `#${id}`, iconPath: `/lol-game-data/assets/v1/perk-images/Perks/${id}.png` }
        }
        const page = (primaryPerkStyleId, secondaryPerkStyleId, ids) => ({
          position: 'MIDDLE',
          isDefaultPosition: true,
          isRecommendationOverride: false,
          keystone: rune(ids[0]),
          perks: ids.map(rune),
          primaryPerkStyleId,
          secondaryPerkStyleId,
          summonerSpellIds: [4, 14],
        })
        return send(200, [
          page(8100, 8200, [8112, 8126, 8137, 8135, 8224, 8210, 5008, 5008, 5001]),
          page(8200, 8300, [8214, 8224, 8210, 8237, 8304, 8345, 5008, 5010, 5011]),
        ])
      }
      if (method === 'GET' && path.startsWith('/lol-perks/v1/recommended-pages-position/champion/')) {
        return fail(404, 'Not found')
      }
      if (method === 'POST' && path === '/lol-perks/v1/pages') {
        const body = await readBody()
        if (typeof body.name !== 'string' || !body.name.trim()) return fail(400, 'A page needs a name')
        if (!isNumber(body.primaryPerkStyleId)) return fail(400, 'A page needs primaryPerkStyleId')
        if (!isNumber(body.subStyleId)) return fail(400, 'A page needs subStyleId')
        if (!isIdList(body.selectedPerkIds)) return fail(400, 'A page needs selectedPerkIds')
        const page = { id: Math.max(...pages.map((p) => p.id)) + 1, current: false, ...body }
        pages = [...pages, page]
        log(`new page ${page.name}`)
        return send(200, page)
      }
      const pageMatch = path.match(/^\/lol-perks\/v1\/pages\/(\d+)$/)
      if (method === 'PUT' && pageMatch) {
        const id = Number(pageMatch[1])
        const page = pages.find((p) => p.id === id)
        if (!page) return fail(404, `No rune page ${id}`)
        const body = await readBody()
        if (typeof body.name !== 'string' || !body.name.trim()) return fail(400, 'A page needs a name')
        if (!isIdList(body.selectedPerkIds)) return fail(400, 'A page needs selectedPerkIds')
        page.name = body.name
        page.selectedPerkIds = body.selectedPerkIds
        log(`page ${id} -> ${page.name}`)
        return send(204)
      }
      if (method === 'DELETE' && pageMatch) {
        const id = Number(pageMatch[1])
        if (!pages.some((p) => p.id === id)) return fail(404, `No rune page ${id}`)
        pages = pages.filter((p) => p.id !== id)
        if (currentPageId === id) currentPageId = pages[0]?.id ?? 0
        log(`page ${id} deleted`)
        return send(204)
      }
      if (method === 'PUT' && path === '/lol-perks/v1/currentpage') {
        const body = await readBody()
        const id = Number(body)
        if (!Number.isInteger(id)) return fail(400, 'Send the page id as a number')
        if (!pages.some((p) => p.id === id)) return fail(404, `No rune page ${id}`)
        currentPageId = id
        pages = pages.map((p) => ({ ...p, current: p.id === id }))
        log(`current page -> ${id}`)
        return send(204)
      }

      // --- plain reads ---
      const route = routes[path]
      if (route) {
        if (method !== 'GET') return fail(405, `${method} is not allowed on ${path}`)
        const value = route()
        if (value === null) return fail(404, 'Not found')
        return send(200, value)
      }
      return fail(404, `The mock has no route ${method} ${path}`)
    } catch (error) {
      return fail(400, error instanceof Error ? error.message : 'bad request')
    }
  },
)

const sockets = new Set()
function sendSessionEvent(type = 'Update') {
  if (LOBBY_ONLY) return // no draft in lobby-only mode
  const frame = JSON.stringify([8, 'OnJsonApiEvent', { uri: '/lol-champ-select/v1/session', eventType: type, data: session() }])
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
  console.log(
    `Turn ${step}: ${TURNS[step]?.type} by cell ${TURNS[step]?.cell}${PLANNING ? ' (planning)' : ''}, ${BLUE_FIRST ? 'blue' : 'red'} side is first pick`,
  )
})
