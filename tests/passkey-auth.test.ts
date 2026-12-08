import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuthManager,
  createStewardHost,
  isEphemeralTunnelHost,
  isSecureWebAuthnOrigin,
  isValidWebAuthnRpId,
  normalizeRpId,
  resolveRpContextFromRequest,
  resolveStewardPaths,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import { formatPasskeyError } from '../packages/pwa/src/api.js';

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeMockReq(headers: Record<string, string>, opts?: { secure?: boolean; hostname?: string }) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    header: (name: string) => lower[name.toLowerCase()],
    secure: opts?.secure ?? false,
    hostname: opts?.hostname ?? '127.0.0.1',
  };
}

describe('Passkey & WebAuthn RP Context', () => {
  it('validates RP IDs, secure origins, and ephemeral tunnel hostnames accurately', () => {
    expect(normalizeRpId('Steward.ApplyingPal.com:443')).toBe('steward.applyingpal.com');
    expect(normalizeRpId('[::1]:8443')).toBe('::1');
    expect(isValidWebAuthnRpId('steward.applyingpal.com')).toBe(true);
    expect(isValidWebAuthnRpId('localhost')).toBe(true);
    expect(isValidWebAuthnRpId('127.0.0.1')).toBe(false);
    expect(isValidWebAuthnRpId('100.88.12.5')).toBe(false);
    expect(isValidWebAuthnRpId('::1')).toBe(false);

    expect(isSecureWebAuthnOrigin('https://steward.applyingpal.com')).toBe(true);
    expect(isSecureWebAuthnOrigin('http://localhost:8444')).toBe(true);
    expect(isSecureWebAuthnOrigin('http://steward.applyingpal.com')).toBe(false);
    expect(isSecureWebAuthnOrigin('https://100.88.12.5:8443')).toBe(false);

    expect(isEphemeralTunnelHost('apple-banana-car.trycloudflare.com')).toBe(true);
    expect(isEphemeralTunnelHost('steward.applyingpal.com')).toBe(false);
  });

  it('derives rpId from Origin even when a tunnel rewrote Host to 127.0.0.1:8444', () => {
    const req = makeMockReq({
      host: '127.0.0.1:8444',
      origin: 'https://steward.applyingpal.com',
      'x-forwarded-proto': 'https',
    });
    const ctx = resolveRpContextFromRequest(req, { rpId: 'localhost', rpOrigin: 'http://localhost:8444' });
    expect(ctx.rpId).toBe('steward.applyingpal.com');
    expect(ctx.origin).toBe('https://steward.applyingpal.com');
    expect(ctx.passkeySupported).toBe(true);
    expect(ctx.isEphemeralOrigin).toBe(false);
  });

  it('derives rpId from Referer on same-origin GET when Host was rewritten to loopback', () => {
    const req = makeMockReq({
      host: '127.0.0.1:8444',
      referer: 'https://steward.applyingpal.com/',
      'cf-visitor': '{"scheme":"https"}',
    });
    const ctx = resolveRpContextFromRequest(req, { rpId: 'localhost', rpOrigin: 'http://localhost:8444' });
    expect(ctx.rpId).toBe('steward.applyingpal.com');
    expect(ctx.origin).toBe('https://steward.applyingpal.com');
    expect(ctx.passkeySupported).toBe(true);
  });

  it('handles comma-separated X-Forwarded-Host and marks IP origins unsupported', () => {
    const proxied = makeMockReq({
      'x-forwarded-host': 'mac.tailnet.ts.net, 127.0.0.1:8443',
      'x-forwarded-proto': 'https, http',
      host: '127.0.0.1:8443',
    });
    const ctx = resolveRpContextFromRequest(proxied, { rpId: 'localhost', rpOrigin: 'http://localhost:8443' });
    expect(ctx.rpId).toBe('mac.tailnet.ts.net');
    expect(ctx.origin).toBe('https://mac.tailnet.ts.net');
    expect(ctx.passkeySupported).toBe(true);

    const ipReq = makeMockReq({ host: '192.168.1.25:8443' });
    const ipCtx = resolveRpContextFromRequest(ipReq, { rpId: 'localhost', rpOrigin: 'http://localhost:8443' });
    expect(ipCtx.rpId).toBe('192.168.1.25');
    expect(ipCtx.passkeySupported).toBe(false);
  });
});

