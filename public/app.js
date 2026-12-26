const $ = (id) => document.getElementById(id)

const SPELLS = [
  [1, 'Cleanse'],
  [3, 'Exhaust'],
  [4, 'Flash'],
  [6, 'Ghost'],
  [7, 'Heal'],
  [11, 'Smite'],
  [12, 'Teleport'],
  [13, 'Clarity'],
  [14, 'Ignite'],
  [21, 'Barrier'],
  [32, 'Mark'],
]

const asset = (p) => `/api/asset?path=${encodeURIComponent(p)}`

let data = null
// One choice for your pick and one for your ban. A pick hover must never become your ban.
const selectedIds = { pick: 0, ban: 0 }
// The champion you hovered in the planning step. It becomes your pick on the lock-in turn,
// unless it gets banned.
let planningPick = 0
// The last phase and turn we showed. When it changes, the choices start empty again.
let lastStateKey = ''

/** The champion you chose for your current action: the ban or the pick. */
function currentSelection() {
  const draft = data && data.champSelect
  const type = draft && draft.myAction ? draft.myAction.type : ''
  return type === 'ban' ? selectedIds.ban : selectedIds.pick
}
let autoSendFor = ''
let search = ''
let gridKey = ''

/* ---------- server calls ---------- */

async function call(path, body, quiet = false) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`)
    if (!quiet) toast('Done')
    return json
  } catch (error) {
    toast(error.message, true)
    return null
  }
}

let toastTimer = null
function toast(message, isError = false) {
  const el = $('toast')
  el.textContent = message
  el.classList.toggle('err', isError)
  el.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 5000 : 1400)
}

/* ---------- websocket ---------- */

/* One line to the PC window, so a phone problem shows in the log. */
function phoneLog(text) {
  fetch('/api/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  }).catch(() => {})
}

function connect() {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`)
  ws.onopen = () => phoneLog('page connected')
  ws.onmessage = (event) => {
    try {
      data = JSON.parse(event.data)
      render()
    } catch {
      /* ignore */
    }
  }
  ws.onclose = () => {
    $('dot').classList.remove('on')
    phoneLog('page lost the link to the PC (reconnecting)')
    setTimeout(connect, 1500)
  }
}

/* ---------- render ---------- */

function render() {
  if (!data) return
  const connected = Boolean(data.connected)
  $('dot').classList.toggle('on', connected)
  $('summonerName').textContent = data.summonerName || (connected ? 'Connected' : 'No client')
  $('phase').textContent = data.champSelect ? `Champ select · ${data.champSelect.phase}` : data.phase

  const banner = $('banner')
  if (data.error) {
    banner.textContent = data.error
    banner.classList.remove('hidden')
  } else if (!data.champSelect && data.phase === 'ChampSelect') {
    // In the draft, but the client has not given the draft data yet. Say so, do not stay quiet.
    banner.textContent = 'In champion select. Waiting for the draft from the client…'
    banner.classList.remove('hidden')
  } else {
    banner.classList.add('hidden')
  }

  renderReady()
  renderLobby()
  renderDraft()
}

function renderLobby() {
  const card = $('partyCard')
  const lobby = data.lobby
  card.classList.toggle('hidden', !lobby)
  if (!lobby) return
  $('partyTitle').textContent = lobby.modeName
  $('partyCount').textContent = `${lobby.size}/${lobby.maxSize}`

  const find = $('findBtn')
  const cancel = $('cancelFindBtn')
  const inChampSelect = Boolean(data.champSelect)
  // You cannot start a search while you are already in a draft or a game.
  find.classList.toggle('hidden', lobby.isSearching || inChampSelect)
  cancel.classList.toggle('hidden', !lobby.isSearching)
  find.disabled = !lobby.canStart
  $('queueState').textContent = lobby.isSearching
    ? 'Looking for a match…'
    : lobby.canStart
      ? ''
      : 'Only the party leader can start the match.'
  const list = $('partyList')
  list.innerHTML = ''
  for (const member of lobby.members) {
    const li = document.createElement('li')
    if (member.isLocal) li.className = 'me'
    const icon = document.createElement('img')
    icon.className = 'round'
    if (member.icon) icon.src = asset(member.icon)
    icon.alt = ''
    const name = document.createElement('span')
    name.className = 'pname'
    name.textContent = member.isLocal ? `${member.name} (you)` : member.name
    const meta = document.createElement('span')
    meta.className = 'ppos'
    const bits = []
    if (member.level) bits.push(`Lv ${member.level}`)
    if (member.isLeader) bits.push('Leader')
    bits.push(member.ready ? 'Ready' : 'Not ready')
    meta.textContent = bits.join(' · ')
    li.append(icon, name, meta)
    list.append(li)
  }
}

function renderReady() {
  const ready = data.readyCheck
  const active = Boolean(ready && ready.state === 'InProgress')
  $('readyCard').classList.toggle('hidden', !active)
  if (!active) return
  const accepted = ready.playerResponse === 'Accepted'
  $('acceptBtn').disabled = accepted
  $('acceptBtn').textContent = accepted ? 'Accepted' : 'Accept'
  $('soundBtn').textContent = soundOn ? 'Sound: on' : 'Sound: off'
  $('readyState').textContent = accepted
    ? 'You are in. The draft will open here.'
    : 'Your queue popped. Tap accept to get into champ select.'
  // Beep again every 1.5 s until you answer.
  if (accepted || !soundOn) stopPop()
  else startPop()
}

/* ---------- queue pop sound ---------- */

let audioCtx = null
let popTimer = null
let soundOn = localStorage.getItem('soundOn') !== '0'

