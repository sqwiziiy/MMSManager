import { request } from 'node:https'

export function panelOrigin(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.origin !== value || url.username || url.password || url.search || url.hash)
    throw new Error('Expected an exact HTTPS panel origin')
  return url.origin
}
export class WireError extends Error {
  constructor(readonly status: number) {
    super('Panel request rejected')
  }
}
/** No HTTP fallback, redirect following, proxy discovery, ambient cookies or TLS opt-out. */
export async function post(
  origin: string,
  method: 'enroll' | 'challenge' | 'heartbeat',
  data: unknown,
  ca?: Buffer,
): Promise<unknown> {
  const url = new URL('/api/v1/agent/' + method, panelOrigin(origin))
  const body = Buffer.from(JSON.stringify(data))
  return new Promise((ok, fail) => {
    const req = request(
      url,
      {
        method: 'POST',
        agent: false,
        ca,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        signal: AbortSignal.timeout(8_000),
        headers: { 'content-type': 'application/json', 'content-length': body.length, origin },
      },
      (res) => {
        let bytes = 0
        const parts: Buffer[] = []
        res.on('error', fail)
        res.on('data', (part: Buffer) => {
          bytes += part.length
          if (bytes > 4096) {
            res.destroy()
            fail(new Error('Response exceeds limit'))
            return
          }
          parts.push(part)
        })
        res.on('end', () => {
          if (res.statusCode !== 200) {
            fail(new WireError(res.statusCode ?? 0))
            return
          }
          try {
            ok(JSON.parse(Buffer.concat(parts).toString('utf8')))
          } catch {
            fail(new Error('Invalid response'))
          }
        })
      },
    )
    req.on('error', fail)
    req.end(body)
  })
}
