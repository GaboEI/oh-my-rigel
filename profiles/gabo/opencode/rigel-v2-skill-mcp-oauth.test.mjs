import { describe, expect, test } from "bun:test"
import { getEventListeners } from "node:events"
import {
  buildAuthorizationUrl,
  createNativeOAuthProvider,
  createOAuthHttpMcpClient,
  generateCodeChallenge,
  generateCodeVerifier,
  isOAuthConfigured,
  isStepUpRequired,
  mergeScopes,
  tokenStorageKey,
} from "./rigel-v2-skill-mcp-oauth.mjs"

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    async get(key) { return map.has(key) ? map.get(key) : undefined },
    async set(key, value) { map.set(key, value) },
  }
}

function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function hangUntilAborted(init) {
  return new Promise((_, reject) => {
    if (init?.signal?.aborted) {
      reject(init.signal.reason ?? new Error("aborted"))
      return
    }
    init?.signal?.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true })
  })
}

function validTokenStorage(serverUrl, token = { accessToken: "access-1", expiresAt: Math.floor(Date.now() / 1000) + 3600 }) {
  return memoryStorage({ [tokenStorageKey(serverUrl)]: token })
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
}

const METADATA = {
  authorization_endpoint: "https://auth.example.com/authorize",
  token_endpoint: "https://auth.example.com/token",
  registration_endpoint: "https://auth.example.com/register",
  scopes_supported: ["mcp:read", "mcp:write"],
}

function discoveryFetch(overrides = {}) {
  const seen = []
  return {
    seen,
    fetchImpl: async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      seen.push({ url, init })
      if (url.endsWith("/.well-known/oauth-protected-resource")) {
        return jsonResponse({ authorization_servers: overrides.authorizationServers ?? ["https://auth.example.com"] }, overrides.prmStatus ?? 200)
      }
      if (url.endsWith("/.well-known/oauth-authorization-server")) return jsonResponse(overrides.metadata ?? METADATA)
      if (url === METADATA.registration_endpoint) {
        if (overrides.registrationStatus) return jsonResponse({ error: "invalid_client_metadata" }, overrides.registrationStatus)
        return jsonResponse({ client_id: "dynamic-client", client_secret: "dynamic-secret" })
      }
      if (url === METADATA.token_endpoint) {
        if (overrides.tokenFailure) return jsonResponse(overrides.tokenFailure, overrides.tokenFailureStatus ?? 400)
        const form = new URLSearchParams(init?.body ?? "")
        if (form.get("grant_type") === "authorization_code") {
          return jsonResponse({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 })
        }
        return jsonResponse({ access_token: "access-2", expires_in: 3600 })
      }
      return new Response("not found", { status: 404 })
    },
  }
}

function callbackOrigin(authorizationUrl) {
  // The callback port lives on the redirect_uri parameter, not on the
  // authorization endpoint itself (which is https and has no explicit port).
  const url = new URL(authorizationUrl)
  return new URL(url.searchParams.get("redirect_uri")).origin
}

function callbackUrlWith(authorizationUrl, { code = "the-code", state, iss } = {}) {
  const authUrl = new URL(authorizationUrl)
  const issued = authUrl.searchParams.get("state")
  const url = new URL(authUrl.searchParams.get("redirect_uri"))
  url.searchParams.set("code", code)
  url.searchParams.set("state", state ?? issued)
  if (iss !== undefined) url.searchParams.set("iss", iss)
  return url
}

function driveCallbackWith(authorizationUrl, options = {}) {
  return fetch(callbackUrlWith(authorizationUrl, options))
}

function driveCallback(authorizationUrl) {
  return driveCallbackWith(authorizationUrl)
}

function driveCallbackError(authorizationUrl, error = "access_denied", { iss } = {}) {
  const url = new URL(new URL(authorizationUrl).searchParams.get("redirect_uri"))
  url.searchParams.set("error", error)
  if (iss !== undefined) url.searchParams.set("iss", iss)
  return fetch(url)
}

describe("oauth primitives", () => {
  test("isOAuthConfigured requires both an oauth block and a url", () => {
    expect(isOAuthConfigured({ oauth: { scopes: [] }, url: "https://x" })).toBe(true)
    expect(isOAuthConfigured({ oauth: { scopes: [] } })).toBe(false)
    expect(isOAuthConfigured({ url: "https://x" })).toBe(false)
    expect(isOAuthConfigured({ oauth: false, url: "https://x" })).toBe(false)
  })

  test("PKCE material follows the S256 shape", () => {
    const verifier = generateCodeVerifier()
    const challenge = generateCodeChallenge(verifier)
    expect(verifier.length).toBeGreaterThanOrEqual(40)
    expect(challenge).not.toBe(verifier)
    const url = buildAuthorizationUrl("https://auth.example.com/authorize", {
      clientId: "c1", redirectUri: "http://localhost:0/callback", codeChallenge: challenge, state: "s1", scopes: ["mcp:read"], resource: "https://mcp.example.com",
    })
    expect(url).toContain("code_challenge_method=S256")
    expect(url).toContain("scope=mcp%3Aread")
    expect(url).toContain("resource=https%3A%2F%2Fmcp.example.com")
  })

  test("step-up parses WWW-Authenticate scopes and mergeScopes is additive", () => {
    const stepUp = isStepUpRequired(403, { "WWW-Authenticate": `Bearer error="insufficient_scope", scope="mcp:write admin"` })
    expect(stepUp.requiredScopes).toEqual(["mcp:write", "admin"])
    expect(isStepUpRequired(401, { "WWW-Authenticate": `scope="x"` })).toBeNull()
    expect(isStepUpRequired(403, {})).toBeNull()
    expect(mergeScopes(["mcp:read"], ["mcp:write", "mcp:read"])).toEqual(["mcp:read", "mcp:write"])
  })
})