function enableAudio() {
  const Ctx = window.AudioContext || window.webkitAudioContext
  if (!Ctx) return
  if (!audioCtx) audioCtx = new Ctx()
  if (audioCtx.state === 'suspended') audioCtx.resume()
}
// A phone keeps sound off until the user touches the page once.
window.addEventListener('pointerdown', enableAudio)

function beep() {
  if (!audioCtx || audioCtx.state !== 'running') return
  const now = audioCtx.currentTime
  for (let i = 0; i < 2; i++) {
    const osc = audioCtx.createOscillator()
    const gain = audioCtx.createGain()
    osc.type = 'sine'
    osc.frequency.value = i === 0 ? 880 : 1320
    const start = now + i * 0.18
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.exponentialRampToValueAtTime(0.25, start + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16)
    osc.connect(gain)
    gain.connect(audioCtx.destination)
    osc.start(start)
    osc.stop(start + 0.18)
  }
}

function startPop() {
  if (popTimer) return
  beep()
  navigator.vibrate?.([200, 120, 200])
  popTimer = setInterval(() => {
    beep()
    navigator.vibrate?.([200, 120, 200])
  }, 1500)
}

function stopPop() {
  if (!popTimer) return
  clearInterval(popTimer)
  popTimer = null
}

function renderDraft() {
  const draft = data.champSelect
  $('draft').classList.toggle('hidden', !draft)
  if (!draft) {
    gridKey = ''
    lastCardKey = ''
    timerBase = 0
    timerKeySeen = ''
    selectedIds.pick = 0
    selectedIds.ban = 0
    planningPick = 0
    lastStateKey = ''
    return
  }

  const me = draft.myTeam.find((p) => p.isLocal)
  const action = draft.myAction

  // A new phase or turn: start with no champion chosen, so an old pick can never
  // be banned by mistake. The planning hover, if still free, becomes your pick.
  const stateKey = `${draft.phase}|${action ? action.id : ''}|${action ? action.type : ''}`
  if (stateKey !== lastStateKey) {
    const bannedSet = new Set([...(draft.bans?.mine || []), ...(draft.bans?.theirs || [])].filter((id) => id > 0))
    if (bannedSet.has(planningPick)) planningPick = 0
    // Ban turn: no champion is chosen yet.
    if (action && action.type === 'ban') {
      selectedIds.pick = 0
      selectedIds.ban = 0
    } else if (action && action.type === 'pick' && !action.planning) {
      // Lock-in turn: the planning hover is lockable at once.
      selectedIds.pick = planningPick && !bannedSet.has(planningPick) ? planningPick : 0
      selectedIds.ban = 0
    } else {
      // Planning or waiting: nothing chosen yet.
      selectedIds.pick = 0
      selectedIds.ban = 0
    }
    lastStateKey = stateKey
  }

  // The client sends the time left as a picture of one moment. Keep that moment,
  // then count down here. A new turn starts a new timer. Inside a turn the number
  // only goes down, so the seconds never jump up.
  const turnKey = String(draft.turnKey ?? draft.phase ?? '')
  const sentLeft = Math.max(0, Number(draft.timeLeftMs) || 0)
  if (turnKey !== timerKeySeen) {
    // The log tells which turns the phone started again, and with what number.
    if (timerKeySeen) {
      phoneLog(`timer: new turn ${turnKey} at ${(sentLeft / 1000).toFixed(1)}s`)
    }
    timerKeySeen = turnKey
    timerBase = sentLeft
    timerAt = Date.now()
    timerTotal = Math.max(1, Number(draft.totalMs) || sentLeft || 30000)
  } else if (sentLeft < timeLeftMs()) {
    timerBase = sentLeft
    timerAt = Date.now()
  } else if (sentLeft > timeLeftMs() + 3000) {
    // A much higher number is the start of a new turn in the same phase.
    phoneLog(`timer: jump up ${(timeLeftMs() / 1000).toFixed(1)}s -> ${(sentLeft / 1000).toFixed(1)}s`)
    timerBase = sentLeft
    timerAt = Date.now()
  }
  paintTimer()

  if (action) {
    // There is no hover here: you choose the champion and lock it when your turn starts.
    $('actionTitle').textContent = action.isBan ? 'Ban your champion' : 'Pick your champion'
    // Use the counted-down time, not the value of the last reset. The value of the
    // last reset is the start of the turn (for example 30), and writing it again here
    // made the number jump between the truth and 30 and back many times a second.
    $('actionHint').textContent = action.completed ? 'locked' : `${Math.ceil(timeLeftMs() / 1000)}s`
  } else if (draft.benchEnabled) {
    $('actionTitle').textContent = 'Your champion'
    $('actionHint').textContent = 'pick a card'
  } else if (draft.phase === 'PLANNING') {
    // The step before the bans: you can choose now, and your team sees it.
    $('actionTitle').textContent = 'Pick your champion'
    $('actionHint').textContent = 'choose now'
  } else {
    $('actionTitle').textContent = 'Waiting'
    $('actionHint').textContent = 'not your turn'
  }

  // The champion the client already shows is lockable too, even if the phone did not tap.
  if (action && action.championId > 0) {
    if (draft.phase === 'PLANNING' && action.planning) {
      planningPick = action.championId
      if (!selectedIds.pick) selectedIds.pick = action.championId
    }
    if (action.type === 'pick' && !action.planning && !selectedIds.pick) {
      selectedIds.pick = action.championId
      planningPick = action.championId
    }
    if (action.type === 'ban' && !selectedIds.ban) {
      selectedIds.ban = action.championId
    }
  }
  const chosen = currentSelection() || (action && action.championId ? action.championId : 0)
  const shownId = action && action.championId ? action.championId : me?.championId || chosen
  const shown = data.champions.find((c) => c.id === shownId)
  $('mineIcon').src = shown ? asset(shown.icon) : ''
  $('mineName').textContent = shown ? shown.name : 'No pick yet'
  $('minePos').textContent = positionLabel(me?.assignedPosition) + (me ? ` · ${me.summonerName}` : '')

  const lock = $('lockBtn')
  const canLock = Boolean(action && !action.completed && !action.planning)
  lock.classList.toggle('hidden', !canLock)
  if (canLock) {
    lock.textContent = action.isBan
      ? chosen
        ? `Ban ${nameOf(chosen)}`
        : 'Ban champion'
      : chosen
        ? `Lock in ${nameOf(chosen)}`
        : 'Lock in'
    lock.disabled = !chosen
  }

  // When your turn starts, send the champion you chose earlier so the client shows it.
  if (canLock && chosen && !action.championId) {
    const key = `${action.id}:${chosen}`
    if (autoSendFor !== key) {
      autoSendFor = key
      call('/api/action', { championId: chosen }, true)
    }
  }

  $('gridCard').classList.toggle('hidden', Boolean(draft.benchEnabled))
  $('teamHint').textContent = 'Lane = swap lanes, Pick = swap champions'

  renderPickOrder(draft)
  renderBench(draft)
  renderTeam(draft)
  renderEnemy(draft)
  renderSwaps(draft)
  if (!draft.benchEnabled) renderGrid(draft)
  renderSpells(draft)
  renderRunes(draft)
  reportDraftCard(draft)
}

