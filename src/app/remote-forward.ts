/**
 * Remote-SSH browser reachability: port forwarding as a plain value.
 *
 * In a Remote-SSH window the extension host runs on the far machine, so a
 * `dsh web` Host listens on the *remote's* `127.0.0.1:3080` while the browser
 * belongs to the laptop. Two facts decide everything here:
 *
 *   1. `vscode.env.asExternalUri` on the remote loopback URI makes VS Code
 *      forward that port and returns the address the local browser can open.
 *      That is enough to reach the Host, including a `?token=` launch URL.
 *   2. The browser cookie is named `dsh-auth-<sha256(authority)>` and its
 *      payload is signed for that exact `authority` (see `harness/auth.ts`).
 *      A forwarded port that differs from the remote port changes the `Host`
 *      header the browser sends, so the cookie no longer matches — even though
 *      cookies themselves are host-scoped and ignore ports.
 *
 * Keeping the authority comparison and the `ssh -L` command here, as pure
 * functions, lets the protocol tests assert the exact command a user is told to
 * copy without a VS Code host.
 */

/** The address a local browser actually uses after VS Code forwards a port. */
export interface ExternalTarget {
  /** Full URI returned by `vscode.env.asExternalUri`. */
  url: string
  /** `host:port` as the browser sends it in the `Host` header. */
  authority: string
  /** Local port on the client machine. */
  port: number
}

/** Parse an external URI into the authority the browser will send. */
export function parseExternalTarget(url: string): ExternalTarget | undefined {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
  const port = parsed.port === '' ? (parsed.protocol === 'https:' ? 443 : 80) : Number(parsed.port)
  if (!Number.isInteger(port) || port <= 0) return undefined
  return { url: parsed.href, authority: parsed.host, port }
}

/** `host:port` as the Host header carries it, for IPv4, IPv6 and localhost. */
export function authorityFor(host: string, port: number): string {
  return `${host.includes(':') ? `[${host}]` : host}:${String(port)}`
}

/**
 * The exact command that makes the client's port equal the remote's port.
 *
 * Run on the client machine, with the SSH alias used to reach the remote.
 * `-L <local>:<remoteHost>:<remotePort>` with local == remote is what keeps
 * the cookie authority unchanged; a random local port (what an automatic
 * forward may pick) would answer 401 to a minted cookie.
 */
export function sshForwardCommand(host: string, port: number, sshHost = '<ssh-host>'): string {
  const remote = host.includes(':') ? `[${host}]` : host
  return `ssh -L ${String(port)}:${remote}:${String(port)} ${sshHost}`
}