describe("native OAuth provider", () => {
  test("full PKCE login: discovery, DCR, authorization code exchange, token persistence", async () => {
    // given
    const storage = memoryStorage()
    const { fetchImpl, seen } = discoveryFetch()
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      scopes: ["mcp:read"],
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => { void driveCallback(authorizationUrl) },
    })
    expect(provider.tokens()).toBeNull()
    // when
    const tokenData = await provider.login()
    // then
    expect(tokenData.accessToken).toBe("access-1")
    expect(provider.tokens()).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" })
    expect(seen.some((entry) => entry.url.endsWith("/.well-known/oauth-protected-resource"))).toBe(true)
    expect(seen.some((entry) => entry.url === METADATA.registration_endpoint)).toBe(true)
    const stored = await storage.get([...storage.map.keys()][0])
    expect(stored.accessToken).toBe("access-1")
  })

  test("a persisted valid token is reused without opening the browser", async () => {
    const serverUrl = "https://mcp.example.com"
    const storage = memoryStorage({ [tokenStorageKey(serverUrl)]: { accessToken: "persisted-access", expiresAt: Math.floor(Date.now() / 1000) + 3600 } })
    let browserOpened = false
    const provider = createNativeOAuthProvider({
      serverUrl,
      clientId: "static-client",
      storage,
      fetchImpl: async () => { throw new Error("token reuse must not contact OAuth discovery") },
      openBrowser: () => { browserOpened = true },
    })
    expect(await provider.getValidToken()).toBe("persisted-access")
    expect(browserOpened).toBe(false)
  })

  test("a static clientId skips DCR and refresh exchanges grant_type=refresh_token", async () => {
    // given
    const { fetchImpl, seen } = discoveryFetch()
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      openBrowser: (authorizationUrl) => { void driveCallback(authorizationUrl) },
    })
    await provider.login()
    // when
    const refreshed = await provider.refresh("refresh-1")
    // then
    expect(refreshed.accessToken).toBe("access-2")
    expect(seen.some((entry) => entry.url === METADATA.registration_endpoint)).toBe(false)
  })

  test("refresh retains the persisted refresh token when the server does not rotate it", async () => {
    const serverUrl = "https://mcp.example.com"
    const storage = memoryStorage({
      [tokenStorageKey(serverUrl)]: {
        accessToken: "expired-access",
        refreshToken: "stable-refresh",
        expiresAt: 0,
      },
    })
    const grants = []
    let refreshCount = 0
    let browserOpened = false
    const fetchImpl = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.endsWith("/.well-known/oauth-protected-resource")) {
        return jsonResponse({ authorization_servers: ["https://auth.example.com"] })
      }
      if (url.endsWith("/.well-known/oauth-authorization-server")) return jsonResponse(METADATA)
      if (url === METADATA.token_endpoint) {
        const form = new URLSearchParams(init?.body)
        grants.push({ grantType: form.get("grant_type"), refreshToken: form.get("refresh_token") })
        refreshCount += 1
        return jsonResponse({ access_token: `access-${refreshCount}`, expires_in: 3600 })
      }
      throw new Error(`unexpected OAuth request: ${url}`)
    }
    const provider = createNativeOAuthProvider({
      serverUrl,
      clientId: "static-client",
      storage,
      fetchImpl,
      openBrowser: () => { browserOpened = true },
    })

    expect(await provider.getValidToken()).toBe("access-1")
    provider.invalidateAccessToken()
    expect(await provider.getValidToken()).toBe("access-2")

    expect(grants).toEqual([
      { grantType: "refresh_token", refreshToken: "stable-refresh" },
      { grantType: "refresh_token", refreshToken: "stable-refresh" },
    ])
    expect((await storage.get(tokenStorageKey(serverUrl))).refreshToken).toBe("stable-refresh")
    expect(browserOpened).toBe(false)
  })

  test("getValidToken refreshes an expired token without a second login", async () => {
    const { fetchImpl } = discoveryFetch()
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      openBrowser: (authorizationUrl) => { void driveCallback(authorizationUrl) },
    })
    await provider.login()
    const before = provider.tokens()
    const token = await provider.getValidToken()
    expect(token).toBe("access-1")
    // force expiry: refresh path returns access-2
    provider.tokens().expiresAt = 0
    const token2 = await provider.getValidToken()
    expect(token2).toBe("access-2")
    void before
  })

  test("a state mismatch or missing registration endpoint fails loudly", async () => {
    const { fetchImpl } = discoveryFetch()
    const provider = createNativeOAuthProvider({ serverUrl: "https://mcp.example.com", fetchImpl })
    // no registration endpoint override: use metadata without registration
    const noDcrFetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.endsWith("/.well-known/oauth-protected-resource")) return new Response("no", { status: 404 })
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return jsonResponse({ authorization_endpoint: METADATA.authorization_endpoint, token_endpoint: METADATA.token_endpoint })
      }
      return new Response("no", { status: 404 })
    }
    const strict = createNativeOAuthProvider({ serverUrl: "https://mcp.example.com", fetchImpl: noDcrFetch })
    await expect(strict.login()).rejects.toThrow("no registration endpoint")
    void provider
    void fetchImpl
  })

  test("a callback state mismatch is rejected and no token is persisted", async () => {
    // given: the browser returns a state the provider never issued
    const storage = memoryStorage()
    const { fetchImpl } = discoveryFetch()
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => { void driveCallbackWith(authorizationUrl, { state: "not-the-issued-state" }) },
    })
    // when / then
    await expect(provider.login()).rejects.toThrow("OAuth state parameter mismatch")
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })

  test("a token endpoint error surfaces error and error_description", async () => {
    // given: the token endpoint rejects the authorization code
    const storage = memoryStorage()
    const { fetchImpl } = discoveryFetch({ tokenFailure: { error: "invalid_grant", error_description: "code already used" } })
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => { void driveCallback(authorizationUrl) },
    })
    // when / then
    await expect(provider.login()).rejects.toThrow("Token exchange failed: invalid_grant: code already used")
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })

  test("refresh rejects when the token endpoint answers 400", async () => {
    // given: every token request fails with a 400 OAuth error body
    const { fetchImpl } = discoveryFetch({ tokenFailure: { error: "invalid_grant", error_description: "refresh token expired" } })
    const provider = createNativeOAuthProvider({ serverUrl: "https://mcp.example.com", clientId: "static-client", fetchImpl })
    // when / then
    await expect(provider.refresh("bad")).rejects.toThrow("Token exchange failed: invalid_grant: refresh token expired")
    expect(provider.tokens()).toBeNull()
  })

  test("dynamic client registration failure is surfaced with the status", async () => {
    // given: the registration endpoint answers non-ok
    const { fetchImpl } = discoveryFetch({ registrationStatus: 400 })
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      fetchImpl,
      openBrowser: () => { /* registration fails before any browser open */ },
    })
    // when / then
    await expect(provider.login()).rejects.toThrow("OAuth dynamic client registration failed (400)")
    expect(provider.tokens()).toBeNull()
  })

  test("a callback that never arrives times out with the configured timeout and port", async () => {
    // given: timeout override, and a browser that deliberately never drives the callback
    const { fetchImpl } = discoveryFetch()
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      callbackTimeoutMs: 50,
      openBrowser: () => { /* deliberately never drives the callback */ },
    })
    // when / then
    await expect(provider.login()).rejects.toThrow(/^OAuth callback timed out after 50ms on port \d+$/)
    expect(provider.tokens()).toBeNull()
  })

  test("a callback error query parameter is surfaced", async () => {
    // given: the browser returns ?error=access_denied instead of a code
    const storage = memoryStorage()
    const { fetchImpl } = discoveryFetch()
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => { void driveCallbackError(authorizationUrl, "access_denied") },
    })
    // when / then
    await expect(provider.login()).rejects.toThrow("OAuth authorization failed: access_denied")
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })

  test("callback answers only on the registered path and every response is plain text with nosniff", async () => {
    // given: the callback server is waiting on /callback, not /
    const { fetchImpl } = discoveryFetch()
    let exchange
    let successResponse
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      openBrowser: (authorizationUrl) => {
        const redirect = new URL(new URL(authorizationUrl).searchParams.get("redirect_uri"))
        exchange = (async () => {
          const root = await fetch(`${redirect.origin}/`)
          const rootResult = {
            status: root.status,
            contentType: root.headers.get("content-type"),
            nosniff: root.headers.get("x-content-type-options"),
          }
          await root.text()
          const nested = await fetch(`${redirect.origin}${redirect.pathname}/extra`)
          const nestedStatus = nested.status
          await nested.text()
          const success = await fetch(callbackUrlWith(authorizationUrl))
          successResponse = {
            status: success.status,
            contentType: success.headers.get("content-type"),
            nosniff: success.headers.get("x-content-type-options"),
            body: await success.text(),
          }
          return { rootResult, nestedStatus }
        })()
      },
    })
    // when
    await provider.login()
    const { rootResult, nestedStatus } = await exchange
    // then
    expect(rootResult).toEqual({ status: 404, contentType: "text/plain; charset=utf-8", nosniff: "nosniff" })
    expect(nestedStatus).toBe(404)
    expect(successResponse.status).toBe(200)
    expect(successResponse.contentType).toBe("text/plain; charset=utf-8")
    expect(successResponse.nosniff).toBe("nosniff")
    expect(successResponse.body).not.toContain("<html")
  })

  test("registration, authorization, token exchange and listener share the exact redirect_uri and PKCE S256", async () => {
    // given: dynamic registration with a port chosen before registration
    const storage = memoryStorage()
    const { fetchImpl, seen } = discoveryFetch()
    let authParams
    let callbackResult
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      scopes: ["mcp:read"],
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => {
        const auth = new URL(authorizationUrl)
        authParams = {
          redirectUri: auth.searchParams.get("redirect_uri"),
          state: auth.searchParams.get("state"),
          codeChallenge: auth.searchParams.get("code_challenge"),
          method: auth.searchParams.get("code_challenge_method"),
          clientId: auth.searchParams.get("client_id"),
        }
        callbackResult = (async () => {
          const callbackUrl = callbackUrlWith(authorizationUrl)
          callbackUrl.hostname = "127.0.0.1"
          const response = await fetch(callbackUrl)
          return {
            status: response.status,
            contentType: response.headers.get("content-type"),
            nosniff: response.headers.get("x-content-type-options"),
          }
        })()
      },
    })
    // when
    await provider.login()
    const callback = await callbackResult
    // then: listener bound to 127.0.0.1 on the registered port and path
    expect(callback).toEqual({ status: 200, contentType: "text/plain; charset=utf-8", nosniff: "nosniff" })
    const redirectUrl = new URL(authParams.redirectUri)
    expect(redirectUrl.hostname).toBe("localhost")
    expect(Number(redirectUrl.port)).toBeGreaterThan(0)
    expect(redirectUrl.pathname).toBe("/callback")
    expect(authParams.redirectUri).not.toBe("http://localhost/callback")
    // registration used the exact redirect_uri
    const registration = seen.find((entry) => entry.url === METADATA.registration_endpoint)
    expect(registration).toBeDefined()
    expect(JSON.parse(registration.init.body).redirect_uris).toEqual([authParams.redirectUri])
    // authorization kept PKCE S256 and a random state
    expect(authParams.method).toBe("S256")
    expect(authParams.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(authParams.state).toMatch(/^[0-9a-f]{32}$/)
    expect(authParams.clientId).toBe("dynamic-client")
    // token exchange used the same redirect_uri and the verifier behind the challenge
    const tokenCall = seen.find((entry) => entry.url === METADATA.token_endpoint)
    expect(tokenCall).toBeDefined()
    const tokenForm = new URLSearchParams(tokenCall.init.body)
    expect(tokenForm.get("grant_type")).toBe("authorization_code")
    expect(tokenForm.get("redirect_uri")).toBe(authParams.redirectUri)
    expect(tokenForm.get("client_id")).toBe("dynamic-client")
    expect(tokenForm.get("state")).toBeNull()
    expect(generateCodeChallenge(tokenForm.get("code_verifier"))).toBe(authParams.codeChallenge)
  })

  test("a matching iss is accepted when metadata declares issuer support", async () => {
    // given: metadata issuer has a trailing slash while the callback iss does not
    const metadata = {
      ...METADATA,
      issuer: "https://auth.example.com/",
      authorization_response_iss_parameter_supported: true,
    }
    const { fetchImpl, seen } = discoveryFetch({ metadata })
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      openBrowser: (authorizationUrl) => {
        void driveCallbackWith(authorizationUrl, { iss: "https://auth.example.com" })
      },
    })
    // when
    const tokenData = await provider.login()
    // then
    expect(tokenData.accessToken).toBe("access-1")
    expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(true)
  })

  test("an iss mismatch is rejected without a token exchange and with hardened response headers", async () => {
    // given: metadata expects auth.example.com but the callback claims another issuer
    const storage = memoryStorage()
    const metadata = {
      ...METADATA,
      issuer: "https://auth.example.com",
      authorization_response_iss_parameter_supported: true,
    }
    const { fetchImpl, seen } = discoveryFetch({ metadata })
    let callbackResponse
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => {
        callbackResponse = (async () => {
          const response = await driveCallbackWith(authorizationUrl, { iss: "https://evil.example.com" })
          return {
            status: response.status,
            contentType: response.headers.get("content-type"),
            nosniff: response.headers.get("x-content-type-options"),
            body: await response.text(),
          }
        })()
      },
    })
    // when
    let error
    try {
      await provider.login()
    } catch (caught) {
      error = caught
    }
    const callback = await callbackResponse
    // then
    expect(error).toBeInstanceOf(Error)
    expect(error.reason).toBe("issuer_mismatch")
    expect(error.code).toBe("oauth_issuer_mismatch")
    expect(error.message).toContain("OAuth issuer mismatch")
    expect(callback.status).toBe(400)
    expect(callback.contentType).toBe("text/plain; charset=utf-8")
    expect(callback.nosniff).toBe("nosniff")
    expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })

  test("a missing iss is rejected when metadata declares iss support, without a token exchange", async () => {
    // given: metadata requires the iss parameter but the callback omits it
    const storage = memoryStorage()
    const metadata = {
      ...METADATA,
      issuer: "https://auth.example.com",
      authorization_response_iss_parameter_supported: true,
    }
    const { fetchImpl, seen } = discoveryFetch({ metadata })
    let callbackResponse
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => {
        callbackResponse = (async () => {
          const response = await driveCallbackWith(authorizationUrl)
          return {
            status: response.status,
            contentType: response.headers.get("content-type"),
            nosniff: response.headers.get("x-content-type-options"),
            body: await response.text(),
          }
        })()
      },
    })
    // when
    let error
    try {
      await provider.login()
    } catch (caught) {
      error = caught
    }
    const callback = await callbackResponse
    // then
    expect(error).toBeInstanceOf(Error)
    expect(error.reason).toBe("issuer_missing")
    expect(error.code).toBe("oauth_issuer_missing")
    expect(error.message).toContain("issuer parameter (iss) is missing")
    expect(callback.status).toBe(400)
    expect(callback.contentType).toBe("text/plain; charset=utf-8")
    expect(callback.nosniff).toBe("nosniff")
    expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })

  test("legacy discovery without issuer metadata validates iss against the PRM issuer", async () => {
    // given: metadata has no issuer; PRM discovers https://auth.example.com
    const metadata = { ...METADATA }
    {
      const { fetchImpl, seen } = discoveryFetch({ metadata })
      const provider = createNativeOAuthProvider({
        serverUrl: "https://mcp.example.com",
        clientId: "static-client",
        fetchImpl,
        openBrowser: (authorizationUrl) => { void driveCallbackWith(authorizationUrl, { iss: "https://auth.example.com" }) },
      })
      const tokenData = await provider.login()
      expect(tokenData.accessToken).toBe("access-1")
      expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(true)
    }
    {
      const storage = memoryStorage()
      const { fetchImpl, seen } = discoveryFetch({ metadata })
      const provider = createNativeOAuthProvider({
        serverUrl: "https://mcp.example.com",
        clientId: "static-client",
        fetchImpl,
        storage,
        openBrowser: (authorizationUrl) => { void driveCallbackWith(authorizationUrl, { iss: "https://evil.example.com" }) },
      })
      let error
      try {
        await provider.login()
      } catch (caught) {
        error = caught
      }
      expect(error?.reason).toBe("issuer_mismatch")
      expect(error?.code).toBe("oauth_issuer_mismatch")
      expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
      expect(provider.tokens()).toBeNull()
      expect(storage.map.size).toBe(0)
    }
  })

  test("legacy discovery without issuer metadata accepts a missing iss only when support is not declared", async () => {
    // given: metadata has no issuer and no iss-support flag
    const metadata = { ...METADATA }
    {
      const { fetchImpl, seen } = discoveryFetch({ metadata })
      const provider = createNativeOAuthProvider({
        serverUrl: "https://mcp.example.com",
        clientId: "static-client",
        fetchImpl,
        openBrowser: (authorizationUrl) => { void driveCallbackWith(authorizationUrl) },
      })
      const tokenData = await provider.login()
      expect(tokenData.accessToken).toBe("access-1")
      expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(true)
    }
    {
      const storage = memoryStorage()
      const { fetchImpl, seen } = discoveryFetch({
        metadata: { ...METADATA, authorization_response_iss_parameter_supported: true },
      })
      const provider = createNativeOAuthProvider({
        serverUrl: "https://mcp.example.com",
        clientId: "static-client",
        fetchImpl,
        storage,
        openBrowser: (authorizationUrl) => { void driveCallbackWith(authorizationUrl) },
      })
      let error
      try {
        await provider.login()
      } catch (caught) {
        error = caught
      }
      expect(error?.reason).toBe("issuer_missing")
      expect(error?.code).toBe("oauth_issuer_missing")
      expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
      expect(provider.tokens()).toBeNull()
      expect(storage.map.size).toBe(0)
    }
  })

  test("authorization server metadata issuer must match the discovered issuer", async () => {
    // given: metadata claims a different issuer than the one discovered from the resource
    const fetchImpl = async (input) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource") {
        return new Response("no", { status: 404 })
      }
      if (url === "https://mcp.example.com/.well-known/oauth-authorization-server") {
        return jsonResponse({ ...METADATA, issuer: "https://other.example.com" })
      }
      return new Response("no", { status: 404 })
    }
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      openBrowser: () => { throw new Error("browser must not open when discovery rejects metadata") },
    })
    // when / then
    await expect(provider.login()).rejects.toThrow("issuer does not match the discovered issuer")
    expect(provider.tokens()).toBeNull()
  })

  test("only one optional trailing slash is normalized for iss and metadata issuer", async () => {
    // given: expected issuer has one trailing slash; the callback iss has two
    const metadata = {
      ...METADATA,
      issuer: "https://auth.example.com/tenant",
      authorization_response_iss_parameter_supported: true,
    }
    {
      const storage = memoryStorage()
      const { fetchImpl, seen } = discoveryFetch({ metadata, authorizationServers: ["https://auth.example.com/tenant"] })
      let callbackResponse
      const provider = createNativeOAuthProvider({
        serverUrl: "https://mcp.example.com",
        clientId: "static-client",
        fetchImpl,
        storage,
        openBrowser: (authorizationUrl) => {
          callbackResponse = (async () => {
            const response = await driveCallbackWith(authorizationUrl, { iss: "https://auth.example.com/tenant//" })
            return {
              status: response.status,
              contentType: response.headers.get("content-type"),
              nosniff: response.headers.get("x-content-type-options"),
            }
          })()
        },
      })
      let error
      try {
        await provider.login()
      } catch (caught) {
        error = caught
      }
      const callback = await callbackResponse
      expect(error?.reason).toBe("issuer_mismatch")
      expect(error?.code).toBe("oauth_issuer_mismatch")
      expect(callback.status).toBe(400)
      expect(callback.contentType).toBe("text/plain; charset=utf-8")
      expect(callback.nosniff).toBe("nosniff")
      expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
      expect(provider.tokens()).toBeNull()
      expect(storage.map.size).toBe(0)
    }
    {
      // metadata issuer with two trailing slashes against one discovered slash
      const { fetchImpl } = discoveryFetch({
        metadata: { ...METADATA, issuer: "https://auth.example.com/tenant//" },
        authorizationServers: ["https://auth.example.com/tenant"],
      })
      const provider = createNativeOAuthProvider({
        serverUrl: "https://mcp.example.com",
        clientId: "static-client",
        fetchImpl,
        openBrowser: () => { throw new Error("browser must not open when metadata issuer mismatches") },
      })
      await expect(provider.login()).rejects.toThrow("issuer does not match the discovered issuer")
    }
  })

  test("an error callback with a mismatched iss is rejected with oauth_issuer_mismatch and no token", async () => {
    // given: error=access_denied plus an iss that does not match metadata
    const storage = memoryStorage()
    const metadata = {
      ...METADATA,
      issuer: "https://auth.example.com",
      authorization_response_iss_parameter_supported: true,
    }
    const { fetchImpl, seen } = discoveryFetch({ metadata })
    let callbackResponse
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => {
        callbackResponse = (async () => {
          const response = await driveCallbackError(authorizationUrl, "access_denied", { iss: "https://evil.example.com" })
          return {
            status: response.status,
            contentType: response.headers.get("content-type"),
            nosniff: response.headers.get("x-content-type-options"),
          }
        })()
      },
    })
    // when
    let error
    try {
      await provider.login()
    } catch (caught) {
      error = caught
    }
    const callback = await callbackResponse
    // then
    expect(error?.reason).toBe("issuer_mismatch")
    expect(error?.code).toBe("oauth_issuer_mismatch")
    expect(callback.status).toBe(400)
    expect(callback.contentType).toBe("text/plain; charset=utf-8")
    expect(callback.nosniff).toBe("nosniff")
    expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })

  test("an error callback without iss is rejected with oauth_issuer_missing when metadata declares support", async () => {
    // given: error=access_denied and no iss while metadata requires it
    const storage = memoryStorage()
    const metadata = {
      ...METADATA,
      issuer: "https://auth.example.com",
      authorization_response_iss_parameter_supported: true,
    }
    const { fetchImpl, seen } = discoveryFetch({ metadata })
    let callbackResponse
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => {
        callbackResponse = (async () => {
          const response = await driveCallbackError(authorizationUrl, "access_denied")
          return {
            status: response.status,
            contentType: response.headers.get("content-type"),
            nosniff: response.headers.get("x-content-type-options"),
          }
        })()
      },
    })
    // when
    let error
    try {
      await provider.login()
    } catch (caught) {
      error = caught
    }
    const callback = await callbackResponse
    // then
    expect(error?.reason).toBe("issuer_missing")
    expect(error?.code).toBe("oauth_issuer_missing")
    expect(callback.status).toBe(400)
    expect(callback.contentType).toBe("text/plain; charset=utf-8")
    expect(callback.nosniff).toBe("nosniff")
    expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })

  test("duplicate iss parameters are rejected with oauth_issuer_ambiguous before token exchange", async () => {
    // given: the callback carries two iss parameters
    const storage = memoryStorage()
    const metadata = {
      ...METADATA,
      issuer: "https://auth.example.com",
      authorization_response_iss_parameter_supported: true,
    }
    const { fetchImpl, seen } = discoveryFetch({ metadata })
    let callbackResponse
    const provider = createNativeOAuthProvider({
      serverUrl: "https://mcp.example.com",
      clientId: "static-client",
      fetchImpl,
      storage,
      openBrowser: (authorizationUrl) => {
        callbackResponse = (async () => {
          const callbackUrl = callbackUrlWith(authorizationUrl)
          callbackUrl.searchParams.append("iss", "https://auth.example.com")
          callbackUrl.searchParams.append("iss", "https://auth.example.com")
          const response = await fetch(callbackUrl)
          return {
            status: response.status,
            contentType: response.headers.get("content-type"),
            nosniff: response.headers.get("x-content-type-options"),
          }
        })()
      },
    })
    // when
    let error
    try {
      await provider.login()
    } catch (caught) {
      error = caught
    }
    const callback = await callbackResponse
    // then
    expect(error?.reason).toBe("issuer_ambiguous")
    expect(error?.code).toBe("oauth_issuer_ambiguous")
    expect(error?.message).toContain("ambiguous")
    expect(callback.status).toBe(400)
    expect(callback.contentType).toBe("text/plain; charset=utf-8")
    expect(callback.nosniff).toBe("nosniff")
    expect(seen.some((entry) => entry.url === METADATA.token_endpoint)).toBe(false)
    expect(provider.tokens()).toBeNull()
    expect(storage.map.size).toBe(0)
  })
})