const ordinal = (n) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`)

/** First pick or second pick, and the order of the picks in this draft. */
function renderPickOrder(draft) {
  const order = draft.pickOrder
  const badge = $('pickBadge')
  const mine = $('pickMine')
  const box = $('pickOrder')
  // ARAM has no turns: everyone takes a card at the same time.
  const aram = Boolean(data.mode && (data.mode.isAram || data.mode.isMayhem))
  if (aram || !order || !Array.isArray(order.steps) || !order.steps.length) {
    badge.classList.add('hidden')
    mine.textContent = ''
    box.innerHTML = ''
    return
  }
  badge.classList.remove('hidden')
  badge.classList.toggle('second', order.side === 'second')
  badge.textContent =
    order.side === 'first' ? 'You pick first' : order.side === 'second' ? 'You pick second' : 'Pick order'
  mine.textContent = order.myTurn
    ? `Your team: ${ordinal(order.myTurn)} pick of ${order.mineCount}`
    : 'All picks are done'
  box.innerHTML = ''
  for (const step of order.steps) {
    const el = document.createElement('span')
    el.className = `pickstep ${step.isMine ? 'us' : 'them'} ${step.state}`
    el.textContent = step.isMine ? 'You' : 'Enemy'
    box.append(el)
  }
}

/* Send one line when the draft card changes, so the PC log shows what the phone shows. */
/** The seconds shown on the phone, counted from the moment the client was read. */
let timerBase = 0
let timerAt = 0
let timerTotal = 30000
// The turn we are counting. A new turn starts the timer again at its own value.
let timerKeySeen = ''

function timeLeftMs() {
  if (!timerBase) return 0
  return Math.max(0, timerBase - (Date.now() - timerAt))
}

function paintTimer() {
  const draft = data && data.champSelect
  if (!draft) return
  const left = timeLeftMs()
  const pct = Math.max(0, Math.min(100, (left / timerTotal) * 100))
  $('timerBar').style.width = `${pct}%`
  const action = draft.myAction
  if (action && !action.completed) {
    $('actionHint').textContent = `${Math.ceil(left / 1000)}s`
  }
}

// Five small steps each second keep the bar and the number smooth.
setInterval(paintTimer, 200)

let lastCardKey = ''
function reportDraftCard(draft) {
  const action = draft.myAction
  const key = `${draft.phase}|${action ? `${action.type}:${action.id}:${action.completed}` : 'none'}|${draft.benchEnabled}`
  if (key === lastCardKey) return
  lastCardKey = key
  const mine = action
    ? `${action.type} #${action.id}${action.completed ? ' locked' : ' open'}${action.planning ? ' (not your turn)' : ''}`
    : 'none'
  phoneLog(`shows phase ${draft.phase}, my action ${mine}, grid ${draft.benchEnabled ? 'off' : 'on'}`)
}

function positionLabel(position) {
  const map = {
    TOP: 'Top',
    JUNGLE: 'Jungle',
    MIDDLE: 'Mid',
    BOTTOM: 'Bottom',
    UTILITY: 'Support',
  }
  return map[position] || (position ? position : 'No position')
}

function nameOf(championId) {
  return data.champions.find((c) => c.id === championId)?.name ?? ''
}

/* ---------- ARAM bench and reroll ---------- */

/**
 * ARAM: the game gives you 2 or 3 champion cards (a third one is rare). There are no
 * rerolls any more since patch 25.13. Your own card shows first, the other cards come
 * from the bench, and a tap takes that champion. Other modes keep the small bench row.
 */
