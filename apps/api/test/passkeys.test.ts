import {
  createHash,
  createHmac,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  cookieHeader,
  createTestContext,
  destroyTestContext,
  json,
  request,
  setupOwner,
  type TestContext,
} from './helpers.js';

const ORIGIN = 'https://panel.example.com';

// ---- A software authenticator: just enough CBOR and WebAuthn to stand in for a device. ----

function cborHead(major: number, length: number): Buffer {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 256) return Buffer.from([(major << 5) | 24, length]);
  const out = Buffer.alloc(3);
  out[0] = (major << 5) | 25;
  out.writeUInt16BE(length, 1);
  return out;
}

type Cbor = number | string | Buffer | Map<Cbor, Cbor>;

function cbor(value: Cbor): Buffer {
  if (typeof value === 'number') {
    return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([cborHead(3, bytes.length), bytes]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([cborHead(2, value.length), value]);
  const parts = [cborHead(5, value.size)];
  for (const [k, v] of value) parts.push(cbor(k), cbor(v));
  return Buffer.concat(parts);
}

/** RFC 6238 code for a base32 secret. */
function totp(secret: string, at = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secret.replace(/=+$/, '').toUpperCase()) {
    bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  }
  const bytes = Buffer.from(bits.match(/.{8}/g)?.map((byte) => Number.parseInt(byte, 2)) ?? []);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const hmac = createHmac('sha1', bytes).update(counter).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0xf;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString('base64url');
const sha256 = (data: Buffer | string) => createHash('sha256').update(data).digest();

class Authenticator {
  private readonly keys: { privateKey: KeyObject; publicKey: KeyObject };
  readonly credentialId = randomBytes(16);
  private counter = 0;
  private userHandle = '';
  private readonly rpId: string;
  private readonly origin: string;
  private readonly userVerified: boolean;

  constructor(rpId: string, origin: string, userVerified = true) {
    this.rpId = rpId;
    this.origin = origin;
    this.userVerified = userVerified;
    this.keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  }

  private flags(attested: boolean) {
    return 0x01 | (this.userVerified ? 0x04 : 0) | (attested ? 0x40 : 0);
  }

  create(options: { challenge: string; user: { id: string } }) {
    this.userHandle = options.user.id;
    const jwk = this.keys.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const coseKey = cbor(
      new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(jwk.x, 'base64url')],
        [-3, Buffer.from(jwk.y, 'base64url')],
      ]),
    );
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const authData = Buffer.concat([
      sha256(this.rpId),
      Buffer.from([this.flags(true)]),
      Buffer.alloc(4),
      Buffer.alloc(16),
      idLength,
      this.credentialId,
      coseKey,
    ]);
    const clientDataJSON = JSON.stringify({
      type: 'webauthn.create',
      challenge: options.challenge,
      origin: this.origin,
      crossOrigin: false,
    });
    const attestationObject = cbor(
      new Map<Cbor, Cbor>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]),
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ['internal'],
      },
      clientExtensionResults: {},
    };
  }

  get(options: { challenge: string }, origin = this.origin) {
    this.counter += 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    const authData = Buffer.concat([sha256(this.rpId), Buffer.from([this.flags(false)]), count]);
    const clientDataJSON = JSON.stringify({
      type: 'webauthn.get',
      challenge: options.challenge,
      origin,
      crossOrigin: false,
    });
    const signature = sign(
      'sha256',
      Buffer.concat([authData, sha256(clientDataJSON)]),
      this.keys.privateKey,
    );
    return {
      id: b64url(this.credentialId),
      rawId: b64url(this.credentialId),
      type: 'public-key',
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
        userHandle: this.userHandle,
      },
      clientExtensionResults: {},
    };
  }
}

