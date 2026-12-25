import fs from 'node:fs'
import https from 'node:https'
import WebSocket from 'ws'

export type Creds = { port: number; password: string; protocol: string }

const RELATIVE = [
  'Riot Games\\League of Legends\\lockfile',
  'Program Files\\Riot Games\\League of Legends\\lockfile',
  'Program Files (x86)\\Riot Games\\League of Legends\\lockfile',
]

/** Every place the lockfile can be: the override, then all drives, then macOS. */
function candidatePaths(): string[] {
  const list: string[] = []
  if (process.env.LCU_LOCKFILE) list.push(process.env.LCU_LOCKFILE)
  if (process.platform === 'win32') {
    for (let code = 68; code <= 90; code++) {
      const drive = String.fromCharCode(code) // D: to Z:
      for (const rel of RELATIVE) list.push(`${drive}:\\${rel}`)
    }
    for (const rel of RELATIVE) list.push(`C:\\${rel}`)
  }
  list.push('/Applications/League of Legends.app/Contents/LoL/lockfile')
  return list
}

/** Lockfile format: <process>:<pid>:<port>:<password>:<protocol> */
function readCreds(path: string): Creds | null {
  try {
    const parts = fs.readFileSync(path, 'utf8').trim().split(':')
    if (parts.length !== 5) return null
    const port = Number(parts[2])
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    return { port, password: parts[3], protocol: parts[4] }
  } catch {
    return null
  }
}

let lastGoodPath: string | null = null
let lastMissAt = 0

/**
 * The lockfile sits next to the client. It can be on any drive, so all of
 * them are tried once and the good path is remembered.
 */
export function readLockfile(): Creds | null {
  if (lastGoodPath) {
    const creds = readCreds(lastGoodPath)
    if (creds) return creds
    lastGoodPath = null
  }
  // Do not scan the drives again and again while the client is closed.
  if (Date.now() - lastMissAt < 3000) return null
  for (const path of candidatePaths()) {
    const creds = readCreds(path)
    if (creds) {
      lastGoodPath = path
      return creds
    }
  }
  lastMissAt = Date.now()
  return null
}

export function lockfilePathsTried(): string[] {
  return candidatePaths()
}

export class LcuError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

const BASIC = (password: string) => 'Basic ' + Buffer.from(`riot:${password}`).toString('base64')

function rawRequest(
  creds: Creds,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = https.request(
      {
        host: '127.0.0.1',
        port: creds.port,
        path,
        method,
        rejectUnauthorized: false,
        // Short limit on the whole call, connect included. A closed client
        // can hold a connect open for minutes and freeze the app.
        signal: AbortSignal.timeout(2500),
        headers: {
          Authorization: BASIC(creds.password),
          Accept: 'application/json',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.setTimeout(2500, () => req.destroy(new Error('League client did not answer')))
    req.on('error', (error) => {
      if (error.name === 'AbortError' || /timeout/i.test(error.message)) {
        reject(new Error('League client did not answer in time'))
      } else {
        reject(error)
      }
    })
    if (payload) req.write(payload)
    req.end()
  })
}

// DEBUG=1 prints every call this app makes to the League client.
const stamp = () => new Date().toLocaleTimeString('en-GB', { hour12: false })

const DEBUG = process.env.DEBUG === '1' || process.env.DEBUG === 'true'

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const creds = readLockfile()
  if (!creds) throw new LcuError('no lockfile found. Start the League client, or set LCU_LOCKFILE to its path', 503)

  const res = await rawRequest(creds, method, path, body)
  if (DEBUG) {
    const extra = body === undefined ? '' : ` ${JSON.stringify(body)}`
    console.log(`${stamp()} client ${method} ${path} -> ${res.status}${extra}`)
  }
  if (res.status < 200 || res.status >= 300) {
    let message = res.text.trim()
    try {
      const parsed = JSON.parse(message)
      message = parsed?.message ?? message
    } catch {
      // keep plain text
    }
    throw new LcuError(message || `HTTP ${res.status}`, res.status)
  }
  if (!res.text) return undefined as T
  try {
    return JSON.parse(res.text) as T
  } catch {
    return res.text as unknown as T
  }
}

/** Fetch a binary asset (champion icon, perk icon) from the client. */
export async function getAsset(path: string): Promise<{ body: Buffer; contentType: string }> {
  const creds = readLockfile()
  if (!creds) throw new LcuError('League client is not open', 503)
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: '127.0.0.1',
        port: creds.port,
        path,
        method: 'GET',
        rejectUnauthorized: false,
        headers: { Authorization: BASIC(creds.password) },
      },
      (res) => {
        if (!res.statusCode || res.statusCode >= 300) {
          res.resume()
          reject(new LcuError(`Asset not found: ${path}`, res.statusCode ?? 404))
          return
        }
        const chunks: Buffer[] = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () =>
          resolve({
            body: Buffer.concat(chunks),
            contentType: res.headers['content-type'] ?? 'application/octet-stream',
          }),
        )
      },
    )
    req.setTimeout(8000, () => req.destroy(new Error('asset timeout')))
    req.on('error', reject)
    req.end()
  })
}

export const lcu = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T = void>(path: string, body?: unknown) => request<T>('POST', path, body),
  patch: <T = void>(path: string, body?: unknown) => request<T>('PATCH', path, body),
  put: <T = void>(path: string, body?: unknown) => request<T>('PUT', path, body),
  del: <T = void>(path: string) => request<T>('DELETE', path),
}

type EventHandler = (uri: string, data: unknown, type: string) => void

/**
 * Keeps one WebSocket to the client and calls onEvent for every JSON API event.
 * Reconnects on its own when the client opens, closes or restarts.
 */
export class LcuEvents {
  private socket: WebSocket | null = null
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly onEvent: EventHandler) {}

  start() {
    this.connect()
  }

  private connect() {
    const creds = readLockfile()
    if (!creds) {
      this.scheduleReconnect(4000)
      return
    }
    const url = `wss://127.0.0.1:${creds.port}/`
    const socket = new WebSocket(url, {
      headers: { Authorization: BASIC(creds.password) },
      rejectUnauthorized: false,
    })
    this.socket = socket
    socket.on('open', () => {
      if (DEBUG) console.log(`${stamp()} client events: open`)
      socket.send(JSON.stringify([5, 'OnJsonApiEvent']))
    })
    socket.on('message', (data) => {
      try {
        const frame = JSON.parse(data.toString())
        if (Array.isArray(frame) && frame[0] === 8 && frame[2]?.uri) {
          this.onEvent(frame[2].uri as string, frame[2].data, String(frame[2].eventType ?? ''))
        }
      } catch {
        // ignore malformed frames
      }
    })
    socket.on('error', (error) => {
      if (DEBUG) console.log(`${stamp()} client events: ${String(error)}`)
      if (this.socket === null) return
      socket.terminate()
    })
    socket.on('close', () => {
      this.socket = null
      this.scheduleReconnect(2000)
    })
  }

  private scheduleReconnect(ms: number) {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.connect()
    }, ms)
  }
}