function renderBench(draft) {
  const card = $('benchCard')
  const show = Boolean(draft.benchEnabled)
  card.classList.toggle('hidden', !show)
  if (!show) return

  const aram = Boolean(data.mode && (data.mode.isAram || data.mode.isMayhem))
  const me = draft.myTeam.find((p) => p.isLocal)
  const list = $('benchList')
  list.className = aram ? 'bench cards' : 'bench'
  list.innerHTML = ''

  const mineId = aram && me ? me.championId : 0
  // The cards the client offers now, two or three. A tap takes that card (a lock).
  const offered = aram ? draft.cards ?? [] : []
  const cardMode = offered.length > 0 && !mineId

  $('benchTitle').textContent = aram ? 'Your champion cards' : 'Bench'
  $('benchHint').textContent = aram
    ? cardMode
      ? 'Tap the card you want. The game gives you two or three cards. The cards you do not take go to the bench.'
      : 'Tap a champion to swap your champion for it. Your old champion goes to the bench.'
    : 'Tap a champion to swap your random champion for it.'

  const cards = []
  const seen = new Set()
  if (cardMode) {
    for (const card of offered) {
      seen.add(card.championId)
      cards.push({ championId: card.championId, name: card.name, icon: card.icon, mine: false, card: true })
    }
  }
  if (mineId) {
    const mine = data.champions.find((c) => c.id === mineId)
    cards.push({ championId: mineId, name: mine?.name ?? me.championName ?? `#${mineId}`, icon: mine?.icon ?? '', mine: true })
    seen.add(mineId)
  }
  for (const champ of draft.bench) {
    if (seen.has(champ.championId)) continue
    seen.add(champ.championId)
    cards.push({ championId: champ.championId, name: champ.name, icon: champ.icon, mine: false })
  }

  if (!cards.length) {
    const empty = document.createElement('p')
    empty.className = 'muted'
    empty.textContent = aram
      ? 'No champion cards yet. They show up when the draft starts.'
      : 'The bench is empty.'
    list.append(empty)
    return
  }
  for (const champ of cards) {
    const button = document.createElement('button')
    button.className = `benchChamp${champ.mine ? ' mine' : ''}`
    button.disabled = champ.mine
    const img = document.createElement('img')
    if (champ.icon) img.src = asset(champ.icon)
    img.alt = ''
    const label = document.createElement('span')
    label.textContent = champ.mine ? `${champ.name} (yours)` : champ.name
    button.append(img, label)
    if (!champ.mine) {
      button.addEventListener('click', () => {
        selectedIds.pick = 0
        // A champion card is a pick action: lock it. A bench champion is a bench swap.
        if (champ.card) call('/api/action', { championId: champ.championId, complete: true })
        else call('/api/bench', { championId: champ.championId })
      })
    }
    list.append(button)
  }
}

/* ---------- team and swaps ---------- */

function renderTeam(draft) {
  const list = $('teamList')
  list.innerHTML = ''
  const me = draft.myTeam.find((p) => p.isLocal)
  for (const player of draft.myTeam) {
    const li = document.createElement('li')
    if (player.isLocal) li.className = 'me'
    const icon = document.createElement('img')
    const champ = data.champions.find((c) => c.id === player.championId)
    if (champ) icon.src = asset(champ.icon)
    else icon.className = 'empty'
    icon.alt = ''
    const name = document.createElement('span')
    name.className = 'pname'
    name.textContent = player.isLocal ? `${player.summonerName} (you)` : player.summonerName
    const pos = document.createElement('span')
    pos.className = 'ppos'
    pos.textContent = positionLabel(player.assignedPosition)
    li.append(icon, name, pos)
    if (!player.isLocal) {
      li.append(swapButtons(draft, player, me))
    }
    list.append(li)
  }
}

function renderEnemy(draft) {
  const list = $('enemyList')
  list.innerHTML = ''
  const team = draft.theirTeam || []
  team.forEach((player, index) => {
    const li = document.createElement('li')
    const icon = document.createElement('img')
    const champ = data.champions.find((c) => c.id === player.championId)
    if (champ) icon.src = asset(champ.icon)
    else icon.className = 'empty'
    icon.alt = ''
    const name = document.createElement('span')
    name.className = 'pname'
    name.textContent =
      player.summonerName && player.summonerName !== 'Unknown'
        ? player.summonerName
        : `Enemy ${index + 1}`
    const pos = document.createElement('span')
    pos.className = 'ppos'
    pos.textContent = champ ? champ.name : 'no pick yet'
    li.append(icon, name, pos)
    list.append(li)
  })

  const banned = [...(draft.bans?.mine || []), ...(draft.bans?.theirs || [])]
    .filter((id) => id > 0)
    .map(nameOf)
    .filter(Boolean)
  $('bansLine').textContent = banned.length ? `Banned: ${banned.join(', ')}` : 'No bans yet'
}

/* Two buttons on every teammate: one for a lane swap, one for a champion swap. */
function swapButtons(draft, player, me) {
  const wrap = document.createElement('span')
  wrap.className = 'swapbtns'
  const lane = document.createElement('button')
  lane.className = 'swapbtn'
  lane.textContent = 'Lane'
  lane.addEventListener('click', () => requestSwap(draft, player, 'position'))
  const pick = document.createElement('button')
  pick.className = 'swapbtn'
  pick.textContent = 'Pick'
  pick.addEventListener('click', () => requestSwap(draft, player, 'champion'))
  wrap.append(lane, pick)
  return wrap
}

function requestSwap(draft, player, kind) {
  const me = draft.myTeam.find((p) => p.isLocal)
  // Say why the button cannot work, instead of a silent miss.
  if (kind === 'champion' && !(me && me.championId && player.championId)) {
    toast('A champion swap needs a champion on both sides', true)
    return
  }
  if (kind === 'position' && me && !me.assignedPosition) {
    toast('This mode has no lanes to swap', true)
    return
  }
  const swap = (draft.swaps || []).find(
    (s) =>
      s.cellId === player.cellId &&
      s.kind === kind &&
      ['AVAILABLE', 'BUSY', 'NONE'].includes(s.state.toUpperCase()),
  )
  if (!swap) {
    toast(`No ${swapNoun(kind)} with ${player.summonerName} is possible now`, true)
    return
  }
  call(`/api/swap/${kind}/${swap.id}/request`)
}

