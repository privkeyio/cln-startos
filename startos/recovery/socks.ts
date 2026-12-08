import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as netConnect, Socket } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

/**
 * A plain GET through a SOCKS5 proxy, for the public explorers' fee
 * estimates. The proxy is given the host name, so the name is resolved on its
 * side (through Tor, when the proxy is Tor's) and no DNS query leaves this
 * machine.
 */

export type SocksProxy = { host: string; port: number }

/** Reads lightningd's `proxy` setting, `host:port` or `[v6]:port`. */
export function parseProxy(
  value: string | undefined | null,
): SocksProxy | null {
  const m = value?.trim().match(/^\[?([^\]]+?)\]?:(\d+)$/)
  if (!m) return null
  const port = Number(m[2])
  return port > 0 && port < 65536 ? { host: m[1], port } : null
}

/** A TCP connection to host:port, opened by the proxy. */
function socksConnect(
  proxy: SocksProxy,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(proxy.port, proxy.host)
    const fail = (e: Error) => {
      socket.destroy()
      reject(e)
    }
    socket.setTimeout(timeoutMs, () =>
      fail(new Error('the SOCKS proxy timed out')),
    )
    socket.once('error', fail)
    // Greeting: version 5, one method, "no authentication".
    socket.once('connect', () => socket.write(Buffer.from([5, 1, 0])))
    let buf: Buffer = Buffer.alloc(0)
    let greeted = false
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      if (!greeted) {
        if (buf.length < 2) return
        if (buf[0] !== 5 || buf[1] !== 0) {
          return fail(new Error('the SOCKS proxy refused the handshake'))
        }
        buf = buf.subarray(2)
        greeted = true
        // CONNECT to a domain name (address type 3).
        const name = Buffer.from(host, 'utf8')
        socket.write(
          Buffer.concat([
            Buffer.from([5, 1, 0, 3, name.length]),
            name,
            Buffer.from([port >> 8, port & 255]),
          ]),
        )
      }
      if (buf.length < 5) return
      if (buf[1] !== 0) {
        return fail(
          new Error(`the SOCKS proxy could not connect (code ${buf[1]})`),
        )
      }
      const addrLen =
        buf[3] === 1 ? 4 : buf[3] === 4 ? 16 : buf[3] === 3 ? 1 + buf[4] : -1
      if (addrLen < 0) {
        return fail(
          new Error('the SOCKS proxy sent a reply that makes no sense'),
        )
      }
      if (buf.length < 4 + addrLen + 2) return
      socket.off('data', onData)
      socket.off('error', fail)
      socket.setTimeout(0)
      resolve(socket)
    }
    socket.on('data', onData)
  })
}

/** GET `url` through the proxy and return the body of a 200 answer. */
export async function getViaSocks(
  proxy: SocksProxy,
  url: string,
  timeoutMs: number,
): Promise<string> {
  const u = new URL(url)
  const tls = u.protocol === 'https:'
  if (u.hostname.length > 255) throw new Error('host name too long')
  const socket = await socksConnect(
    proxy,
    u.hostname,
    Number(u.port) || (tls ? 443 : 80),
    timeoutMs,
  )
  return new Promise<string>((resolve, reject) => {
    const fail = (e: Error) => {
      socket.destroy()
      reject(e)
    }
    const req = (tls ? httpsRequest : httpRequest)(
      {
        host: u.hostname,
        path: u.pathname + u.search,
        method: 'GET',
        agent: false,
        timeout: timeoutMs,
        headers: { accept: '*/*', connection: 'close' },
        createConnection: () =>
          tls ? tlsConnect({ socket, servername: u.hostname }) : socket,
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          return fail(new Error(`HTTP ${res.statusCode}`))
        }
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c: string) => {
          body += c
          if (body.length > 1_000_000)
            req.destroy(new Error('answer too large'))
        })
        res.on('end', () => {
          socket.destroy()
          resolve(body)
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', fail)
    req.end()
  })
}
