/**
 * Step 0 of V1.2: look at the client paths for lobby, invites, friends and swaps.
 *
 * This script sends GET calls only. It never changes the account or the lobby.
 * There is no POST, PATCH, PUT or DELETE in this file.
 *
 * Usage: "bun" scripts/probe-lcu.mjs
 * Or with a lockfile: LCU_LOCKFILE=/tmp/lol-mock/lockfile "bun" scripts/probe-lcu.mjs
 *
 * The answers go in tmp/probe-lcu-result.json and a short summary prints on screen.
 */
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'

const RELATIVE = [
  'Riot Games\\League of Legends\\lockfile',
  'Program Files\\Riot Games\\League of Legends\\lockfile',
  'Program Files (x86)\\Riot Games\\League of Legends\\lockfile',
]

/** Same places as the app: the override, then all drives D: to Z:, then C:, then macOS. */
function lockfileCandidates() {
  const list = []
  if (process.env.LCU_LOCKFILE) list.push(process.env.LCU_LOCKFILE)
  if (process.platform === 'win32') {
    for (let code = 68; code <= 90; code++) {
      const drive = String.fromCharCode(code)
      for (const rel of RELATIVE) list.push(`${drive}:\\${rel}`)
    }
    for (const rel of RELATIVE) list.push(`C:\\${rel}`)
  }
  list.push('/Applications/League of Legends.app/Contents/LoL/lockfile')
  return list
}

function readLockfile() {
  for (const file of lockfileCandidates()) {
    try {
      const parts = fs.readFileSync(file, 'utf8').trim().split(':')
      if (parts.length !== 5) continue
      const port = Number(parts[2])
      if (!Number.isInteger(port) || port <= 0 || port > 65535) continue
      return { port, password: parts[3], file }
    } catch {
      // try the next path
    }
  }
  return null
}

/** One GET call. Returns the status and the text. Never throws for an HTTP status. */
function getJson(creds, urlPath) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: creds.port,
        path: urlPath,
        method: 'GET',
        rejectUnauthorized: false,
        signal: AbortSignal.timeout(4000),
        headers: {
          Authorization: 'Basic ' + Buffer.from(`riot:${creds.password}`).toString('base64'),
          Accept: 'application/json',
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.setTimeout(4000, () => req.destroy(new Error('no answer in time')))
    req.on('error', reject)
    req.end()
  })
}

// GET only. These are the paths from PLAN-V1.2.md, step 0.
const PATHS = [
  ['lobby', '/lol-lobby/v2/lobby'],
  ['search-state', '/lol-lobby/v2/lobby/matchmaking/search-state'],
  ['received-invitations', '/lol-lobby/v2/received-invitations'],
  ['sent-invitations', '/lol-lobby/v2/lobby/invitations'],
  ['friends', '/lol-chat/v1/friends'],
  ['phase', '/lol-gameflow/v1/gameflow-phase'],
  ['draft', '/lol-champ-select/v1/session'],
  ['pick-order-swaps', '/lol-champ-select/v1/session/pick-order-swaps'],
  ['position-swaps', '/lol-champ-select/v1/session/position-swaps'],
]

/** A short summary: keys of an object, or the count and first keys of a list. */
function brief(value) {
  if (Array.isArray(value)) {
    const first = value[0]
    const keys = first && typeof first === 'object' ? Object.keys(first) : []
    return `list of ${value.length}${keys.length ? ' (item keys: ' + keys.join(', ') + ')' : ''}`
  }
  if (value && typeof value === 'object') {
    return `object (keys: ${Object.keys(value).join(', ')})`
  }
  return JSON.stringify(value)
}

async function main() {
  const creds = readLockfile()
  if (!creds) {
    console.log('No lockfile found. Open the League client, or set LCU_LOCKFILE.')
    process.exitCode = 1
    return
  }
  console.log(`Lockfile: ${creds.file}`)
  console.log(`Client port: ${creds.port}`)
  console.log('GET only. This probe does not change the account or the lobby.')
  console.log('')

  const result = { at: new Date().toISOString(), port: creds.port, paths: {} }

  for (const [name, urlPath] of PATHS) {
    try {
      const res = await getJson(creds, urlPath)
      let body = res.text
      try {
        if (res.text) body = JSON.parse(res.text)
      } catch {
        // keep plain text
      }
      result.paths[name] = { path: urlPath, status: res.status, body }
      const line = res.status >= 200 && res.status < 300 ? brief(body) : res.text.trim().slice(0, 120)
      console.log(`${String(res.status).padEnd(3)} ${name.padEnd(21)} ${line}`)
    } catch (error) {
      result.paths[name] = { path: urlPath, status: 0, error: String(error?.message ?? error) }
      console.log(`ERR ${name.padEnd(21)} ${String(error?.message ?? error)}`)
    }
  }

  const outDir = path.join(process.cwd(), 'tmp')
  fs.mkdirSync(outDir, { recursive: true })
  const outFile = path.join(outDir, 'probe-lcu-result.json')
  fs.writeFileSync(outFile, JSON.stringify(result, null, 2))
  console.log('')
  console.log(`Full answers: ${outFile}`)
}

await main()
