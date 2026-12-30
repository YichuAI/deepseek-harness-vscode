/**
 * Hand the browser the session cookie, so "Open Web UI" works on a Host this
 * window did not start.
 *
 * The Host gates its UI per process: `/` answers `401` unless the request
 * carries the launch token or the cookie that token mints, and only the process
 * that printed the launch URL knows the token. Minting from
 * `$DSH_HOME/.credentials.yaml` produces a cookie that the Host accepts — that
 * was measured, `/` answers `200 text/html` with it — but a cookie lives in a
 * browser's jar, and no amount of `openExternal` puts one there.
 *
 * So this is the missing half: a loopback listener that exists for one request,
 * sets the cookie for the Host's host and redirects to it. Cookies are scoped by
 * host, not by port (RFC 6265 §8.5), which is what makes it work from a
 * different port on the same host.
 *
 * What it deliberately is not: it never binds anywhere but loopback, it answers
 * exactly one path, it closes after one use or `timeoutMs`, and it never logs the
 * cookie. An attacker who can reach this port is already on the machine and can
 * read the same cookie out of VS Code's secret storage.
 */

import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { authorityFor, type ExternalTarget } from './remote-forward.ts'

export interface CookieBridgeInput {
  /** The authority the browser should end up on, as configured. */
  host: string
  port: number
  /** A `Cookie` header value the Host already accepts: `name=value`. */
  cookie: string
  /** `vscode.env.openExternal`, injected so this stays testable. */
  openExternal: (url: string) => PromiseLike<unknown>
  /**
   * The client-visible address of this Host, from `vscode.env.asExternalUri`.
   * Absent in a local window, where the browser and the Host share loopback.
   * In a Remote-SSH window the redirect must land on this address, and its
   * authority must match the one the cookie was minted for.
   */
  externalTarget?: ExternalTarget
  /**
   * Resolve a remote loopback listener to its client-visible address.
   * `vscode.env.asExternalUri` in a Remote window; absent locally.
   */
  resolveExternal?: (url: string) => PromiseLike<string>
  /**
   * Mint a fresh cookie for a different authority on the same Host.
   * Used when an automatic forward picks a local port different from the
   * remote port: the Host names its cookie after the authority it sees, so
   * re-minting for that authority keeps the bridge working without an `ssh -L`.
   * Absent in modes that forbid reading the local signing secret.
   */
  cookieForAuthority?: (authority: string) => PromiseLike<string | undefined>
  log?: (message: string) => void
  timeoutMs?: number
}

export type CookieBridgeResult = 'opened' | 'failed' | 'authority-mismatch'

/** Where to listen, given the authority the user configured. */
export function listenHostFor(host: string): string {
  // `localhost` is resolved by the browser, not by us; bind the IPv4 loopback and
  // let the browser do the same, since `dsh web` itself prints 127.0.0.1.
  if (host === 'localhost') return '127.0.0.1'
  return host
}

/** `name=value` split at the first `=`, because the value may contain more. */
export function splitCookie(cookie: string): { name: string; value: string } | undefined {
  const at = cookie.indexOf('=')
  if (at <= 0) return undefined
  const name = cookie.slice(0, at).trim()
  const value = cookie.slice(at + 1).trim()
  if (name === '' || value === '') return undefined
  return { name, value }
}

/** The URL the browser is sent to, after the cookie is set. */
export function targetUrl(host: string, port: number): string {
  const authority = host.includes(':') ? `[${host}]` : host
  return `http://${authority}:${String(port)}/`
}

/**
 * Start the redirector, open the browser, stop the redirector.
 *
 * Resolves once the browser has been handed the URL — not once it has loaded the
 * page, which this cannot observe.
 */
export async function openWebUiWithCookie(input: CookieBridgeInput): Promise<CookieBridgeResult> {
  // Cookie names are derived from the authority the browser sends in `Host`.
  // VS Code's automatic port forward may pick a different local port; when it
  // does, re-mint for the forwarded authority (same Host, same signing secret)
  // if the mode permits it. Otherwise stop before setting a cookie that would
  // only get the browser a 401.
  let cookie = input.cookie
  if (
    input.externalTarget !== undefined
    && input.externalTarget.authority !== authorityFor(input.host, input.port)
  ) {
    const reminted = await input.cookieForAuthority?.(input.externalTarget.authority)
    if (reminted === undefined || reminted === null) {
      input.log?.('openWebUI: forwarded authority differs from the cookie authority')
      return 'authority-mismatch'
    }
    cookie = reminted
    input.log?.(`openWebUI: re-minted cookie for forwarded authority ${input.externalTarget.authority}`)
  }

  const parts = splitCookie(cookie)
  if (parts === undefined) {
    input.log?.('openWebUI: the stored credential is not a cookie pair; cannot bridge it')
    return 'failed'
  }

  const nonce = randomBytes(16).toString('hex')
  const path = `/${nonce}`
  const target = input.externalTarget?.url ?? targetUrl(input.host, input.port)
  const lifetime = input.timeoutMs ?? 20_000

  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== path) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not here')
      return
    }
    res.writeHead(302, {
      // Host-only cookie: no Domain, so it lands on exactly the host the browser
      // just used. Path=/ because the UI is served from the root.
      'set-cookie': `${parts.name}=${parts.value}; Path=/; HttpOnly; SameSite=Lax`,
      location: target,
      'cache-control': 'no-store',
    })
    res.end()
    // One use is all this is for.
    setImmediate(() => { server.close() })
  })

  const listening = await new Promise<boolean>((resolve) => {
    server.once('error', (e: Error) => {
      input.log?.(`openWebUI: could not listen on ${listenHostFor(input.host)}: ${e.message}`)
      resolve(false)
    })
    server.listen(0, listenHostFor(input.host), () => { resolve(true) })
  })
  if (!listening) return 'failed'

  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : 0
  if (port === 0) {
    server.close()
    return 'failed'
  }

  // Stays up until it has answered once or `lifetime` passes: a cold browser
  // start can take longer than the `openExternal` promise does, and closing
  // early would serve the request to nothing.
  const timer = setTimeout(() => { server.close() }, lifetime)
  timer.unref()

  const localOpener = `http://${listenHostFor(input.host)}:${String(port)}${path}`
  try {
    // In a Remote window the listener lives on the remote loopback, so the
    // browser needs the forwarded address of *this* listener, not the raw one.
    const opener = input.resolveExternal === undefined
      ? localOpener
      : await input.resolveExternal(localOpener)
    await input.openExternal(opener)
    input.log?.(`openWebUI: cookie bridge opened ${target} via loopback:${String(port)}`)
    return 'opened'
  } catch (e) {
    input.log?.(`openWebUI: openExternal failed: ${e instanceof Error ? e.message : String(e)}`)
    clearTimeout(timer)
    server.close()
    return 'failed'
  }
}