function swapNoun(kind) {
  return kind === 'champion' ? 'champion swap' : 'lane swap'
}

function renderSwaps(draft) {
  const box = $('swapList')
  box.innerHTML = ''
  // Only real requests: one from a teammate, or one you sent.
  const swaps = (draft.swaps || []).filter(
    (s) => s.direction === 'in' || (s.direction === 'out' && s.fromName),
  )
  if (!swaps.length) return
  const wrap = document.createElement('div')
  wrap.className = 'swaps'
  for (const swap of swaps) {
    const row = document.createElement('div')
    row.className = 'swap'
    const label = document.createElement('span')
    label.className = 'grow'
    const noun = swapNoun(swap.kind)
    if (swap.direction === 'in') {
      label.textContent = `${swap.fromName} asked you for a ${noun}`
      const accept = document.createElement('button')
      accept.textContent = 'Accept'
      accept.className = 'primary'
      accept.addEventListener('click', () => call(`/api/swap/${swap.kind}/${swap.id}/accept`))
      const decline = document.createElement('button')
      decline.textContent = 'No'
      decline.className = 'ghost'
      decline.addEventListener('click', () => call(`/api/swap/${swap.kind}/${swap.id}/decline`))
      row.append(label, accept, decline)
    } else {
      label.textContent = `You asked ${swap.fromName} for a ${noun}. Waiting…`
      const cancel = document.createElement('button')
      cancel.textContent = 'Cancel'
      cancel.className = 'ghost'
      cancel.addEventListener('click', () => call(`/api/swap/${swap.kind}/${swap.id}/cancel`))
      row.append(label, cancel)
    }
    wrap.append(row)
  }
  box.append(wrap)
}

/* ---------- champion grid ---------- */

function renderGrid(draft) {
  const key = data.champions.map((c) => c.id).join(',')
  const grid = $('grid')
  if (key !== gridKey) {
    gridKey = key
    grid.innerHTML = ''
    for (const champ of data.champions) {
      const button = document.createElement('button')
      button.className = 'champ'
      button.dataset.id = String(champ.id)
      button.dataset.name = `${champ.name} ${champ.alias}`.toLowerCase()
      const img = document.createElement('img')
      img.src = asset(champ.icon)
      img.alt = champ.name
      img.loading = 'lazy'
      const label = document.createElement('span')
      label.textContent = champ.name
      button.append(img, label)
      button.addEventListener('click', () => {
        // Read the draft now: the buttons are built once and the turn changes under them.
        const current = data && data.champSelect
        if (!current) return
        if (button.dataset.blocked === '1') {
          phoneLog(`tap ${champ.id} is dimmed on the page, so the app did not send it`)
          toast('The client does not allow this champion here now', true)
          return
        }
        chooseChampion(current, champ.id)
      })
      grid.append(button)
    }
  }

  const myAction = draft.myAction
  // For a ban the client takes any champion, so the ban list must not dim the grid.
  // It did dim it before, and taps on the dimmed champions never left the phone.
  const pickable =
    myAction && !myAction.isBan && myAction.pickableIds?.length ? new Set(myAction.pickableIds) : null
  const banned = new Set(
    [...(draft.bans?.mine || []), ...(draft.bans?.theirs || [])].filter((id) => id > 0),
  )
  // A banned champion can never be your pick. Drop the old choice, so the grid and the
  // lock button do not offer it again.
  if (banned.has(selectedIds.pick)) selectedIds.pick = 0
  if (banned.has(selectedIds.ban)) selectedIds.ban = 0
  if (banned.has(planningPick)) planningPick = 0
  for (const button of grid.children) {
    const id = Number(button.dataset.id)
    const visible = !search || button.dataset.name.includes(search)
    const isBanned = banned.has(id)
    // A banned champion, or a champion you cannot pick, is dimmed. It stays tappable,
    // so a tap always reaches the PC and the log shows it.
    const blocked = isBanned || Boolean(pickable && !pickable.has(id))
    button.classList.toggle('hidden', !visible)
    button.classList.toggle('selected', id === currentSelection())
    button.classList.toggle('done', blocked)
    button.dataset.blocked = blocked ? '1' : ''
  }
}

function chooseChampion(draft, championId) {
  // Keep the choice for the kind of action your turn shows: ban or pick.
  const kind = draft.myAction && draft.myAction.type === 'ban' ? 'ban' : 'pick'
  selectedIds[kind] = championId
  // Remember a planning hover, so the lock-in turn can use it at once.
  if (draft.myAction && draft.myAction.planning) planningPick = championId
  if (!draft.myAction && draft.phase === 'PLANNING') planningPick = championId
  if (!draft.myAction) {
    // Planning step, or a turn of someone else: still send the champion, so the client
    // shows it to your team as a hover.
    phoneLog(`tap ${championId} with no action of mine (phase ${draft.phase})`)
    call('/api/action', { championId }, true).then((res) => {
      if (res && res.hovered) toast('Your team can see your champion.')
      else toast('Saved on this page only. Your team cannot see it yet.', true)
    })
    render()
    return
  }
  if (draft.myAction.planning) {
    // Not your turn yet: the champion becomes a hover, so your team can see it.
    call('/api/action', { championId }, true).then((res) => {
      if (res && res.hovered) toast('Your team can see your champion.')
      else toast('Saved on this page only. Your team cannot see it yet.', true)
    })
  } else {
    call('/api/action', { championId })
  }
  render()
}

