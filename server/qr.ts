import os from 'node:os'
import QRCode from 'qrcode'

/** Every IPv4 address of this PC that a phone on the same Wi-Fi can reach. */
export function lanUrls(port: number): string[] {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((i): i is os.NetworkInterfaceInfo => Boolean(i) && i!.family === 'IPv4' && !i!.internal)
    .map((i) => `http://${i.address}:${port}`)
}

/** Prefer a normal home address (192.168.x.x, 10.x.x.x, 172.16-31.x.x). */
export function pickUrl(urls: string[]): string | null {
  const rank = (url: string) => {
    const ip = url.slice('http://'.length, url.lastIndexOf(':'))
    if (ip.startsWith('192.168.')) return 0
    if (ip.startsWith('10.')) return 1
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2
    return 3
  }
  if (!urls.length) return null
  return [...urls].sort((a, b) => rank(a) - rank(b))[0]
}

/**
 * Print the URL as a QR code made of text blocks.
 * It only needs the console, so nothing is written to disk.
 */
export async function printQr(url: string): Promise<void> {
  const art = await QRCode.toString(url, { type: 'terminal', small: true, errorCorrectionLevel: 'M' })
  console.log(art)
}
