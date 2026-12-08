import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { StewardPaths } from './config.js';

export interface StoredPasskey {
  id: string;
  publicKey: string; // base64url
  counter: number;
  transports?: AuthenticatorTransportFuture[];
  rpId?: string;
  label?: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface PasskeySummary {
  id: string;
  rpId: string | null;
  label: string;
  transports?: AuthenticatorTransportFuture[];
  createdAt: string;
  lastUsedAt?: string;
  matchesCurrentOrigin: boolean;
}

interface AuthStoreData {
  paired: boolean;
  sessionSecret: string;
  webauthnUserId?: string; // base64url 32-byte stable WebAuthn user handle
  passcodeHash?: string;
  passcodeSalt?: string;
  passkeys: StoredPasskey[];
  pairedAt?: string;
}

const IPV4_REGEX = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const DOMAIN_LABEL_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeRpId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end !== -1 ? trimmed.slice(1, end) : trimmed;
  }
  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  // Single colon => host:port; multiple colons => raw IPv6 literal
  const hostOnly = firstColon !== -1 && firstColon === lastColon ? trimmed.slice(0, firstColon) : trimmed;
  return hostOnly.replace(/\.+$/, '');
}

export function isValidWebAuthnRpId(raw: string): boolean {
  const rpId = normalizeRpId(raw);
  if (!rpId || rpId.length > 253) return false;
  if (rpId.includes(':') || IPV4_REGEX.test(rpId)) return false;
  if (rpId === 'localhost') return true;
  const labels = rpId.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL_REGEX.test(label));
}

export function isSecureWebAuthnOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    const host = normalizeRpId(parsed.hostname);
    if (!isValidWebAuthnRpId(host)) return false;
    if (parsed.protocol === 'https:') return true;
    if (parsed.protocol === 'http:' && (host === 'localhost' || host.endsWith('.localhost'))) return true;
    return false;
  } catch {
    return false;
  }
}

export function isEphemeralTunnelHost(raw: string): boolean {
  const rpId = normalizeRpId(raw);
  return rpId === 'trycloudflare.com' || rpId.endsWith('.trycloudflare.com');
}

export class AuthManager {
  private readonly paths: StewardPaths;
  private data!: AuthStoreData;
  private pairingCode: string;
  private pendingChallenges = new Map<string, { challenge: string; rpId: string; expiresAt: number }>();

  constructor(paths: StewardPaths) {
    this.paths = paths;
    this.pairingCode = this.generatePairingCode();
  }

  private generatePairingCode(): string {
    return String(crypto.randomInt(100000, 999999));
  }

