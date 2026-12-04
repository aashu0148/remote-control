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

interface StoredPasskey {
  id: string;
  publicKey: string; // base64url
  counter: number;
  transports?: AuthenticatorTransportFuture[];
  createdAt: string;
}

interface AuthStoreData {
  paired: boolean;
  sessionSecret: string;
  passcodeHash?: string;
  passcodeSalt?: string;
  passkeys: StoredPasskey[];
  pairedAt?: string;
}

export class AuthManager {
  private readonly paths: StewardPaths;
  private data!: AuthStoreData;
  private pairingCode: string;
  private pendingChallenges = new Map<string, { challenge: string; expiresAt: number }>();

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
    } catch {
      this.data = {
        paired: false,
        sessionSecret: crypto.randomBytes(32).toString('hex'),
        passkeys: [],
      };
      await this.save();
    }
  }

  private async save(): Promise<void> {
    await fs.writeFile(this.paths.authPath, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
  }

  public isPaired(): boolean {
    return this.data.paired;
  }

  public hasPasskey(): boolean {
    return this.data.passkeys.length > 0;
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

  public async beginPasskeyRegistration(rpId: string): Promise<unknown> {
    const options = await generateRegistrationOptions({
      rpName: 'Steward Home Operator',
      rpID: rpId,
      userName: 'owner@steward.local',
      userDisplayName: 'Steward Owner',
      attestationType: 'none',
      excludeCredentials: this.data.passkeys.map((pk) => ({ id: pk.id })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'preferred',
      },
    });
    this.pendingChallenges.set('register', { challenge: options.challenge, expiresAt: Date.now() + 5 * 60_000 });
    return options;
  }

  public async finishPasskeyRegistration(
    response: RegistrationResponseJSON,
    rpId: string,
    expectedOrigin: string,
  ): Promise<{ verified: boolean }> {
    const entry = this.pendingChallenges.get('register');
    if (!entry || entry.expiresAt < Date.now()) {
      throw new Error('Registration challenge expired');
    }
    this.pendingChallenges.delete('register');
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: entry.challenge,
      expectedOrigin,
      expectedRPID: rpId,
    });
    if (verification.verified && verification.registrationInfo) {
      const { credential } = verification.registrationInfo;
      this.data.passkeys.push({
        id: credential.id,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        counter: credential.counter,
        transports: credential.transports,
        createdAt: new Date().toISOString(),
      });
      await this.save();
    }
    return { verified: verification.verified };
  }

  public async beginPasskeyAuthentication(rpId: string): Promise<unknown> {
    const options = await generateAuthenticationOptions({
      rpID: rpId,
      allowCredentials: this.data.passkeys.map((pk) => ({
        id: pk.id,
        transports: pk.transports,
      })),
      userVerification: 'preferred',
    });
    this.pendingChallenges.set('auth', { challenge: options.challenge, expiresAt: Date.now() + 5 * 60_000 });
    return options;
  }

  public async finishPasskeyAuthentication(
    response: AuthenticationResponseJSON,
    rpId: string,
    expectedOrigin: string,
  ): Promise<{ verified: boolean; sessionToken?: string }> {
    const entry = this.pendingChallenges.get('auth');
    if (!entry || entry.expiresAt < Date.now()) {
      throw new Error('Authentication challenge expired');
    }
    this.pendingChallenges.delete('auth');
    const stored = this.data.passkeys.find((pk) => pk.id === response.id);
    if (!stored) {
      return { verified: false };
    }
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: entry.challenge,
      expectedOrigin,
      expectedRPID: rpId,
      credential: {
        id: stored.id,
        publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64url')),
        counter: stored.counter,
        transports: stored.transports,
      },
    });
    if (verification.verified) {
      stored.counter = verification.authenticationInfo.newCounter;
      await this.save();
      return { verified: true, sessionToken: this.issueSessionToken() };
    }
    return { verified: false };
  }
}