/* ---------- summoner spells ---------- */

function renderSpells(draft) {
  const list =
    data.spells && data.spells.length
      ? data.spells.map((s) => [s.id, s.name])
      : SPELLS
  const signature = list.map(([id]) => id).join(',')
  for (const id of ['spell1', 'spell2']) {
    const select = $(id)
    if (select.dataset.signature !== signature) {
      select.dataset.signature = signature
      select.innerHTML = ''
      for (const [value, name] of list) {
        const option = document.createElement('option')
        option.value = String(value)
        option.textContent = name
        select.append(option)
      }
      delete select.dataset.touched
    }
  }
  const me = draft.myTeam.find((p) => p.isLocal)
  if (!me) return
  if (!$('spell1').dataset.touched) {
    if (me.spell1Id) $('spell1').value = String(me.spell1Id)
    if (me.spell2Id) $('spell2').value = String(me.spell2Id)
  }
}

/* ---------- runes: pages ---------- */

function renderRunes(draft) {
  const enabled = data.mode ? data.mode.runesEnabled : true
  $('runesCard').classList.toggle('hidden', !enabled)
  if (!enabled) return

  const select = $('runePage')
  const signature = data.pages.map((p) => p.id).join(',')
  if (select.dataset.signature !== signature) {
    select.dataset.signature = signature
    select.innerHTML = ''
    for (const page of data.pages) {
      const option = document.createElement('option')
      option.value = String(page.id)
      option.textContent = page.name
      if (page.current) option.selected = true
      select.append(option)
    }
  }
  $('currentPage').textContent = draft.currentPageName
    ? `Active page: ${draft.currentPageName}`
    : 'No active rune page'
  renderRecommendedRunes(draft)
  renderRuneBuilder()
}

/* ---------- runes: recommended pages ---------- */

let recKey = ''
let recPages = []
let recLoading = false

function renderRecommendedRunes(draft) {
  const box = $('runeRecommended')
  const list = $('runeRecommendedList')
  const me = draft.myTeam.find((p) => p.isLocal)
  const championId = me ? me.championId : 0
  if (!championId) {
    box.classList.add('hidden')
    list.innerHTML = ''
    recKey = ''
    recPages = []
    return
  }
  box.classList.remove('hidden')
  const position = (me.assignedPosition || '').toUpperCase()
  const mapId = (data.mode && data.mode.mapId) || 11
  const key = `${championId}|${position}|${mapId}`

  if (key !== recKey) {
    recKey = key
    recPages = []
    recLoading = true
    const query = `championId=${championId}&position=${encodeURIComponent(position)}&mapId=${mapId}`
    fetch(`/api/runes/recommended?${query}`)
      .then((res) => res.json().catch(() => ({})))
      .then((json) => {
        // A newer champion or lane may have replaced this answer.
        if (key !== recKey) return
        recPages = json.pages || []
      })
      .catch(() => {
        if (key === recKey) recPages = []
      })
      .finally(() => {
        if (key !== recKey) return
        recLoading = false
        render()
      })
  }

  list.innerHTML = ''
  if (!recPages.length) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = recLoading ? 'Loading recommendations…' : 'No recommendation for this champion and lane'
    list.append(note)
    return
  }
  for (const page of recPages) {
    const row = document.createElement('div')
    row.className = 'rec'
    const head = document.createElement('div')
    head.className = 'head'
    if (page.primaryIcon) {
      const icon = document.createElement('img')
      icon.src = asset(page.primaryIcon)
      icon.alt = page.primaryName
      head.append(icon)
    }
    const label = document.createElement('span')
    label.className = 'grow'
    label.textContent = `${page.name} · ${page.primaryName} + ${page.subName}`
    const use = document.createElement('button')
    use.className = 'primary'
    use.textContent = 'Use'
    use.addEventListener('click', () => useRecommended(page))
    head.append(label, use)

    const perks = document.createElement('div')
    perks.className = 'recPerks'
    for (const perk of page.perks || []) {
      const icon = document.createElement('img')
      if (perk.icon) icon.src = asset(perk.icon)
      icon.alt = perk.name
      icon.title = perk.name
      icon.loading = 'lazy'
      perks.append(icon)
    }
    row.append(head, perks)
    list.append(row)
  }
}

function useRecommended(page) {
  if ((page.selectedPerkIds || []).length !== 9) {
    toast('This recommendation is incomplete', true)
    return
  }
  const pageId = Number($('runePage').value)
  call('/api/runes/page', {
    pageId: Number.isInteger(pageId) ? pageId : undefined,
    name: page.name,
    primaryStyleId: page.primaryStyleId,
    subStyleId: page.subStyleId,
    selectedPerkIds: page.selectedPerkIds,
  })
}

/* ---------- runes: full builder ---------- */

let runeTree = null
let runeLoading = false
let runeOpen = false
let runeSel = { primary: 0, secondary: 0, keystone: 0, slots: [0, 0, 0], second: [], shards: [0, 0, 0] }

async function loadRuneTree() {
  if (runeTree || runeLoading) return
  runeLoading = true
  try {
    const res = await fetch('/api/runes/tree')
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(json.error || 'Could not load the runes')
    runeTree = json.styles || []
  } catch (error) {
    toast(error.message, true)
    runeTree = []
  } finally {
    runeLoading = false
    renderRuneBuilder()
  }
}