describe('Passkey RP ID Scoping & Legacy Migration', () => {
  it('scopes hasPasskey and allowCredentials strictly to the current rpId and ignores legacy unscoped passkeys', async () => {
    const homeDir = await makeTempDir('steward-passkey-auth-');
    const paths = resolveStewardPaths(homeDir);
    await fs.writeFile(
      paths.authPath,
      JSON.stringify({
        paired: true,
        sessionSecret: 'a'.repeat(64),
        passkeys: [
          {
            id: 'legacy-cred-id',
            publicKey: 'AAAA',
            counter: 0,
            transports: ['hybrid', 'internal'],
            createdAt: '2026-12-04T13:15:53.275Z',
          },
          {
            id: 'quick-tunnel-cred',
            publicKey: 'BBBB',
            counter: 0,
            rpId: 'old-tunnel.trycloudflare.com',
            label: 'iPhone',
            transports: ['internal'],
            createdAt: '2026-12-05T10:00:00.000Z',
          },
          {
            id: 'named-tunnel-cred',
            publicKey: 'CCCC',
            counter: 0,
            rpId: 'steward.applyingpal.com',
            label: 'iPhone',
            transports: ['hybrid', 'internal'],
            createdAt: '2026-12-06T10:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );

    const auth = new AuthManager(paths);
    await auth.load();

    expect(auth.hasPasskey()).toBe(true);
    expect(auth.hasPasskey('steward.applyingpal.com')).toBe(true);
    expect(auth.hasPasskey('new-tunnel.trycloudflare.com')).toBe(false);
    expect(auth.hasPasskey('127.0.0.1')).toBe(false);

    // Registration uses a stable user.id and residentKey: 'required'
    const reg1 = (await auth.beginPasskeyRegistration(
      'steward.applyingpal.com',
      'https://steward.applyingpal.com',
    )) as {
      rp: { id: string };
      user: { id: string };
      authenticatorSelection: { residentKey: string; requireResidentKey: boolean };
      excludeCredentials: Array<{ id: string }>;
    };
    const reg2 = (await auth.beginPasskeyRegistration(
      'steward.applyingpal.com',
      'https://steward.applyingpal.com',
    )) as { user: { id: string } };
    expect(reg1.rp.id).toBe('steward.applyingpal.com');
    expect(reg1.user.id).toBe(reg2.user.id);
    expect(reg1.authenticatorSelection.residentKey).toBe('required');
    expect(reg1.authenticatorSelection.requireResidentKey).toBe(true);
    expect(reg1.excludeCredentials.map((c) => c.id)).toEqual(['named-tunnel-cred']);

    // Authentication allowCredentials includes ONLY the credential for steward.applyingpal.com
    const authOpts = (await auth.beginPasskeyAuthentication(
      'steward.applyingpal.com',
      'https://steward.applyingpal.com',
    )) as { rpId: string; allowCredentials: Array<{ id: string }> };
    expect(authOpts.rpId).toBe('steward.applyingpal.com');
    expect(authOpts.allowCredentials.map((c) => c.id)).toEqual(['named-tunnel-cred']);

    // Requesting auth options on a rotated quick tunnel fails cleanly instead of leaking mismatched IDs
    await expect(
      auth.beginPasskeyAuthentication('new-tunnel.trycloudflare.com', 'https://new-tunnel.trycloudflare.com'),
    ).rejects.toThrow(/No passkey is registered for new-tunnel\.trycloudflare\.com/i);

    // Requesting registration on an IP address fails cleanly
    await expect(auth.beginPasskeyRegistration('100.88.12.5', 'https://100.88.12.5')).rejects.toThrow(/domain name/i);
  });

  it('exposes origin-scoped auth status and passkey list/delete routes over Express', async () => {
    const homeDir = await makeTempDir('steward-passkey-e2e-');
    const host = await createStewardHost({ homeDir, port: 0, disableBackgroundLoops: true });
    runtimes.push(host);

    // Pair first
    const pairRes = await request(host.app)
      .post('/api/auth/pair')
      .send({ code: host.auth.getPairingCode(), passcode: '998877' });
    expect(pairRes.status).toBe(200);
    const token = pairRes.body.token as string;

    // Seed an unscoped legacy passkey directly in auth.json and reload
    const raw = JSON.parse(await fs.readFile(host.paths.authPath, 'utf8'));
    raw.passkeys = [
      {
        id: 'old-legacy-key',
        publicKey: 'AAAA',
        counter: 0,
        transports: ['hybrid', 'internal'],
        createdAt: '2026-12-04T13:15:53.275Z',
      },
    ];
    await fs.writeFile(host.paths.authPath, JSON.stringify(raw, null, 2), 'utf8');
    await host.auth.load();

    // Status on steward.applyingpal.com must report hasPasskey=false (legacy unscoped key doesn't match!)
    // while totalPasskeyCount=1 so the mobile UI explains why and offers easy re-enrollment
    const statusRes = await request(host.app)
      .get('/api/auth/status')
      .set('Host', '127.0.0.1:8444')
      .set('Referer', 'https://steward.applyingpal.com/');
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.hasPasskey).toBe(false);
    expect(statusRes.body.passkeyCountForOrigin).toBe(0);
    expect(statusRes.body.totalPasskeyCount).toBe(1);
    expect(statusRes.body.currentRpId).toBe('steward.applyingpal.com');
    expect(statusRes.body.passkeySupportedOrigin).toBe(true);
    expect(statusRes.body.isEphemeralOrigin).toBe(false);

    // List passkeys while authenticated
    const listRes = await request(host.app)
      .get('/api/auth/passkeys')
      .set('Authorization', `Bearer ${token}`)
      .set('Host', 'steward.applyingpal.com')
      .set('X-Forwarded-Proto', 'https');
    expect(listRes.status).toBe(200);
    expect(listRes.body.passkeys).toHaveLength(1);
    expect(listRes.body.passkeys[0].id).toBe('old-legacy-key');
    expect(listRes.body.passkeys[0].matchesCurrentOrigin).toBe(false);

    // Delete stale passkey
    const delRes = await request(host.app)
      .delete('/api/auth/passkeys/old-legacy-key')
      .set('Authorization', `Bearer ${token}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.deleted).toBe(true);

    const listAfter = await request(host.app)
      .get('/api/auth/passkeys')
      .set('Authorization', `Bearer ${token}`);
    expect(listAfter.body.passkeys).toHaveLength(0);
  });

  it('translates raw WebAuthn NotAllowedError messages into friendly mobile guidance', () => {
    const err = new Error(
      'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.',
    );
    err.name = 'NotAllowedError';
    const msg = formatPasskeyError(err, 'login', 'steward.applyingpal.com');
    expect(msg).not.toContain('w3.org');
    expect(msg).toContain('steward.applyingpal.com');
    expect(msg).toContain('passcode');
  });
});