describe("OAuth MCP HTTP client", () => {
  function mcpFetch({ expectedToken, failFirstWith }) {
    const calls = []
    let initialized = 0
    return {
      calls,
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        if (url === "https://mcp.example.com") {
          calls.push({ url, authorization: init?.headers?.authorization, body: init?.body, status: undefined })
          const auth = init?.headers?.authorization ?? ""
          if (expectedToken && auth !== `Bearer ${expectedToken[calls.length - 1] ?? expectedToken[0]}`) {
            return new Response("unauthorized", { status: 401, headers: { "www-authenticate": `Bearer error="invalid_token", scope="mcp:read"` } })
          }
          const payload = JSON.parse(init?.body ?? "{}")
          if (payload.method === "initialize") {
            initialized += 1
            void initialized
            return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { protocolVersion: "2025-03-26" } })
          }
          if (failFirstWith && calls.length <= failFirstWith.afterCalls && payload.method === "tools/call") {
            return new Response("forbidden", { status: failFirstWith.status, headers: failFirstWith.headers })
          }
          return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { tools: [] } })
        }
        return discoveryFetch().fetchImpl(input, init)
      },
    }
  }

  test("injects the bearer token from the OAuth flow into MCP requests", async () => {
    // given: the MCP server accepts any bearer; first request carries access-1
    const { fetchImpl, calls } = mcpFetch({ expectedToken: ["access-1"] })
    const client = createOAuthHttpMcpClient({
      url: "https://mcp.example.com",
      oauth: { clientId: "static-client", scopes: ["mcp:read"] },
      fetchImpl,
      openBrowser: (authorizationUrl) => { void driveCallback(authorizationUrl) },
    })
    // when
    await client.initialize()
    const result = await client.listTools()
    // then
    expect(result).toEqual([])
    expect(calls.some((call) => call.authorization === "Bearer access-1")).toBe(true)
  })

  test("a 401 triggers one fresh-token retry instead of surfacing the failure", async () => {
    // given: a persisted bearer is rejected, but its refresh grant is still valid
    const serverUrl = "https://mcp.example.com"
    const storage = memoryStorage({
      [tokenStorageKey(serverUrl)]: {
        accessToken: "persisted-access",
        refreshToken: "persisted-refresh",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
    })
    const calls = []
    const grants = []
    let toolCalls = 0
    let browserOpened = false
    const mcp = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url === "https://auth.example.com/token") {
        const body = new URLSearchParams(init?.body)
        grants.push({ grantType: body.get("grant_type"), refreshToken: body.get("refresh_token") })
        return jsonResponse({ access_token: "refreshed-access", refresh_token: "next-refresh", expires_in: 3600 })
      }
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource") {
        return jsonResponse({ authorization_servers: ["https://auth.example.com"] })
      }
      if (url === "https://mcp.example.com/.well-known/oauth-authorization-server") {
        return jsonResponse(METADATA)
      }
      if (url !== serverUrl) throw new Error(`unexpected OAuth request: ${url}`)
      const payload = JSON.parse(init?.body ?? "{}")
      calls.push({ url, authorization: init?.headers?.authorization, body: init?.body })
      if (payload.method === "initialize") return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: {} })
      if (payload.method === "tools/call" || payload.method === "tools/list") {
        toolCalls += 1
        if (toolCalls === 1) {
          return new Response("expired", { status: 401, headers: { "www-authenticate": `Bearer scope="mcp:read"` } })
        }
        return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { tools: [{ name: "ok" }] } })
      }
      return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: {} })
    }
    const client = createOAuthHttpMcpClient({
      url: serverUrl,
      oauth: { clientId: "static-client" },
      fetchImpl: mcp,
      storage,
      openBrowser: () => { browserOpened = true },
    })
    await client.initialize()
    // when
    const result = await client.listTools()
    // then: the retry after refresh succeeds
    expect(result.map((tool) => tool.name)).toEqual(["ok"])
    expect(calls.filter((call) => call.body?.includes("tools/list"))).toHaveLength(2)
    expect(grants).toEqual([{ grantType: "refresh_token", refreshToken: "persisted-refresh" }])
    expect(calls.at(-1)?.authorization).toBe("Bearer refreshed-access")
    expect(browserOpened).toBe(false)
  })

  test("a 403 with WWW-Authenticate scopes performs step-up and retries", async () => {
    // given
    let stepUpDone = false
    const mcp = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url === METADATA.token_endpoint) {
        return jsonResponse({ access_token: "access-1", expires_in: 3600 })
      }
      if (url !== "https://mcp.example.com") {
        return jsonResponse(METADATA)
      }
      const payload = JSON.parse(init?.body ?? "{}")
      if (payload.method === "initialize") return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: {} })
      if (payload.method === "tools/list") {
        if (!stepUpDone) {
          stepUpDone = true
          return new Response("insufficient", { status: 403, headers: { "www-authenticate": `Bearer error="insufficient_scope", scope="mcp:write"` } })
        }
        return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { tools: [{ name: "stepped" }] } })
      }
      return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: {} })
    }
    const client = createOAuthHttpMcpClient({
      url: "https://mcp.example.com",
      oauth: { clientId: "static-client", scopes: ["mcp:read"] },
      fetchImpl: mcp,
      openBrowser: (authorizationUrl) => { void driveCallback(authorizationUrl) },
    })
    await client.initialize()
    // when
    const result = await client.listTools()
    // then
    expect(result.map((tool) => tool.name)).toEqual(["stepped"])
    expect(client.oauthProvider.scopes).toContain("mcp:write")
  })

  test("a pre-aborted signal rejects with its reason before any OAuth or MCP network call", async () => {
    const calls = []
    const controller = new AbortController()
    const reason = new Error("oauth pre-abort")
    controller.abort(reason)
    const client = createOAuthHttpMcpClient({
      url: "https://mcp.example.com",
      oauth: { clientId: "static-client" },
      fetchImpl: async (...args) => { calls.push(args); return jsonResponse({}) },
      openBrowser: () => { throw new Error("browser must not open") },
    })

    await expect(client.callTool({ name: "x" }, { signal: controller.signal })).rejects.toBe(reason)
    expect(calls).toHaveLength(0)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  test("aborting an in-flight call rejects with the reason, aborts the fetch signal, and leaves no listener", async () => {
    const serverUrl = "https://mcp.example.com"
    const started = createDeferred()
    const requests = []
    const controller = new AbortController()
    const reason = new Error("oauth fetch abort")
    const client = createOAuthHttpMcpClient({
      url: serverUrl,
      oauth: { clientId: "static-client" },
      storage: validTokenStorage(serverUrl),
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        const payload = JSON.parse(init?.body ?? "{}")
        requests.push({ url, method: payload.method, fetchSignal: init?.signal })
        if (url !== serverUrl || payload.method !== "tools/call") return jsonResponse({})
        started.resolve()
        return await hangUntilAborted(init)
      },
    })

    const call = client.callTool({ name: "slow" }, { signal: controller.signal })
    await started.promise
    const fetchSignal = requests[0]?.fetchSignal
    controller.abort(reason)

    await expect(call).rejects.toBe(reason)
    expect(fetchSignal?.aborted).toBe(true)
    expect(fetchSignal?.reason).toBe(reason)
    expect(requests.filter((request) => request.url === serverUrl)).toHaveLength(1)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  test("a concurrent request on the same OAuth client stays intact when another is aborted", async () => {
    const serverUrl = "https://mcp.example.com"
    const started = createDeferred()
    const requests = []
    const client = createOAuthHttpMcpClient({
      url: serverUrl,
      oauth: { clientId: "static-client" },
      storage: validTokenStorage(serverUrl),
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        const payload = JSON.parse(init?.body ?? "{}")
        requests.push({ url, method: payload.method, name: payload.params?.name, fetchSignal: init?.signal, authorization: init?.headers?.authorization })
        if (payload.method === "tools/call" && payload.params?.name === "slow") {
          started.resolve()
          return await hangUntilAborted(init)
        }
        if (payload.method === "tools/call") {
          return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { content: [{ type: "text", text: "fast" }] } })
        }
        return jsonResponse({})
      },
    })
    const slowController = new AbortController()
    const fastController = new AbortController()
    const reason = new Error("oauth concurrent cancel")

    const slowCall = client.callTool({ name: "slow" }, { signal: slowController.signal })
    await started.promise
    const fastResult = await client.callTool({ name: "fast" }, { signal: fastController.signal })
    slowController.abort(reason)

    await expect(slowCall).rejects.toBe(reason)
    expect(fastResult.content[0].text).toBe("fast")
    expect(requests.find((request) => request.name === "slow")?.fetchSignal?.aborted).toBe(true)
    expect(requests.find((request) => request.name === "fast")?.fetchSignal?.aborted).toBe(false)
    expect(requests.filter((request) => request.authorization === "Bearer access-1")).toHaveLength(2)
    expect(getEventListeners(slowController.signal, "abort")).toHaveLength(0)
    expect(getEventListeners(fastController.signal, "abort")).toHaveLength(0)
    const after = await client.callTool({ name: "fast" }, { signal: new AbortController().signal })
    expect(after.content[0].text).toBe("fast")
  })

  test("aborting a 401 refresh stops waiting immediately, propagates the reason, and does not retry", async () => {
    const serverUrl = "https://mcp.example.com"
    const refreshStarted = createDeferred()
    const requests = []
    let browserOpened = false
    const controller = new AbortController()
    const reason = new Error("oauth refresh abort")
    const client = createOAuthHttpMcpClient({
      url: serverUrl,
      oauth: { clientId: "static-client", scopes: ["mcp:read"] },
      storage: validTokenStorage(serverUrl, {
        accessToken: "stale-access",
        refreshToken: "refresh-1",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      }),
      openBrowser: () => { browserOpened = true },
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        if (url === METADATA.token_endpoint) {
          requests.push({ url, fetchSignal: init?.signal })
          refreshStarted.resolve()
          return await hangUntilAborted(init)
        }
        if (url.endsWith("/.well-known/oauth-protected-resource")) {
          return jsonResponse({ authorization_servers: ["https://auth.example.com"] })
        }
        if (url.endsWith("/.well-known/oauth-authorization-server")) return jsonResponse(METADATA)
        const payload = JSON.parse(init?.body ?? "{}")
        requests.push({ url, method: payload.method, fetchSignal: init?.signal })
        if (url === serverUrl && payload.method === "tools/call") {
          return new Response("expired", { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token", scope="mcp:read"' } })
        }
        return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: {} })
      },
    })

    const call = client.callTool({ name: "needs-auth" }, { signal: controller.signal })
    await refreshStarted.promise
    controller.abort(reason)

    await expect(call).rejects.toBe(reason)
    expect(requests.filter((request) => request.method === "tools/call")).toHaveLength(1)
    expect(requests.find((request) => request.url === METADATA.token_endpoint)?.fetchSignal?.aborted).toBe(true)
    expect(browserOpened).toBe(false)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  test("aborting during a 403 step-up callback closes the callback waiter and does not retry", async () => {
    const serverUrl = "https://mcp.example.com"
    const browserOpened = createDeferred()
    let toolCalls = 0
    let authorizationUrl
    const controller = new AbortController()
    const reason = new Error("oauth step-up abort")
    const client = createOAuthHttpMcpClient({
      url: serverUrl,
      oauth: { clientId: "static-client", scopes: ["mcp:read"] },
      storage: validTokenStorage(serverUrl),
      openBrowser: (url) => {
        authorizationUrl = url
        browserOpened.resolve(url)
      },
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        if (url.endsWith("/.well-known/oauth-protected-resource")) {
          return jsonResponse({ authorization_servers: ["https://auth.example.com"] })
        }
        if (url.endsWith("/.well-known/oauth-authorization-server")) return jsonResponse(METADATA)
        const payload = JSON.parse(init?.body ?? "{}")
        if (url === serverUrl && payload.method === "tools/call") {
          toolCalls += 1
          return new Response("forbidden", {
            status: 403,
            headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="mcp:write"' },
          })
        }
        return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: {} })
      },
    })

    const call = client.callTool({ name: "needs-scope" }, { signal: controller.signal })
    await browserOpened.promise
    const redirectUri = new URL(authorizationUrl).searchParams.get("redirect_uri")
    controller.abort(reason)

    await expect(call).rejects.toBe(reason)
    expect(toolCalls).toBe(1)
    expect(redirectUri).toBeTruthy()
    let callbackClosed = false
    try {
      await fetch(redirectUri)
    } catch {
      callbackClosed = true
    }
    expect(callbackClosed).toBe(true)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  test("options.timeout caps an OAuth call and cleans up timers and listeners", async () => {
    const serverUrl = "https://mcp.example.com"
    const started = createDeferred()
    let fetchSignal
    const controller = new AbortController()
    const client = createOAuthHttpMcpClient({
      url: serverUrl,
      oauth: { clientId: "static-client" },
      storage: validTokenStorage(serverUrl),
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        const payload = JSON.parse(init?.body ?? "{}")
        if (url === serverUrl && payload.method === "tools/call") {
          fetchSignal = init?.signal
          started.resolve()
          return await hangUntilAborted(init)
        }
        return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: {} })
      },
    })

    const call = client.callTool({ name: "slow" }, { signal: controller.signal, timeout: 25 })
    await started.promise

    await expect(call).rejects.toThrow("timed out")
    expect(fetchSignal?.aborted).toBe(true)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })

  test("a completed OAuth call leaves no abort listener and a later abort is a no-op", async () => {
    const serverUrl = "https://mcp.example.com"
    const requests = []
    const controller = new AbortController()
    const reason = new Error("late oauth abort")
    const client = createOAuthHttpMcpClient({
      url: serverUrl,
      oauth: { clientId: "static-client" },
      storage: validTokenStorage(serverUrl),
      fetchImpl: async (input, init) => {
        const url = typeof input === "string" ? input : input.toString()
        const payload = JSON.parse(init?.body ?? "{}")
        requests.push({ url, method: payload.method, requestMethod: init?.method })
        if (url === serverUrl && payload.method === "tools/call") {
          return jsonResponse({ jsonrpc: "2.0", id: payload.id, result: { content: [{ type: "text", text: "ok" }] } })
        }
        return jsonResponse({})
      },
    })

    const result = await client.callTool({ name: "fast" }, { signal: controller.signal })
    expect(result.content[0].text).toBe("ok")
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    const before = requests.length
    controller.abort(reason)
    expect(requests).toHaveLength(before)
    expect(requests.some((request) => request.requestMethod === "DELETE")).toBe(false)
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })
})
