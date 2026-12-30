/**
 * remote-handshake.ts — authorization codes and Remote-SSH handshake as pure values.
 *
 * A Harness Host hands out two shapes of credential, and both are "authorization
 * codes" from the user's point of view:
 *
 *   • the `dsh web: http://127.0.0.1:3080/?token=<code>` launch line, exchanged
 *     at `GET /?token=<code>` for a v1 browser-session cookie;
 *   • a bare `<code>` (or an `/connect?token=<code>` line) exchanged at
 *     `GET /connect?token=<code>&interactions=answer` for a v2 API-peer cookie.
 *
 * Older hosts only know the first route, newer hosts accept both. Rather than
 * asking the user which version of `dsh` is running, the auth layer tries the
 * routes in order; this module decides *what input we were given* and *what the
 * remote browser needs*, so both can be asserted without a VS Code host.
 */

/** The configured target, used when the user pastes a bare code rather than a URL. */
export interface HandshakeTarget {
  host: string
  port: number
}

export interface AuthorizationInput extends HandshakeTarget {
  /** The token/code to exchange. Never logged. */
  token: string
  /** Whether the input carried its own URL (and therefore its own authority). */
  fromUrl: boolean
  /** Whether the input also gave us a browser-openable launch URL. */
  launchUrl: string | undefined
}

/**
 * Parse a pasted `dsh web` launch line, a bare token, or a `token=` fragment.
 *
 * A bare code is accepted only when it looks like a base64url token (at least
 * 16 characters from `[A-Za-z0-9_-]`) — short free text and URLs with foreign
 * authorities are refused instead of being mistaken for a credential.
 */
export function parseAuthorizationInput(
  raw: string,
  fallback: HandshakeTarget,
): AuthorizationInput | undefined {
  const text = raw.trim().replace(/^dsh\s+web:\s*/iu, '')
  if (text === '') return undefined

  const urlMatch = /https?:\/\/\S+/u.exec(text)
  if (urlMatch !== null) {
    let url: URL
    try { url = new URL(urlMatch[0]) } catch { return undefined }
    const token = url.searchParams.get('token')
    if (token === null || token === '') return undefined
    const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port)
    if (!Number.isInteger(port) || port <= 0) return undefined
    // Only loopback authorities are ever valid targets for this plugin.
    const host = url.hostname
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return undefined
    return { host, port, token, fromUrl: true, launchUrl: url.href }
  }

  let code = text
  const query = /[?&]token=([A-Za-z0-9_-]+)/u.exec(text)
  if (query?.[1] !== undefined) code = query[1]
  if (!/^[A-Za-z0-9_-]{16,}$/u.test(code)) return undefined
  return { ...fallback, token: code, fromUrl: false, launchUrl: undefined }
}

/** What the browser-side handshake should do in a Remote window. */
export type RemoteHandshakePlan =
  /** Hold a launch URL (with token): forward it via `asExternalUri` and open. */
  | { kind: 'open-forwarded-url'; url: string }
  /** Hold a cookie the Host accepts: bridge it into the browser's jar. */
  | { kind: 'bridge-cookie' }
  /** Hold an authorization code: exchange it, then bridge or open. */
  | { kind: 'exchange-code'; token: string }
  /** Nothing usable yet: ask for the launch line or a bare authorization code. */
  | { kind: 'ask-code' }

export interface RemoteHandshakeInput {
  /** `vscode.env.remoteName`; absent in a local window. */
  remoteName: string | undefined
  /** Launch URL obtained from a Host we started or adopted. */
  launchUrl: string | undefined
  /** Authorization code kept in memory from the last exchange. */
  authorizationCode: string | undefined
  /** Whether a cookie for the configured authority is available. */
  authenticated: boolean
}

/**
 * Decide the browser handshake, in priority order.
 *
 * A URL carrying its own token beats everything — it works over any forwarded
 * port because the token is checked in the query, not derived from `Host`. Next
 * is a cookie (bridged into the jar, re-minted for a forwarded authority where
 * permitted), then an authorization code we can exchange automatically, and
 * finally the prompt.
 */
export function planRemoteHandshake(input: RemoteHandshakeInput): RemoteHandshakePlan {
  if (input.launchUrl !== undefined) return { kind: 'open-forwarded-url', url: input.launchUrl }
  if (input.authenticated) return { kind: 'bridge-cookie' }
  if (input.authorizationCode !== undefined && input.authorizationCode !== '') {
    return { kind: 'exchange-code', token: input.authorizationCode }
  }
  return { kind: 'ask-code' }
}

/** Copy for the `ask-code` branch. Names both accepted credential shapes. */
export const REMOTE_HANDSHAKE_TEXT = {
  askCode: (target: string): string =>
    `No browser session or authorization code for ${target} yet. Run \`dsh web\` on the machine `
    + 'running the Harness, then paste a launch URL or authorization code into "DeepSeek Harness: '
    + 'Use Launch URL or Authorization Code" — the whole `dsh web: http://…/?token=…` line, or just '
    + 'the token.',
  action: 'Paste launch URL or code',
  dismiss: 'Not now',
} as const
