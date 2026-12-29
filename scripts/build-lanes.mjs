/**
 * Build data/lanes.json from CommunityDragon.
 *
 * Source: the client statistics script, which holds a map of lane to champion id
 * to play rate. The main lane is the lane with the highest rate. Lanes that are
 * played too little are not in the file.
 *
 * Run by hand after a patch:  bun scripts/build-lanes.mjs
 * Needs internet on the PC. The app itself never calls the internet.
 */
import fs from 'node:fs'
import path from 'node:path'

const STATS =
  'https://raw.communitydragon.org/latest/plugins/rcp-fe-lol-champion-statistics/global/default/rcp-fe-lol-champion-statistics.js'
const SUMMARY =
  'https://raw.communitydragon.org/latest/plugins/rcp-be-lol-game-data/global/default/v1/champion-summary.json'
const LANES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'SUPPORT']

async function fetchText(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url} answered ${res.status}`)
  return res.text()
}

const js = await fetchText(STATS)
const summary = JSON.parse(await fetchText(SUMMARY))

// The file is JavaScript, not JSON: pick out the lane maps with a regex.
const rates = {}
const re = /"(TOP|JUNGLE|MIDDLE|BOTTOM|SUPPORT)":\{([^}]*)\}/g
let m
while ((m = re.exec(js))) {
  const lane = m[1]
  rates[lane] = rates[lane] || {}
  for (const part of m[2].split(',')) {
    const [id, rate] = part.replace(/"/g, '').split(':')
    if (id && rate) rates[lane][id] = Number(rate)
  }
}

const out = {}
for (const champ of summary) {
  if (!(champ.id > 0) || champ.id >= 60000) continue // 60001+ are the Jade/Arena copies
  const lanes = LANES.filter((lane) => rates[lane][String(champ.id)] > 0).sort(
    (a, b) => rates[b][String(champ.id)] - rates[a][String(champ.id)],
  )
  if (!lanes.length) continue
  out[String(champ.id)] = { lanes, main: lanes[0] }
}

const file = path.join(process.cwd(), 'data', 'lanes.json')
fs.mkdirSync(path.dirname(file), { recursive: true })
fs.writeFileSync(file, JSON.stringify(out, null, 2) + '\n')
const count = Object.keys(out).length
console.log(`Wrote ${count} champions to ${file}`)
const missing = summary.filter((c) => c.id > 0 && c.id < 60000 && !out[String(c.id)])
if (missing.length) console.log(`No lane data: ${missing.map((c) => `${c.id} ${c.name}`).join(', ')}`)