const styleById = (id) => (runeTree || []).find((s) => s.id === id)
const keystoneSlot = (style) => style.slots.find((s) => s.type === 'kKeyStone')
const regularSlots = (style) => style.slots.filter((s) => s.type !== 'kKeyStone' && s.type !== 'kStatMod')
const shardSlots = (style) => style.slots.filter((s) => s.type === 'kStatMod')

function smallLabel(text) {
  const el = document.createElement('div')
  el.className = 'muted runeLabel'
  el.textContent = text
  return el
}

function styleRow(selectedId, onPick, disabledIds = []) {
  const row = document.createElement('div')
  row.className = 'styles'
  for (const style of runeTree || []) {
    if (disabledIds.includes(style.id)) continue
    const button = document.createElement('button')
    button.className = 'styleBtn'
    button.classList.toggle('selected', style.id === selectedId)
    const img = document.createElement('img')
    if (style.icon) img.src = asset(style.icon)
    img.alt = style.name
    const label = document.createElement('span')
    label.textContent = style.name
    button.append(img, label)
    button.addEventListener('click', () => onPick(style.id))
    row.append(button)
  }
  return row
}

function perkRow(perks, selectedId, onPick) {
  const row = document.createElement('div')
  row.className = 'perks'
  for (const perk of perks) {
    const button = document.createElement('button')
    button.className = 'perk'
    button.classList.toggle('selected', perk.id === selectedId)
    const img = document.createElement('img')
    if (perk.icon) img.src = asset(perk.icon)
    img.alt = perk.name
    img.loading = 'lazy'
    const label = document.createElement('span')
    label.textContent = perk.name
    button.append(img, label)
    button.addEventListener('click', () => onPick(perk.id))
    row.append(button)
  }
  return row
}

function findStyleForPerk(perkId, kind) {
  for (const style of runeTree || []) {
    if (kind === 'keystone') {
      const ks = keystoneSlot(style)
      if (ks && ks.perks.some((p) => p.id === perkId)) return style
    } else if (kind === 'regular') {
      if (regularSlots(style).some((s) => s.perks.some((p) => p.id === perkId))) return style
    } else if (shardSlots(style).some((s) => s.perks.some((p) => p.id === perkId))) {
      return style
    }
  }
  return null
}

// Fill the builder from an existing page, so the user can edit it.
function loadRuneSelFromIds(ids) {
  if (!Array.isArray(ids) || ids.length !== 9 || !runeTree || !runeTree.length) return false
  const [keystone, s1, s2, s3, sec1, sec2, sh1, sh2, sh3] = ids.map(Number)
  const primaryStyle = findStyleForPerk(keystone, 'keystone')
  if (!primaryStyle) return false
  runeSel.primary = primaryStyle.id
  runeSel.keystone = keystone
  const primaryRegular = regularSlots(primaryStyle)
  runeSel.slots = [0, 0, 0]
  ;[s1, s2, s3].forEach((perkId) => {
    const idx = primaryRegular.findIndex((slot) => slot.perks.some((p) => p.id === perkId))
    if (idx >= 0) runeSel.slots[idx] = perkId
  })
  const secStyle = findStyleForPerk(sec1, 'regular') || findStyleForPerk(sec2, 'regular')
  if (secStyle && secStyle.id !== primaryStyle.id) {
    runeSel.secondary = secStyle.id
    const secRegular = regularSlots(secStyle)
    runeSel.second = []
    ;[sec1, sec2].forEach((perkId) => {
      const idx = secRegular.findIndex((slot) => slot.perks.some((p) => p.id === perkId))
      if (idx >= 0 && !runeSel.second.some((p) => p.slot === idx)) {
        runeSel.second.push({ slot: idx, id: perkId })
      }
    })
  } else {
    runeSel.secondary = 0
    runeSel.second = []
  }
  runeSel.shards = [sh1, sh2, sh3]
  return true
}

function runeIds() {
  const primary = styleById(runeSel.primary)
  const secondary = styleById(runeSel.secondary)
  if (!primary || !secondary) return []
  const second = [...runeSel.second].sort((a, b) => a.slot - b.slot).map((p) => p.id)
  const ids = [runeSel.keystone, ...runeSel.slots, ...second, ...runeSel.shards]
  return ids.every((id) => id > 0) ? ids : []
}

