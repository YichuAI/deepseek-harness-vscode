/**
 * verify-webui.ts — end-to-end proof that "Open Web UI" actually works.
 *
 * The Open Web UI command does not compose a URL; it mints the same
 * browser-session cookie the Host would have issued and drops it into the
 * browser's jar through a one-shot loopback redirect (`web-ui-bridge.ts`). The
 * one thing that can go wrong and stay invisible is the cookie being rejected by
 * the Host — which would leave the user on a `401 unauthorized` page that looks
 * like a bug in the extension. This script proves the minted cookie is accepted.
 *
 * It mints through the extension's *own* `BrowserSessionAuth.tryMintLocalSession`
 * (not a re-implementation of the HMAC), then makes two real HTTP requests
 * against the Host named by `DSH_PORT`:
 *
 *   1. no cookie  → must be `401` (proves the Host actually gates `/`)
 *   2. minted cookie → must be `200` with the Web UI document
 *
 * Usage:
 *   npm run verify-webui                 # default 127.0.0.1:3080, $HOME/.dsh
 *   DSH_PORT=3081 npm run verify-webui   # a Host on another loopback port
 *   DSH_HOME=/path/to/.dsh npm run verify-webui
 *
 * Exit code is 0 only when both hold. Requires a running `dsh web` and a
 * readable `$DSH_HOME/.credentials.yaml` — i.e. the same preconditions as the
 * integration test, so this is a manual pre-release step, not a CI gate.
 */

import * as http from 'node:http'
import * as net from 'node:net'
import type { IncomingMessage } from 'node:http'
import { BrowserSessionAuth } from '../src/harness/auth.ts'

const HOST = process.env['DSH_HOST'] ?? '127.0.0.1'
const PORT = Number(process.env['DSH_PORT'] ?? 3080)
/**
 * Optional: simulate a Remote-SSH forward on a different local port.
 * The proxy pipes raw TCP so the Host sees the client's `Host` header, exactly
 * as VS Code's port forwarding and `ssh -L` do.
 */
const FORWARDED_PORT = process.env['DSH_FORWARDED_PORT'] === undefined
  ? undefined
  : Number(process.env['DSH_FORWARDED_PORT'])
/**
 * Optional: the `dsh web: http://…/?token=…` line (or bare token) printed by the
 * running Host. Exercises the authorization-code handshake against a real Host.
 */
const LAUNCH_INPUT = process.env['DSH_LAUNCH_URL']

interface GetResult {
  status: number
  body: string
}

function get(path: string, cookie?: string, port = PORT): Promise<GetResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: HOST, port, path, method: 'GET', headers: cookie ? { cookie } : {} },
      (res: IncomingMessage) => {
        let body = ''
        res.on('data', (c: Buffer) => { body += c.toString('utf8') })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: body.slice(0, 120) }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

async function main(): Promise<void> {
  console.log(`verify-webui: probing http://${HOST}:${String(PORT)}/\n`)

  // 1) Baseline — a Host that did not gate `/` would also answer 200 with no
  //    cookie, which would make step 2 meaningless. Require the refusal.
  const noCookie = await get('/')
  if (noCookie.status !== 401) {
    console.error(`FAIL: expected 401 without a cookie, got ${noCookie.status}`)
    console.error('      Is a gated `dsh web` actually running on this port?')
    process.exit(1)
  }
  console.log(`  ✓ no-cookie     GET / → ${noCookie.status}   (Host requires auth)`)

  // 2) Mint a cookie through the exact code path the extension uses.
  const auth = new BrowserSessionAuth({
    host: HOST,
    port: PORT,
    allowLocalMint: true,
    store: { load: async () => undefined, save: async () => {} },
    log: () => {},
  })
  await auth.init()
  const minted = await auth.tryMintLocalSession()
  const cookie = auth.cookieHeader()
  if (!minted || cookie === undefined) {
    console.error('FAIL: could not mint a local browser-session cookie.')
    console.error('      Is $DSH_HOME/.credentials.yaml readable and does it hold a')
    console.error('      "client-connection/browser-session" grant?')
    process.exit(1)
  }
  console.log('  ✓ minted a cookie via BrowserSessionAuth.tryMintLocalSession()')

  // 3) The minted cookie must open the Web UI.
  const withCookie = await get('/', cookie)
  if (withCookie.status !== 200) {
    console.error(`FAIL: minted cookie rejected (status ${withCookie.status}).`)
    console.error('      The signing secret in $DSH_HOME/.credentials.yaml may have rotated.')
    process.exit(1)
  }
  console.log(`  ✓ cookie        GET / → ${withCookie.status}   (Web UI reachable)`)

  // 4) Optional Remote-SSH simulation: a forwarded port that differs from the
  //    Host's port. The proxy preserves the `Host` header, so the cookie has to
  //    be named and signed for the forwarded authority.
  if (FORWARDED_PORT !== undefined && Number.isInteger(FORWARDED_PORT) && FORWARDED_PORT > 0) {
    const proxy = net.createServer((client) => {
      const upstream = net.connect({ host: HOST, port: PORT }, () => {
        client.pipe(upstream)
        upstream.pipe(client)
      })
      upstream.on('error', () => { client.destroy() })
      client.on('error', () => { upstream.destroy() })
    })
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject)
      proxy.listen(FORWARDED_PORT, '127.0.0.1', () => { resolve() })
    })
    try {
      const authority = `127.0.0.1:${String(FORWARDED_PORT)}`
      const bare = await get('/', undefined, FORWARDED_PORT)
      if (bare.status !== 401) {
        throw new Error(`expected 401 on forwarded port, got ${bare.status}`)
      }
      const reminted = await auth.cookieForAuthority(authority)
      if (reminted === undefined) {
        throw new Error('could not re-mint a cookie for the forwarded authority')
      }
      const forwarded = await get('/', reminted, FORWARDED_PORT)
      if (forwarded.status !== 200) {
        throw new Error(`re-minted cookie rejected on forwarded port (status ${forwarded.status})`)
      }
      console.log(`  ✓ remote forward  ${authority} → ${forwarded.status}  (cookie re-minted for forwarded authority)`)
    } finally {
      proxy.close()
    }
  }

  // 5) Optional authorization-code handshake against the real Host.
  if (LAUNCH_INPUT !== undefined && LAUNCH_INPUT !== '') {
    const codeAuth = new BrowserSessionAuth({
      host: HOST, port: PORT, allowLocalMint: false,
      store: { load: async () => undefined, save: async () => {} },
      log: () => {},
    })
    await codeAuth.init()
    const kind = await codeAuth.authorizeWithCode(LAUNCH_INPUT)
    const codeCookie = codeAuth.cookieHeader()
    if (kind === undefined || codeCookie === undefined) {
      throw new Error('authorization-code exchange produced no usable cookie')
    }
    const withCode = await get('/', codeCookie)
    if (withCode.status !== 200) {
      throw new Error(`authorization-code cookie rejected (status ${withCode.status})`)
    }
    console.log(`  ✓ auth code      ${kind} exchange → ${withCode.status}   (Web UI reachable)`)
  }

  console.log('\nOpen Web UI end-to-end verification PASSED.')
}

main().catch((e: unknown) => {
  console.error('verify-webui ERROR:', e instanceof Error ? e.message : String(e))
  process.exit(1)
})
