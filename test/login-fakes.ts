import type { TokenStore } from "../src/index.js";
import { type Call, json } from "./fake-fetch.js";

export const RESOURCE = "https://api.zerogen.test/v1";
export const ISSUER = "https://auth.zerogen.test";
export const DEVICE = `${ISSUER}/oauth2/device_authorization`;
export const TOKEN = `${ISSUER}/oauth2/token`;
export const REVOKE = `${ISSUER}/oauth2/revoke`;
export const NOW = 1_800_000_000_000;
export const ME = {
  apiKey: null,
  app: { clientId: "client_app", name: "App", mode: "live", scopes: [] },
  organization: { id: "o1", name: "Org" },
  organizations: [{ id: "o1", name: "Org" }],
};

export class MemoryStore implements TokenStore {
  constructor(public value?: string) {}
  load() {
    return this.value;
  }
  save(value: string) {
    this.value = value;
  }
  delete() {
    this.value = undefined;
  }
  stored(): Record<string, unknown> {
    return JSON.parse(this.value ?? "null");
  }
}

export function discovery(): Response[] {
  return [
    json({ resource: RESOURCE, authorization_servers: [ISSUER] }),
    json({
      issuer: ISSUER,
      device_authorization_endpoint: DEVICE,
      token_endpoint: TOKEN,
      revocation_endpoint: REVOKE,
    }),
  ];
}

export function device(extra: Record<string, unknown> = {}): Response {
  return json({
    device_code: "dc",
    user_code: "ABCD-EFGH",
    verification_uri: `${ISSUER}/device`,
    verification_uri_complete: `${ISSUER}/device?user_code=ABCD-EFGH`,
    expires_in: 300,
    interval: 5,
    ...extra,
  });
}

export function tokens(access: string, refresh?: string): Response {
  return json({
    access_token: access,
    ...(refresh ? { refresh_token: refresh } : {}),
    expires_in: 300,
  });
}

export function oauth(error: string, status = 400): Response {
  return json({ error, error_description: `${error} description` }, status);
}

export function signedIn(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    resource: RESOURCE,
    clientId: "client_app",
    tokenEndpoint: TOKEN,
    revocationEndpoint: REVOKE,
    refreshToken: "r1",
    accessToken: "a1",
    expiresAt: NOW / 1000 + 300,
    ...overrides,
  });
}

export function form(call: Call | undefined): Record<string, string> {
  return Object.fromEntries(new URLSearchParams(String(call?.body)));
}