function renderRuneBuilder() {
  const box = $('runeBuilder')
  box.classList.toggle('hidden', !runeOpen)
  if (!runeOpen) return

  box.innerHTML = ''
  if (!runeTree) {
    box.append(smallLabel('Loading runes…'))
    loadRuneTree()
    return
  }
  if (!runeTree.length) {
    box.append(smallLabel('Rune data is not available.'))
    return
  }

  const primary = styleById(runeSel.primary)
  const secondary = styleById(runeSel.secondary)

  // Let the user load the selected page into the builder, to edit it.
  const loadBtn = document.createElement('button')
  loadBtn.className = 'ghost wide'
  loadBtn.textContent = 'Load selected page into builder'
  loadBtn.addEventListener('click', () => {
    const pageId = Number($('runePage').value)
    const page = (data.pages || []).find((p) => p.id === pageId)
    if (!page || !loadRuneSelFromIds(page.selectedPerkIds)) {
      toast('This page cannot be loaded', true)
      return
    }
    toast('Page loaded. Change runes, then apply.')
    renderRuneBuilder()
  })
  box.append(loadBtn)

  box.append(smallLabel('Primary tree'))
  box.append(
    styleRow(runeSel.primary, (id) => {
      runeSel.primary = id
      if (runeSel.secondary === id) runeSel.secondary = 0
      runeSel.keystone = 0
      runeSel.slots = [0, 0, 0]
      runeSel.second = []
      runeSel.shards = [0, 0, 0]
      renderRuneBuilder()
    }),
  )

  if (primary) {
    const keystone = keystoneSlot(primary)
    if (keystone) {
      box.append(smallLabel('Keystone'))
      box.append(
        perkRow(keystone.perks, runeSel.keystone, (id) => {
          runeSel.keystone = runeSel.keystone === id ? 0 : id
          renderRuneBuilder()
        }),
      )
    }
    regularSlots(primary).forEach((slot, index) => {
      box.append(smallLabel(slot.label || 'Primary rune'))
      box.append(
        perkRow(slot.perks, runeSel.slots[index], (id) => {
          runeSel.slots[index] = runeSel.slots[index] === id ? 0 : id
          renderRuneBuilder()
        }),
      )
    })
  }

  box.append(smallLabel('Secondary tree'))
  box.append(
    styleRow(
      runeSel.secondary,
      (id) => {
        runeSel.secondary = id
        runeSel.second = []
        renderRuneBuilder()
      },
      runeSel.primary ? [runeSel.primary] : [],
    ),
  )

  if (secondary) {
    regularSlots(secondary).forEach((slot, index) => {
      const here = runeSel.second.find((p) => p.slot === index)
      box.append(smallLabel(slot.label || 'Secondary rune'))
      box.append(
        perkRow(slot.perks, here?.id ?? 0, (id) => {
          const picked = runeSel.second.find((p) => p.slot === index)
          if (picked && picked.id === id) {
            runeSel.second = runeSel.second.filter((p) => p.slot !== index)
          } else if (picked) {
            picked.id = id
          } else if (runeSel.second.length < 2) {
            runeSel.second.push({ slot: index, id })
          } else {
            toast('You can pick only two secondary runes', true)
            return
          }
          renderRuneBuilder()
        }),
      )
    })
  }

  const shardsFrom = primary ?? runeTree[0]
  shardSlots(shardsFrom).forEach((slot, index) => {
    box.append(smallLabel(slot.label || 'Stat shard'))
    box.append(
      perkRow(slot.perks, runeSel.shards[index], (id) => {
        runeSel.shards[index] = runeSel.shards[index] === id ? 0 : id
        renderRuneBuilder()
      }),
    )
  })

  const ids = runeIds()
  const apply = document.createElement('button')
  apply.className = 'primary wide'
  apply.textContent = ids.length ? 'Apply these runes' : 'Pick every rune first'
  apply.disabled = !ids.length
  apply.addEventListener('click', () => {
    if (!ids.length) return
    const pageId = Number($('runePage').value)
    const page = (data.pages || []).find((p) => p.id === pageId)
    call('/api/runes/page', {
      pageId: Number.isInteger(pageId) ? pageId : undefined,
      name: page ? page.name : undefined,
      primaryStyleId: runeSel.primary,
      subStyleId: runeSel.secondary,
      selectedPerkIds: ids,
    })
  })
  box.append(apply)
}

/* ---------- events ---------- */

$('acceptBtn').addEventListener('click', () => call('/api/ready/accept'))
$('soundBtn').addEventListener('click', () => {
  soundOn = !soundOn
  localStorage.setItem('soundOn', soundOn ? '1' : '0')
  enableAudio()
  if (!soundOn) stopPop()
  renderReady()
})
$('declineBtn').addEventListener('click', () => call('/api/ready/decline'))
$('findBtn').addEventListener('click', () => call('/api/lobby/find'))
$('cancelFindBtn').addEventListener('click', () => call('/api/lobby/cancel'))
$('lockBtn').addEventListener('click', () => {
  const chosen = currentSelection()
  const draft = data && data.champSelect
  const isBan = Boolean(draft && draft.myAction && draft.myAction.isBan)
  if (!chosen) return
  const kind = isBan ? 'ban' : 'pick'
  // One tap must not lock a champion for the other kind of action.
  call('/api/action', { championId: chosen, complete: true, kind }).then((res) => {
    // The choice is used up. The next ban or pick starts with no champion.
    if (res && res.completed) {
    selectedIds[kind] = 0
    if (kind === 'pick') planningPick = 0
  }
    render()
  })
})
$('search').addEventListener('input', (event) => {
  search = event.target.value.trim().toLowerCase()
  render()
})
$('spell1').addEventListener('change', (event) => {
  $('spell1').dataset.touched = '1'
  applySpells()
})
$('spell2').addEventListener('change', (event) => {
  $('spell2').dataset.touched = '1'
  applySpells()
})
$('spellApply').addEventListener('click', applySpells)
$('runeApply').addEventListener('click', () => call('/api/runes', { pageId: Number($('runePage').value) }))
$('runeBuildToggle').addEventListener('click', () => {
  runeOpen = !runeOpen
  $('runeBuildToggle').textContent = runeOpen ? 'Hide the rune builder' : 'Build a rune page'
  if (runeOpen) {
    // Start from the page the user picked, so they edit it instead of starting blank.
    const pageId = Number($('runePage').value)
    const loadFromPage = () => {
      const page = (data.pages || []).find((p) => p.id === pageId)
      if (page) loadRuneSelFromIds(page.selectedPerkIds)
      renderRuneBuilder()
    }
    if (runeTree) loadFromPage()
    else loadRuneTree().then(loadFromPage)
  } else {
    renderRuneBuilder()
  }
})

function applySpells() {
  call('/api/spells', {
    spell1Id: Number($('spell1').value),
    spell2Id: Number($('spell2').value),
  })
}

connect()
