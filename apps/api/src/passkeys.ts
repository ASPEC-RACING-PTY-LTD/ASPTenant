import { AsyncLocalStorage } from 'node:async_hooks';
import { type Auth, AuthError } from '@aspec/auth';
import { createWebAuthn, type WebAuthnService } from '@aspec/auth/webauthn';

/**
 * Passkeys (WebAuthn) for the panel and the mail app.
 *
 * A passkey belongs to the host name the browser used (the relying party). The public URL can
 * change at runtime and a fresh installation has none yet, so the relying party is the origin
 * of the request itself. That origin has already passed the cross-site check in app.ts (it is
 * this site or the public URL), and the browser signs the origin it really used, so a passkey
 * made on one host name never signs in on another.
 */
export interface Passkeys {
  /** Runs a request with the browser origin the passkey ceremony is bound to. */
  withOrigin<T>(origin: string | null, run: () => T): T;
  /** The service the auth routes call. */
  service: WebAuthnService;
}

export function createPasskeys(auth: Auth, appName: string): Passkeys {
  const current = new AsyncLocalStorage<string | null>();
  const services = new Map<string, WebAuthnService>();
  // Listing and removing passkeys does not depend on the host name.
  const anyHost = createWebAuthn(auth, { rpID: 'localhost', origins: ['http://localhost'] });

  const forOrigin = (): WebAuthnService => {
    const origin = current.getStore();
    if (!origin) {
      throw new AuthError('AUTH_VALIDATION_FAILED', { message: 'Passkeys need a browser.' });
    }
    let service = services.get(origin);
    if (!service) {
      service = createWebAuthn(auth, {
        rpID: new URL(origin).hostname,
        rpName: appName,
        origins: [origin],
        // A passkey stored on the device, so sign-in needs no email address.
        residentKey: 'required',
        userVerification: 'preferred',
      });
      if (services.size > 32) services.clear();
      services.set(origin, service);
    }
    return service;
  };

  const service: WebAuthnService = {
    generateRegistrationOptions: (accountId) => forOrigin().generateRegistrationOptions(accountId),
    verifyRegistration: (accountId, response, input) =>
      forOrigin().verifyRegistration(accountId, response, input),
    generateAuthenticationOptions: (input) => forOrigin().generateAuthenticationOptions(input),
    verifyAuthentication: (response, input) => forOrigin().verifyAuthentication(response, input),
    listCredentials: (accountId) => anyHost.listCredentials(accountId),
    removeCredential: (accountId, id, context) => anyHost.removeCredential(accountId, id, context),
  };

  return {
    withOrigin: (origin, run) => current.run(normalise(origin), run),
    service,
  };
}

function normalise(origin: string | null): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin;
  } catch {
    return null;
  }
}