describe('passkeys', () => {
  let ctx: TestContext;

  beforeEach(async () => {
    ctx = await createTestContext({ env: { PUBLIC_URL: ORIGIN } });
  });

  afterEach(async () => {
    await destroyTestContext(ctx);
  });

  async function register(cookie: string, device: Authenticator, name = 'Windows') {
    const options = await json<{
      challenge: string;
      rp: { id: string };
      user: { id: string };
      authenticatorSelection: { residentKey: string };
    }>(
      await request(ctx, '/auth/webauthn/register/options', {
        method: 'POST',
        headers: { cookie },
      }),
    );
    expect(options.rp.id).toBe('panel.example.com');
    expect(options.authenticatorSelection.residentKey).toBe('required');
    return request(ctx, '/auth/webauthn/register/verify', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ name, response: device.create(options) }),
    });
  }

  async function passkeyLogin(device: Authenticator, origin = ORIGIN) {
    const options = await json<{ challenge: string }>(
      await request(ctx, '/auth/webauthn/login/options', {
        method: 'POST',
        headers: { origin },
        body: '{}',
      }),
    );
    return request(ctx, '/auth/webauthn/login/verify', {
      method: 'POST',
      headers: { origin },
      body: JSON.stringify({ response: device.get(options, origin) }),
    });
  }

  it('adds a passkey, signs in with it without a password, and removes it', async () => {
    const cookie = await setupOwner(ctx);
    const device = new Authenticator('panel.example.com', ORIGIN);
    const created = await register(cookie, device);
    expect(created.status).toBe(201);

    const listed = await json<{ credentials: Array<{ id: string; name: string }> }>(
      await request(ctx, '/auth/webauthn/credentials', { headers: { cookie } }),
    );
    expect(listed.credentials).toHaveLength(1);
    expect(listed.credentials[0]?.name).toBe('Windows');

    const login = await passkeyLogin(device);
    expect(login.status).toBe(200);
    expect((await json<{ status: string }>(login)).status).toBe('authenticated');
    const session = cookieHeader(login);
    // The sign-in lasts: the cookie is kept for the maximum session length (90 days).
    const setCookie = login.headers.get('set-cookie') ?? '';
    const maxAge = Number(/Max-Age=(\d+)/i.exec(setCookie)?.[1]);
    expect(maxAge).toBeGreaterThan(89 * 86_400);
    const me = await request(ctx, '/api/v1/session', { headers: { cookie: session } });
    expect(me.status).toBe(200);

    const id = listed.credentials[0]?.id ?? '';
    const removed = await request(ctx, `/auth/webauthn/credentials/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { cookie },
    });
    expect(removed.status).toBe(204);
    expect((await passkeyLogin(device)).status).not.toBe(200);
  });

  it('refuses a passkey used from another site', async () => {
    const cookie = await setupOwner(ctx);
    const device = new Authenticator('panel.example.com', ORIGIN);
    expect((await register(cookie, device)).status).toBe(201);
    // A look-alike site cannot pass the cross-site check, let alone the passkey check.
    expect((await passkeyLogin(device, 'https://evil.example.net')).status).toBe(403);
  });

  it('still asks for the authenticator code when the device did not verify the person', async () => {
    const first = await setupOwner(ctx);
    const enrol = await json<{ secret: string }>(
      await request(ctx, '/auth/mfa/totp/enroll', {
        method: 'POST',
        headers: { cookie: first },
        body: '{}',
      }),
    );
    expect(enrol.secret).toBeTruthy();
    const confirmed = await request(ctx, '/auth/mfa/totp/confirm', {
      method: 'POST',
      headers: { cookie: first },
      body: JSON.stringify({ code: totp(enrol.secret) }),
    });
    expect(confirmed.status).toBe(200);
    // Turning it on replaces the session with one that has passed the second step.
    const cookie = cookieHeader(confirmed);

    const presenceOnly = new Authenticator('panel.example.com', ORIGIN, false);
    expect((await register(cookie, presenceOnly, 'Security key')).status).toBe(201);
    const login = await passkeyLogin(presenceOnly);
    expect((await json<{ status: string }>(login)).status).toBe('mfa_required');

    const verified = new Authenticator('panel.example.com', ORIGIN, true);
    expect((await register(cookie, verified)).status).toBe(201);
    const direct = await passkeyLogin(verified);
    expect((await json<{ status: string }>(direct)).status).toBe('authenticated');
  });
});