  public async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.paths.authPath, 'utf8');
      this.data = JSON.parse(raw) as AuthStoreData;
      if (!Array.isArray(this.data.passkeys)) {
        this.data.passkeys = [];
      }
      if (!this.data.webauthnUserId) {
        this.data.webauthnUserId = crypto.randomBytes(32).toString('base64url');
      }
    } catch {
      this.data = {
        paired: false,
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        webauthnUserId: crypto.randomBytes(32).toString('base64url'),
        passkeys: [],
      };
      await this.save();
    }
  }

  private async save(): Promise<void> {
    await fs.writeFile(this.paths.authPath, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
  }

  private ensureWebauthnUserIdBytes(): Uint8Array<ArrayBuffer> {
    if (!this.data.webauthnUserId) {
      this.data.webauthnUserId = crypto.randomBytes(32).toString('base64url');
    }
    const buf = Buffer.from(this.data.webauthnUserId, 'base64url');
    const out = new Uint8Array(new ArrayBuffer(buf.length));
    out.set(buf);
    return out;
  }

  private getPasskeysForRpId(rpId: string): StoredPasskey[] {
    const normalized = normalizeRpId(rpId);
    if (!normalized) return [];
    return this.data.passkeys.filter((pk) => pk.rpId && normalizeRpId(pk.rpId) === normalized);
  }

  public isPaired(): boolean {
    return this.data.paired;
  }

  public hasPasskey(rpId?: string): boolean {
    if (rpId !== undefined) {
      return isValidWebAuthnRpId(rpId) && this.getPasskeysForRpId(rpId).length > 0;
    }
    return this.data.passkeys.length > 0;
  }

  public getPasskeyCount(rpId?: string): number {
    if (rpId !== undefined) {
      return isValidWebAuthnRpId(rpId) ? this.getPasskeysForRpId(rpId).length : 0;
    }
    return this.data.passkeys.length;
  }

  public listPasskeys(currentRpId?: string): PasskeySummary[] {
    const normalizedCurrent = currentRpId ? normalizeRpId(currentRpId) : '';
    return this.data.passkeys.map((pk) => {
      const storedRp = pk.rpId ? normalizeRpId(pk.rpId) : null;
      return {
        id: pk.id,
        rpId: storedRp,
        label: pk.label || 'Passkey',
        transports: pk.transports,
        createdAt: pk.createdAt,
        lastUsedAt: pk.lastUsedAt,
        matchesCurrentOrigin: Boolean(normalizedCurrent && storedRp && storedRp === normalizedCurrent),
      };
    });
  }

  public async deletePasskey(id: string): Promise<boolean> {
    const idx = this.data.passkeys.findIndex((pk) => pk.id === id);
    if (idx === -1) return false;
    this.data.passkeys.splice(idx, 1);
    await this.save();
    return true;
  }

  public getPairingCode(): string {
    return this.pairingCode;
  }

  public rotatePairingCode(): string {
    this.pairingCode = this.generatePairingCode();
    return this.pairingCode;
  }

  private hashPasscode(passcode: string, salt: string): string {
    return crypto.scryptSync(passcode, salt, 64).toString('hex');
  }

  public async pairWithCode(code: string, passcode: string): Promise<{ ok: boolean; sessionToken?: string; error?: string }> {
    if (code.trim() !== this.pairingCode) {
      return { ok: false, error: 'Invalid pairing code' };
    }
    if (passcode.trim().length < 4) {
      return { ok: false, error: 'Passcode must be at least 4 characters' };
    }
    const salt = crypto.randomBytes(16).toString('hex');
    this.data.paired = true;
    this.data.pairedAt = new Date().toISOString();
    this.data.passcodeSalt = salt;
    this.data.passcodeHash = this.hashPasscode(passcode.trim(), salt);
    this.rotatePairingCode();
    await this.save();
    return { ok: true, sessionToken: this.issueSessionToken() };
  }

  public verifyPasscode(passcode: string): { ok: boolean; sessionToken?: string } {
    if (!this.data.paired || !this.data.passcodeHash || !this.data.passcodeSalt) {
      return { ok: false };
    }
    const candidate = this.hashPasscode(passcode.trim(), this.data.passcodeSalt);
    const ok = crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(this.data.passcodeHash, 'hex'));
    return ok ? { ok: true, sessionToken: this.issueSessionToken() } : { ok: false };
  }

  public issueSessionToken(ttlSeconds = 7 * 86400): string {
    const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
    const payload = Buffer.from(JSON.stringify({ sub: 'steward-owner', exp })).toString('base64url');
    const sig = crypto.createHmac('sha256', this.data.sessionSecret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  public verifySessionToken(token: string | undefined): boolean {
    if (!token) return false;
    const parts = token.split('.');
    if (parts.length !== 2) return false;
    const [payload, sig] = parts;
    const expectedSig = crypto.createHmac('sha256', this.data.sessionSecret).update(payload).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    try {
      const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { exp?: number };
      return typeof decoded.exp === 'number' && decoded.exp > Math.floor(Date.now() / 1000);
    } catch {
      return false;
    }
  }

  public async beginPasskeyRegistration(rpId: string, expectedOrigin?: string): Promise<unknown> {
    const normalizedRpId = normalizeRpId(rpId);
    if (!isValidWebAuthnRpId(normalizedRpId)) {
      throw new Error(
        `Passkeys require a domain name (not an IP address like "${rpId}"). Open Steward over your Cloudflare Tunnel or Tailscale HTTPS URL.`,
      );
    }
    if (expectedOrigin && !isSecureWebAuthnOrigin(expectedOrigin)) {
      throw new Error('Passkeys require HTTPS (or localhost). Open Steward over HTTPS to enable Face ID / Passkey.');
    }

    const matchingForOrigin = this.getPasskeysForRpId(normalizedRpId);
    const options = await generateRegistrationOptions({
      rpName: 'Steward Home Operator',
      rpID: normalizedRpId,
      userID: this.ensureWebauthnUserIdBytes(),
      userName: 'owner@steward.local',
      userDisplayName: 'Steward Owner',
      attestationType: 'none',
      excludeCredentials: matchingForOrigin.map((pk) => ({
        id: pk.id,
        ...(pk.transports?.length ? { transports: pk.transports } : {}),
      })),
      authenticatorSelection: {
        residentKey: 'required',
        userVerification: 'preferred',
      },
    });
    this.pendingChallenges.set('register', {
      challenge: options.challenge,
      rpId: normalizedRpId,
      expiresAt: Date.now() + 5 * 60_000,
    });
    return options;
  }

  public async finishPasskeyRegistration(
    response: RegistrationResponseJSON,
    rpId: string,
    expectedOrigin: string,
    label?: string,
  ): Promise<{ verified: boolean; rpId: string }> {
    const normalizedRpId = normalizeRpId(rpId);
    const entry = this.pendingChallenges.get('register');
    if (!entry || entry.expiresAt < Date.now()) {
      throw new Error('Registration challenge expired. Please try again.');
    }
    this.pendingChallenges.delete('register');
    if (entry.rpId !== normalizedRpId) {
      throw new Error(`Passkey domain mismatch (${normalizedRpId} vs ${entry.rpId}). Please retry.`);
    }
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: entry.challenge,
      expectedOrigin,
      expectedRPID: normalizedRpId,
      requireUserVerification: false,
    });
    if (verification.verified && verification.registrationInfo) {
      const { credential } = verification.registrationInfo;
      const transports = credential.transports?.length ? credential.transports : undefined;
      const now = new Date().toISOString();
      const record: StoredPasskey = {
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        ...(transports ? { transports } : {}),
        rpId: normalizedRpId,
        label: label || 'Passkey',
        createdAt: now,
      };
      const existingIdx = this.data.passkeys.findIndex((pk) => pk.id === credential.id);
      if (existingIdx !== -1) {
        this.data.passkeys[existingIdx] = record;
      } else {
        this.data.passkeys.push(record);
      }
      await this.save();
    }
    return { verified: verification.verified, rpId: normalizedRpId };
  }

  public async beginPasskeyAuthentication(rpId: string, expectedOrigin?: string): Promise<unknown> {
    const normalizedRpId = normalizeRpId(rpId);
    if (!isValidWebAuthnRpId(normalizedRpId)) {
      throw new Error(
        `Passkeys require a domain name (not an IP address like "${rpId}"). Unlock with your passcode instead.`,
      );
    }
    if (expectedOrigin && !isSecureWebAuthnOrigin(expectedOrigin)) {
      throw new Error('Passkeys require HTTPS (or localhost). Unlock with your passcode instead.');
    }

    const matching = this.getPasskeysForRpId(normalizedRpId);
    if (matching.length === 0) {
      throw new Error(
        `No passkey is registered for ${normalizedRpId}. Unlock with your passcode and enable Passkey for this address.`,
      );
    }

    const options = await generateAuthenticationOptions({
      rpID: normalizedRpId,
      allowCredentials: matching.map((pk) => ({
        id: pk.id,
        ...(pk.transports?.length ? { transports: pk.transports } : {}),
      })),
      userVerification: 'preferred',
    });
    this.pendingChallenges.set('auth', {
      challenge: options.challenge,
      rpId: normalizedRpId,
      expiresAt: Date.now() + 5 * 60_000,
    });
    return options;
  }

  public async finishPasskeyAuthentication(
    response: AuthenticationResponseJSON,
    rpId: string,
    expectedOrigin: string,
  ): Promise<{ verified: boolean; sessionToken?: string }> {
    const normalizedRpId = normalizeRpId(rpId);
    const entry = this.pendingChallenges.get('auth');
    if (!entry || entry.expiresAt < Date.now()) {
      throw new Error('Authentication challenge expired. Please try again.');
    }
    this.pendingChallenges.delete('auth');
    if (entry.rpId !== normalizedRpId) {
      throw new Error(`Passkey domain mismatch (${normalizedRpId} vs ${entry.rpId}). Please retry.`);
    }
    const stored = this.data.passkeys.find(
      (pk) => pk.id === response.id && (!pk.rpId || normalizeRpId(pk.rpId) === normalizedRpId),
    );
    if (!stored) {
      return { verified: false };
    }
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: entry.challenge,
      expectedOrigin,
      expectedRPID: normalizedRpId,
      requireUserVerification: false,
      credential: {
        id: stored.id,
        publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64url')),
        counter: stored.counter,
        ...(stored.transports?.length ? { transports: stored.transports } : {}),
      },
    });
    if (verification.verified) {
      stored.counter = verification.authenticationInfo.newCounter;
      stored.rpId = normalizedRpId;
      stored.lastUsedAt = new Date().toISOString();
      await this.save();
      return { verified: true, sessionToken: this.issueSessionToken() };
    }
    return { verified: false };
  }
}
