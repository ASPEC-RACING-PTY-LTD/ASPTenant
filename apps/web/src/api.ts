import {
  type AuthenticationResponseJSON,
  browserSupportsWebAuthn,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  startAuthentication,
  startRegistration,
  WebAuthnAbortService,
} from '@simplewebauthn/browser';

export interface SetupState {
  required: boolean;
}

export interface PlatformInfo {
  name: string;
  product: string;
  version: string;
  setupRequired: boolean;
  tenantMode: string;
  capabilities: Record<string, { implemented: boolean; ownsMailboxes?: boolean; notes?: string[] }>;
  mailTransports: Array<{
    kind: string;
    direction: string;
    status: string;
    title: string;
    summary: string;
  }>;
}

export interface TenantRef {
  id: string;
  name: string;
  slug: string;
  role: string;
}

export interface SessionInfo {
  account: { id: string; email: string; emailVerified: boolean; mfaEnabled: boolean };
  user: { id: string; email: string; displayName: string | null; status: string };
  /** Organisation this session is working in. Null when the account belongs to none. */
  organisation: { id: string; name: string; slug: string; status: string } | null;
  membership: { role: string; status: string } | null;
  /** Tenant roles held in the current organisation. */
  roles: string[];
  /** Tenant permissions in the current organisation plus platform permissions. */
  permissions: string[];
  tenants: TenantRef[];
  platform: { operator: boolean; permissions: string[] };
}

export interface HealthReport {
  status: string;
  checks?: Record<string, { status: string; latencyMs?: number }>;
}

export interface DirectoryUser {
  id: string;
  email: string;
  displayName: string | null;
  status: string;
  createdAt: number;
  lastLoginAt: number | null;
  membershipStatus: string;
  orgRole: string | null;
  roles: string[];
  mailboxId?: string | null;
  mfaEnabled?: boolean;
  /** Also a member of another organisation: sign-in details need a platform operator. */
  otherOrganisations?: boolean;
}

export type TenantRole = 'tenant.admin' | 'tenant.auditor';
/** Roles an owner may give. Administrators may give only TenantRole. */
export type AnyTenantRole = 'tenant.owner' | TenantRole;

export interface DirectoryGroup {
  id: string;
  email: string | null;
  name: string;
  slug: string;
  kind: string;
  description: string | null;
  memberCount: number;
}

export interface DirectoryGroupDetail extends DirectoryGroup {
  members: Array<{
    userId: string;
    email: string | null;
    displayName: string | null;
    addedAt: number;
  }>;
}

export interface AuditEvent {
  id: string;
  time: string;
  timestamp: number;
  action: string;
  outcome: string;
  category: string;
  actor: { id: string; type?: string; ip?: string } | null;
  resource: { type: string; id?: string } | null;
}

export interface DirectoryDomain {
  id: string;
  hostname: string;
  status: string;
  primary: boolean;
  createdAt: number;
  verifiedAt: number | null;
  verification: { type: 'TXT'; name: string; value: string } | null;
}

export interface DirectoryMailbox {
  id: string;
  userId: string | null;
  primaryAddress: string;
  kind: string;
  displayName: string | null;
  aliases: string[];
}

export interface DirectoryApplication {
  id: string;
  name: string;
  clientId: string;
  redirectUris: string[];
  createdAt: number;
  /** Confidential: a server with a secret. Public: a desktop or mobile app using PKCE only. */
  clientType: 'confidential' | 'public';
  hasSecret: boolean;
  secretCreatedAt: number | null;
  requireAssignment: boolean;
  assignments: { users: string[]; groups: string[] };
  requireMfa: boolean;
}

export interface IdentityProviderInfo {
  issuer: string;
  discovery: string;
}

export interface SystemDiagnostics {
  uptimeMs: number;
  database: { ok: boolean; latencyMs: number | null; dialect: string };
  isolation?: {
    tenantId: string;
    rowLevelSecurity: { policies: boolean; enforced: boolean; detail: string };
  };
  counts: {
    users: number;
    groups: number;
    domains: number;
    mailboxes: number;
    applications: number;
    auditEvents: number;
  };
}

export interface AuthSession {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  ip: string | null;
  userAgent: string | null;
  current?: boolean;
}

export interface SecurityRole {
  key: string;
  name: string;
  description: string | null;
  scope?: 'platform' | 'organisation';
  permissions: string[];
}

/** Set by platform operators. importWorkers 0 pauses the tenant's imports. */
export interface TenantLimits {
  importWorkers: number;
}

export interface TenantSummary {
  id: string;
  name: string;
  slug: string;
  status: string;
  createdAt: number;
  members: number;
  joined: boolean;
  limits: TenantLimits;
}

export interface TenantDetail {
  id: string;
  name: string;
  slug: string;
  status: string;
  members: Array<{
    userId: string;
    email: string | null;
    displayName: string | null;
    role: string;
    status: string;
    roles: string[];
  }>;
  limits: TenantLimits;
}

const TENANT_KEY = 'aspectenant.tenant';
let selectedTenant: string | null = readStoredTenant();

function readStoredTenant(): string | null {
  try {
    return globalThis.localStorage?.getItem(TENANT_KEY) ?? null;
  } catch {
    return null;
  }
}

/** Organisation the admin UI works in. Sent with every API request. */
export function getSelectedTenant(): string | null {
  return selectedTenant;
}

export function setSelectedTenant(id: string | null): void {
  selectedTenant = id;
  try {
    if (id) globalThis.localStorage?.setItem(TENANT_KEY, id);
    else globalThis.localStorage?.removeItem(TENANT_KEY);
  } catch {
    // Storage can be unavailable (private mode). The selection still lasts for this page.
  }
}

/**
 * A URL for a plain link (downloads), which cannot carry the organisation header. The server
 * accepts the organisation as a query value instead and still checks membership.
 */
export function tenantLink(path: string): string {
  if (!selectedTenant) return path;
  const separator = path.includes('?') ? '&' : '?';
  return `${path}${separator}tenant=${encodeURIComponent(selectedTenant)}`;
}

function withTenant(headers: Headers): Headers {
  if (selectedTenant && !headers.has('x-aspectenant-tenant')) {
    headers.set('x-aspectenant-tenant', selectedTenant);
  }
  return headers;
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

async function problem(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: string; title?: string };
    return body.detail || body.title || `Request failed (${response.status})`;
  } catch {
    return `Request failed (${response.status})`;
  }
}

async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = withTenant(new Headers(init.headers));
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const response = await fetch(path, { credentials: 'include', ...init, headers });
  if (!response.ok) throw new Error(await problem(response));
  if (response.status === 204) return undefined as T;
  return readJson<T>(response);
}

export async function getPlatform(): Promise<PlatformInfo> {
  return api('/api/v1/platform');
}

export async function getSetupState(): Promise<SetupState> {
  return api('/api/v1/setup');
}

export async function completeSetup(input: {
  email: string;
  password: string;
  setupCode: string;
  displayName?: string;
  organisationName?: string;
}): Promise<void> {
  await api('/api/v1/setup', { method: 'POST', body: JSON.stringify(input) });
}

/** Password accepted; with two-step verification on, a code is still needed. */
export type LoginStep =
  | { status: 'authenticated' }
  | { status: 'mfa_required'; challengeToken: string };

export async function login(email: string, password: string): Promise<LoginStep> {
  const body = await api<{ status?: string; challengeToken?: string }>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
  if (body.status === 'mfa_required' && body.challengeToken) {
    return { status: 'mfa_required', challengeToken: body.challengeToken };
  }
  if (body.status !== 'authenticated') throw new Error('Sign-in did not complete.');
  return { status: 'authenticated' };
}

/** Second step: a code from the authenticator app, or one recovery code. */
export async function completeMfa(
  challengeToken: string,
  input: { code: string } | { recoveryCode: string },
): Promise<void> {
  const body = await api<{ status?: string }>('/auth/mfa/challenge', {
    method: 'POST',
    body: JSON.stringify({ challengeToken, ...input }),
  });
  if (body.status !== 'authenticated') throw new Error('That code was not accepted.');
}

export async function getMfaStatus(): Promise<{
  enabled: boolean;
  recoveryCodesRemaining: number;
}> {
  return api('/auth/mfa');
}

export async function beginTotp(): Promise<{ secret: string; otpauthUri: string }> {
  return api('/auth/mfa/totp/enroll', { method: 'POST', body: '{}' });
}

export async function confirmTotp(code: string): Promise<string[]> {
  const body = await api<{ recoveryCodes: string[] }>('/auth/mfa/totp/confirm', {
    method: 'POST',
    body: JSON.stringify({ code }),
  });
  return body.recoveryCodes;
}

/** Proof is the account password or a current code. */
export async function disableTotp(proof: { password: string } | { totp: string }): Promise<void> {
  await api('/auth/mfa/totp/disable', { method: 'POST', body: JSON.stringify(proof) });
}

export async function newRecoveryCodes(
  proof: { password: string } | { totp: string },
): Promise<string[]> {
  const body = await api<{ recoveryCodes: string[] }>('/auth/mfa/recovery-codes', {
    method: 'POST',
    body: JSON.stringify(proof),
  });
  return body.recoveryCodes;
}

/** An application sign-in request waiting on the person. */
export interface SignInRequest {
  application: string;
  signedInAs: string | null;
  /** A session exists but the application asked for a fresh sign-in. */
  reauthenticate: boolean;
  email: string | null;
  /** Why this account may not use the application, if it may not. */
  refusal: string | null;
}

async function interaction<T>(uid: string, action: string, method = 'GET'): Promise<T> {
  const response = await fetch(`/oidc/interaction/${encodeURIComponent(uid)}/${action}`, {
    method,
    credentials: 'include',
    ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
  });
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}

export function getSignInRequest(uid: string): Promise<SignInRequest> {
  return interaction(uid, 'details');
}

/** Completes the sign-in and returns where the browser goes next. */
export async function continueSignIn(uid: string): Promise<string> {
  return (await interaction<{ redirectTo: string }>(uid, 'continue', 'POST')).redirectTo;
}

export async function cancelSignIn(uid: string): Promise<string> {
  return (await interaction<{ redirectTo: string }>(uid, 'abort', 'POST')).redirectTo;
}

export async function logout(): Promise<void> {
  await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
}

export async function getSession(): Promise<SessionInfo | null> {
  const response = await fetch('/api/v1/session', {
    credentials: 'include',
    headers: withTenant(new Headers()),
  });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(await problem(response));
  return readJson(response);
}

export async function getReadiness(): Promise<HealthReport> {
  return readJson(await fetch('/readyz', { credentials: 'include' }));
}

export async function listUsers(): Promise<DirectoryUser[]> {
  const body = await api<{ items: DirectoryUser[] }>('/api/v1/users');
  return body.items;
}

export async function createUser(input: {
  email: string;
  password: string;
  displayName?: string;
  role: TenantRole | null;
}): Promise<{ mailboxId: string | null }> {
  return api('/api/v1/users', { method: 'POST', body: JSON.stringify(input) });
}

export async function setUserRole(id: string, role: AnyTenantRole | null): Promise<void> {
  await api(`/api/v1/users/${id}/role`, { method: 'PUT', body: JSON.stringify({ role }) });
}

export async function removeUser(id: string): Promise<void> {
  await api(`/api/v1/users/${id}`, { method: 'DELETE' });
}

export async function updateUser(
  id: string,
  patch: { displayName?: string | null; email?: string },
): Promise<void> {
  await api(`/api/v1/users/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export async function setUserPassword(id: string, password: string): Promise<void> {
  await api(`/api/v1/users/${id}/password`, {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export async function resetUserTwoStep(id: string): Promise<void> {
  await api(`/api/v1/users/${id}/mfa/reset`, { method: 'POST' });
}

export async function listUserSessions(id: string): Promise<AuthSession[]> {
  const body = await api<{ items: AuthSession[] }>(`/api/v1/users/${id}/sessions`);
  return body.items;
}

export async function revokeUserSession(userId: string, sessionId: string): Promise<void> {
  await api(`/api/v1/users/${userId}/sessions/${sessionId}`, { method: 'DELETE' });
}

export async function suspendUser(id: string, reason: string): Promise<void> {
  await api(`/api/v1/users/${id}/suspend`, { method: 'POST', body: JSON.stringify({ reason }) });
}

export async function reinstateUser(id: string): Promise<void> {
  await api(`/api/v1/users/${id}/reinstate`, { method: 'POST' });
}

export async function listGroups(): Promise<DirectoryGroup[]> {
  const body = await api<{ items: DirectoryGroup[] }>('/api/v1/groups');
  return body.items;
}

export async function getGroup(id: string): Promise<DirectoryGroupDetail> {
  return api(`/api/v1/groups/${id}`);
}

export async function createGroup(input: {
  email?: string;
  name: string;
  kind: 'security' | 'distribution';
  description?: string;
}): Promise<void> {
  await api('/api/v1/groups', { method: 'POST', body: JSON.stringify(input) });
}

export async function updateGroup(
  id: string,
  patch: {
    name?: string;
    kind?: 'security' | 'distribution';
    email?: string | null;
    description?: string | null;
  },
): Promise<void> {
  await api(`/api/v1/groups/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export async function deleteGroup(id: string): Promise<void> {
  await api(`/api/v1/groups/${id}`, { method: 'DELETE' });
}

export async function addGroupMember(groupId: string, userId: string): Promise<void> {
  await api(`/api/v1/groups/${groupId}/members`, {
    method: 'POST',
    body: JSON.stringify({ userId }),
  });
}

export async function removeGroupMember(groupId: string, userId: string): Promise<void> {
  await api(`/api/v1/groups/${groupId}/members/${userId}`, { method: 'DELETE' });
}

export async function listAudit(query: {
  actionPrefix?: string;
  category?: string;
  limit?: number;
}): Promise<AuditEvent[]> {
  const params = new URLSearchParams();
  if (query.actionPrefix) params.set('actionPrefix', query.actionPrefix);
  if (query.category) params.set('category', query.category);
  if (query.limit) params.set('limit', String(query.limit));
  const suffix = params.size > 0 ? `?${params.toString()}` : '';
  const body = await api<{ items: AuditEvent[] }>(`/api/v1/audit${suffix}`);
  return body.items;
}

export async function getSettings(): Promise<{
  organisation: { id: string; name: string; slug: string; status: string };
  tenantMode: string;
  publicUrl: string | null;
}> {
  return api('/api/v1/settings');
}

export async function updateSettings(
  name: string,
  publicUrl: string | null,
): Promise<{ restarting: boolean; publicUrl: string | null }> {
  return api('/api/v1/settings', { method: 'PATCH', body: JSON.stringify({ name, publicUrl }) });
}

export async function listAuthSessions(): Promise<AuthSession[]> {
  const body = await api<{ sessions: AuthSession[] }>('/auth/sessions');
  return body.sessions;
}

export async function revokeAuthSession(id: string): Promise<void> {
  await api(`/auth/sessions/${id}`, { method: 'DELETE' });
}

export async function revokeOtherAuthSessions(): Promise<void> {
  await api('/auth/sessions', { method: 'DELETE' });
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  await api('/auth/password/change', {
    method: 'POST',
    body: JSON.stringify({ currentPassword, newPassword }),
  });
}

/** A passkey saved for the signed-in account. */
export interface Passkey {
  id: string;
  name: string | null;
  deviceType: 'singleDevice' | 'multiDevice';
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
}

/** True when this browser (or installed app) can use passkeys at all. */
export function passkeysSupported(): boolean {
  return browserSupportsWebAuthn();
}

/** Passkey ended by the person (closed the prompt) rather than failing. */
function passkeyCancelled(err: unknown): boolean {
  return err instanceof Error && (err.name === 'NotAllowedError' || err.name === 'AbortError');
}

/**
 * Sign in with a passkey. With `autofill`, the browser offers saved passkeys in the email
 * field's suggestions and this resolves when one is picked. Resolves null if the person
 * closed the prompt.
 */
export async function loginWithPasskey(autofill = false): Promise<LoginStep | null> {
  const optionsJSON = await api<PublicKeyCredentialRequestOptionsJSON>(
    '/auth/webauthn/login/options',
    { method: 'POST', body: '{}' },
  );
  let response: AuthenticationResponseJSON;
  try {
    response = await startAuthentication({ optionsJSON, useBrowserAutofill: autofill });
  } catch (err) {
    if (passkeyCancelled(err)) return null;
    throw err;
  }
  const body = await api<{ status?: string; challengeToken?: string }>(
    '/auth/webauthn/login/verify',
    { method: 'POST', body: JSON.stringify({ response }) },
  ).catch((err: unknown) => {
    throw new Error(
      err instanceof Error && /not found/i.test(err.message)
        ? 'That passkey is not registered here any more. Sign in with your password.'
        : err instanceof Error
          ? err.message
          : 'Passkey sign-in failed.',
    );
  });
  if (body.status === 'mfa_required' && body.challengeToken) {
    return { status: 'mfa_required', challengeToken: body.challengeToken };
  }
  if (body.status !== 'authenticated') throw new Error('Sign-in did not complete.');
  return { status: 'authenticated' };
}

/** Stops a waiting autofill passkey request, for example when leaving the page. */
export function cancelPasskeyRequest(): void {
  WebAuthnAbortService.cancelCeremony();
}

export async function listPasskeys(): Promise<Passkey[]> {
  const body = await api<{ credentials: Passkey[] }>('/auth/webauthn/credentials');
  return body.credentials;
}

/** Creates a passkey on this device. Resolves null if the person closed the prompt. */
export async function addPasskey(name: string): Promise<Passkey | null> {
  const optionsJSON = await api<PublicKeyCredentialCreationOptionsJSON>(
    '/auth/webauthn/register/options',
    { method: 'POST', body: '{}' },
  );
  let response: RegistrationResponseJSON;
  try {
    response = await startRegistration({ optionsJSON });
  } catch (err) {
    if (passkeyCancelled(err)) return null;
    if (err instanceof Error && err.name === 'InvalidStateError') {
      throw new Error('This device already has a passkey for your account.');
    }
    throw err;
  }
  const body = await api<{ credential: Passkey }>('/auth/webauthn/register/verify', {
    method: 'POST',
    body: JSON.stringify({ response, ...(name.trim() ? { name: name.trim() } : {}) }),
  });
  return body.credential;
}

export async function removePasskey(id: string): Promise<void> {
  await api(`/auth/webauthn/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function listRoles(): Promise<SecurityRole[]> {
  const body = await api<{ items: SecurityRole[] }>('/api/v1/security/roles');
  return body.items;
}

export async function listDomains(): Promise<{
  items: DirectoryDomain[];
  canOverride: boolean;
}> {
  return api('/api/v1/domains');
}

export async function createDomain(hostname: string): Promise<void> {
  await api('/api/v1/domains', { method: 'POST', body: JSON.stringify({ hostname }) });
}

export async function verifyDomain(id: string): Promise<void> {
  await api(`/api/v1/domains/${id}/verify`, { method: 'POST' });
}

export async function confirmDomain(id: string): Promise<void> {
  await api(`/api/v1/domains/${id}/confirm`, { method: 'POST' });
}

export async function setPrimaryDomain(id: string): Promise<void> {
  await api(`/api/v1/domains/${id}/primary`, { method: 'POST' });
}

export async function deleteDomain(id: string): Promise<void> {
  await api(`/api/v1/domains/${id}`, { method: 'DELETE' });
}

export async function listMailboxes(): Promise<DirectoryMailbox[]> {
  const body = await api<{ items: DirectoryMailbox[] }>('/api/v1/mailboxes');
  return body.items;
}

export async function createMailbox(input: {
  kind: 'user' | 'shared';
  primaryAddress: string;
  userId?: string;
  displayName?: string;
}): Promise<void> {
  await api('/api/v1/mailboxes', { method: 'POST', body: JSON.stringify(input) });
}

export async function updateMailbox(
  id: string,
  patch: { displayName?: string | null; primaryAddress?: string },
): Promise<void> {
  await api(`/api/v1/mailboxes/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export async function deleteMailbox(id: string): Promise<void> {
  await api(`/api/v1/mailboxes/${id}`, { method: 'DELETE' });
}

export async function addMailboxAlias(id: string, alias: string): Promise<void> {
  await api(`/api/v1/mailboxes/${id}/aliases`, { method: 'POST', body: JSON.stringify({ alias }) });
}

export async function removeMailboxAlias(id: string, alias: string): Promise<void> {
  await api(`/api/v1/mailboxes/${id}/aliases/${encodeURIComponent(alias)}`, { method: 'DELETE' });
}

export async function listApplications(): Promise<{
  items: DirectoryApplication[];
  identityProvider: IdentityProviderInfo | null;
}> {
  return api('/api/v1/applications');
}

/** Returns the application; a confidential one comes with its secret, shown only now. */
export async function createApplication(input: {
  name: string;
  redirectUris: string[];
  clientType: 'confidential' | 'public';
}): Promise<DirectoryApplication & { clientSecret?: string }> {
  return api('/api/v1/applications', { method: 'POST', body: JSON.stringify(input) });
}

export async function updateApplication(
  id: string,
  patch: Partial<
    Pick<
      DirectoryApplication,
      'name' | 'redirectUris' | 'clientType' | 'requireAssignment' | 'assignments' | 'requireMfa'
    >
  >,
): Promise<DirectoryApplication> {
  return api(`/api/v1/applications/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export async function rotateApplicationSecret(id: string): Promise<string> {
  const body = await api<{ clientSecret: string }>(`/api/v1/applications/${id}/secret`, {
    method: 'POST',
  });
  return body.clientSecret;
}

export interface SigningKeyInfo {
  kid: string;
  createdAt: number;
  active: boolean;
}

export async function listSigningKeys(): Promise<SigningKeyInfo[]> {
  return (await api<{ items: SigningKeyInfo[] }>('/api/v1/identity/keys')).items;
}

export async function rotateSigningKey(): Promise<SigningKeyInfo[]> {
  return (
    await api<{ items: SigningKeyInfo[] }>('/api/v1/identity/keys/rotate', { method: 'POST' })
  ).items;
}

export async function deleteApplication(id: string): Promise<void> {
  await api(`/api/v1/applications/${id}`, { method: 'DELETE' });
}

export async function getSystem(): Promise<SystemDiagnostics> {
  return api('/api/v1/system');
}

export async function listTenants(): Promise<TenantSummary[]> {
  const body = await api<{ items: TenantSummary[] }>('/api/v1/tenants');
  return body.items;
}

export async function getTenant(id: string): Promise<TenantDetail> {
  return api(`/api/v1/tenants/${id}`);
}

export interface AccountInput {
  email: string;
  password?: string;
  displayName?: string;
}

export async function createTenant(input: {
  name: string;
  slug?: string;
  owner?: AccountInput;
}): Promise<TenantSummary> {
  return api('/api/v1/tenants', { method: 'POST', body: JSON.stringify(input) });
}

export async function addTenantMember(
  tenantId: string,
  input: AccountInput & { role: TenantRole | null },
): Promise<void> {
  await api(`/api/v1/tenants/${tenantId}/members`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function setTenantLimits(id: string, limits: TenantLimits): Promise<TenantLimits> {
  return api(`/api/v1/tenants/${id}/limits`, { method: 'PUT', body: JSON.stringify(limits) });
}

export async function archiveTenant(id: string): Promise<void> {
  await api(`/api/v1/tenants/${id}/archive`, { method: 'POST' });
}

export async function restoreTenant(id: string): Promise<void> {
  await api(`/api/v1/tenants/${id}/restore`, { method: 'POST' });
}

export interface MailAddress {
  address: string;
  name: string | null;
}

export interface MailFolderInfo {
  name: string;
  specialUse: string | null;
  total: number;
  unread: number;
}

export interface MyMailbox extends DirectoryMailbox {
  folders: MailFolderInfo[];
  /** Opened through platform operator access rather than membership. Every use is audited. */
  operator: boolean;
}

export interface MessageSummary {
  id: string;
  mailboxId: string;
  folder: string;
  messageId: string | null;
  subject: string;
  from: MailAddress;
  to: MailAddress[];
  cc: MailAddress[];
  sentAt: number | null;
  receivedAt: number;
  sizeBytes: number;
  seen: boolean;
  flagged: boolean;
  answered: boolean;
  draft: boolean;
  hasAttachments: boolean;
  snippet: string;
}

export interface MessageDetail extends MessageSummary {
  replyTo: MailAddress[];
  /** Only drafts keep their Bcc line. */
  bcc: MailAddress[];
  references: string[];
  text: string;
  html: string | null;
  attachments: Array<{ index: number; filename: string; contentType: string; size: number }>;
}

export interface SendInput {
  mailboxId: string;
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: Array<{ filename: string; contentType?: string; contentBase64: string }>;
  /** The saved draft this message replaces. */
  draftId?: string;
}

export interface AutoReply {
  enabled: boolean;
  startsAt: number | null;
  endsAt: number | null;
  subject: string;
  internalMessage: string;
  external: boolean;
  externalMessage: string;
}

export interface MailPreferences {
  signature: string;
  signatureOnReplies: boolean;
  readingPane: 'right' | 'bottom' | 'off';
  markReadOnOpen: boolean;
  groupByDate: boolean;
  autoReply: AutoReply;
}

export interface Person {
  name: string;
  address: string;
  kind: 'user' | 'shared' | 'group';
}

export type BatchAction = 'read' | 'unread' | 'flag' | 'unflag' | 'move' | 'delete';

export interface MailSettings {
  /** The viewer is a platform operator and may lend another organisation's setup. */
  canShare: boolean;
  outbound: {
    kind: 'none' | 'cloudflare' | 'smtp' | 'shared';
    shared: {
      tenantId: string;
      name: string | null;
      kind: 'cloudflare' | 'smtp' | null;
      problem: string | null;
    } | null;
    cloudflare: { hasToken: boolean };
    smtp: {
      host: string;
      port: number;
      security: 'tls' | 'starttls' | 'none';
      username: string | null;
      hasPassword: boolean;
    };
  };
  ingest: { configured: boolean; url: string };
  workerScript: string;
}

export interface DomainDns {
  verification: { name: string; value: string; found: boolean };
  mx: Array<{ exchange: string; priority: number }>;
  mxOnCloudflare: boolean;
  spf: string | null;
  spfIncludesCloudflare: boolean;
  dmarc: string | null;
}

export interface UpdateStatus {
  current: string;
  repository: string;
  autoUpdate: boolean;
  latest: { version: string; url: string; publishedAt: string | null; notes: string } | null;
  checkedAt: number | null;
  lastError: string | null;
  updateAvailable: boolean;
  updater: {
    available: boolean;
    pending: boolean;
    state: string | null;
    finishedAt: number | null;
    log: string | null;
  };
}

export async function myMailboxes(): Promise<MyMailbox[]> {
  return (await api<{ items: MyMailbox[] }>('/api/v1/mail/me')).items;
}

export async function listMessages(
  mailboxId: string,
  folder: string,
  search?: string,
  options: { filter?: 'unread' | 'flagged'; before?: number; limit?: number } = {},
): Promise<MessageSummary[]> {
  const params = new URLSearchParams({ folder });
  if (search) params.set('search', search);
  if (options.filter) params.set('filter', options.filter);
  if (options.before !== undefined) params.set('before', String(options.before));
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  return (
    await api<{ items: MessageSummary[] }>(`/api/v1/mail/mailboxes/${mailboxId}/messages?${params}`)
  ).items;
}

export async function getMessage(id: string, markRead = true): Promise<MessageDetail> {
  return api(`/api/v1/mail/messages/${id}${markRead ? '' : '?markRead=0'}`);
}

export async function batchMessages(
  ids: string[],
  action: BatchAction,
  folder?: string,
): Promise<number> {
  const body = await api<{ changed: number }>('/api/v1/mail/messages/batch', {
    method: 'POST',
    body: JSON.stringify({ ids, action, ...(folder ? { folder } : {}) }),
  });
  return body.changed;
}

export async function saveDraft(input: SendInput): Promise<MessageSummary> {
  return api('/api/v1/mail/drafts', { method: 'PUT', body: JSON.stringify(input) });
}

export async function createFolder(mailboxId: string, name: string): Promise<void> {
  await api(`/api/v1/mail/mailboxes/${mailboxId}/folders`, {
    method: 'POST',
    body: JSON.stringify({ name }),
  });
}

export async function renameFolder(mailboxId: string, from: string, to: string): Promise<void> {
  await api(`/api/v1/mail/mailboxes/${mailboxId}/folders`, {
    method: 'PATCH',
    body: JSON.stringify({ from, to }),
  });
}

export async function deleteFolder(mailboxId: string, name: string): Promise<void> {
  await api(`/api/v1/mail/mailboxes/${mailboxId}/folders?name=${encodeURIComponent(name)}`, {
    method: 'DELETE',
  });
}

export async function searchPeople(query: string): Promise<Person[]> {
  return (await api<{ items: Person[] }>(`/api/v1/mail/people?q=${encodeURIComponent(query)}`))
    .items;
}

export async function getMailPreferences(): Promise<MailPreferences> {
  return api('/api/v1/mail/preferences');
}

export async function saveMailPreferences(
  patch: Partial<Omit<MailPreferences, 'autoReply'>> & { autoReply?: Partial<AutoReply> },
): Promise<MailPreferences> {
  return api('/api/v1/mail/preferences', { method: 'PUT', body: JSON.stringify(patch) });
}

export async function updateMessage(
  id: string,
  patch: { seen?: boolean; flagged?: boolean; folder?: string },
): Promise<void> {
  await api(`/api/v1/mail/messages/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export async function deleteMessage(id: string): Promise<void> {
  await api(`/api/v1/mail/messages/${id}`, { method: 'DELETE' });
}

export async function emptyFolder(mailboxId: string, folder: string): Promise<void> {
  await api(`/api/v1/mail/mailboxes/${mailboxId}/empty?folder=${folder}`, { method: 'POST' });
}

export async function sendMessage(input: SendInput): Promise<void> {
  await api('/api/v1/mail/send', { method: 'POST', body: JSON.stringify(input) });
}

export async function getMailSettings(): Promise<MailSettings> {
  return api('/api/v1/mail/settings');
}

export async function saveMailSettings(input: {
  kind: string;
  sharedFrom?: string;
  cloudflareToken?: string;
  clearCloudflareToken?: boolean;
  clearSmtpPassword?: boolean;
  smtp?: {
    host: string;
    port: number;
    security: string;
    username?: string | null;
    password?: string;
  };
}): Promise<MailSettings> {
  return api('/api/v1/mail/settings', { method: 'PUT', body: JSON.stringify(input) });
}

export async function testMailSettings(to?: string): Promise<{ detail: string }> {
  return api('/api/v1/mail/settings/test', {
    method: 'POST',
    body: JSON.stringify(to ? { to } : {}),
  });
}

/** Turns inbound delivery off until a new ingest token is made. */
export async function revokeIngestToken(): Promise<void> {
  await api('/api/v1/mail/settings/ingest-token', { method: 'DELETE' });
}

export async function rotateIngestToken(): Promise<string> {
  return (await api<{ token: string }>('/api/v1/mail/settings/ingest-token', { method: 'POST' }))
    .token;
}

export async function listMailboxMembers(
  id: string,
): Promise<Array<{ userId: string; email: string | null; displayName: string | null }>> {
  return (
    await api<{
      items: Array<{ userId: string; email: string | null; displayName: string | null }>;
    }>(`/api/v1/mail/admin/mailboxes/${id}/members`)
  ).items;
}

export async function addMailboxMember(id: string, userId: string): Promise<void> {
  await api(`/api/v1/mail/admin/mailboxes/${id}/members`, {
    method: 'POST',
    body: JSON.stringify({ userId }),
  });
}

export async function removeMailboxMember(id: string, userId: string): Promise<void> {
  await api(`/api/v1/mail/admin/mailboxes/${id}/members/${userId}`, { method: 'DELETE' });
}

export async function getDomainDns(id: string): Promise<DomainDns> {
  return api(`/api/v1/domains/${id}/dns`);
}

export async function getUpdates(): Promise<UpdateStatus> {
  return api('/api/v1/updates');
}

export async function checkUpdates(): Promise<UpdateStatus> {
  return api('/api/v1/updates/check', { method: 'POST' });
}

export async function applyUpdate(): Promise<UpdateStatus> {
  return api('/api/v1/updates/apply', { method: 'POST' });
}

export async function setAutoUpdate(autoUpdate: boolean): Promise<UpdateStatus> {
  return api('/api/v1/updates/settings', { method: 'PUT', body: JSON.stringify({ autoUpdate }) });
}

export interface MailClientSettings {
  enabled: boolean;
  hostname: string;
  certMode: 'acme' | 'manual';
  acmeEmail: string | null;
  hasDnsToken: boolean;
  hasCertificate: boolean;
  certExpiresAt: number | null;
  lastError: string | null;
  running: boolean;
  problem: string | null;
  certificateSource: 'panel' | 'data-volume' | null;
  cloudflareConnected: boolean;
  listeners: Array<{
    name: string;
    protocol: string;
    port: number;
    state: 'stopped' | 'listening' | 'failed';
    accepting: boolean;
    error: string | null;
    code: string | null;
  }>;
  ports: { imaps: number; smtps: number; submission: number };
}

export async function getMailClients(): Promise<MailClientSettings> {
  return api('/api/v1/mail/clients');
}

export async function saveMailClients(input: {
  enabled: boolean;
  hostname: string;
  certMode: 'acme' | 'manual';
  acmeEmail?: string | null;
  cloudflareDnsToken?: string;
  clearCloudflareDnsToken?: boolean;
  certPem?: string;
  keyPem?: string;
}): Promise<MailClientSettings> {
  return api('/api/v1/mail/clients', { method: 'PUT', body: JSON.stringify(input) });
}

export async function issueMailCertificate(): Promise<MailClientSettings> {
  return api('/api/v1/mail/clients/certificate', { method: 'POST' });
}

export interface JobInfo<D = Record<string, unknown>, P = Record<string, unknown>> {
  id: string;
  kind: string;
  status: string;
  title: string;
  data: D;
  progress: P;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
}

export type ImportJob = JobInfo<
  { mailboxId: string; filename: string; size: number; received: number },
  {
    total: number;
    processed: number;
    imported: number;
    skipped: number;
    failed: number;
    folder: string | null;
  }
>;

export interface ImportList {
  items: ImportJob[];
  /** This organisation's import worker limit and how many imports are running now. */
  workers: { limit: number; running: number };
}

export async function listImports(): Promise<ImportList> {
  return api('/api/v1/imports');
}

export async function createImport(input: {
  mailboxId: string;
  filename: string;
  size: number;
}): Promise<ImportJob> {
  return api('/api/v1/imports', { method: 'POST', body: JSON.stringify(input) });
}

export async function uploadImportChunk(
  id: string,
  offset: number,
  chunk: Blob | ArrayBuffer,
): Promise<ImportJob> {
  return api(`/api/v1/imports/${id}/chunk?offset=${offset}`, {
    method: 'PUT',
    body: chunk,
    headers: { 'content-type': 'application/octet-stream' },
  });
}

export async function retryImport(id: string): Promise<void> {
  await api(`/api/v1/imports/${id}/retry`, { method: 'POST' });
}

export async function deleteImport(id: string): Promise<void> {
  await api(`/api/v1/imports/${id}`, { method: 'DELETE' });
}

export interface BackupSettings {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  forcePathStyle: boolean;
  intervalHours: number;
  retentionCount: number;
  hasSecret: boolean;
  hasPassphrase: boolean;
  lastSuccessAt: number | null;
  nextRunAt: number | null;
}

export type BackupJob = JobInfo<
  { key: string | null; trigger: string },
  { tables: number; rows: number; bytes: number }
>;

export async function getBackups(): Promise<{ settings: BackupSettings; history: BackupJob[] }> {
  return api('/api/v1/backups');
}

export async function saveBackupSettings(
  input: Omit<BackupSettings, 'hasSecret' | 'hasPassphrase' | 'lastSuccessAt' | 'nextRunAt'> & {
    secretAccessKey?: string;
    passphrase?: string;
  },
): Promise<BackupSettings> {
  return api('/api/v1/backups/settings', { method: 'PUT', body: JSON.stringify(input) });
}

export async function testBackups(): Promise<{ detail: string }> {
  return api('/api/v1/backups/test', { method: 'POST' });
}

export async function runBackup(): Promise<BackupJob> {
  return api('/api/v1/backups/run', { method: 'POST' });
}

export async function listRemoteBackups(): Promise<
  Array<{ key: string; size: number; modifiedAt: number }>
> {
  return (
    await api<{ items: Array<{ key: string; size: number; modifiedAt: number }> }>(
      '/api/v1/backups/remote',
    )
  ).items;
}

export async function restoreBackup(key: string): Promise<{ tables: number; rows: number }> {
  return api('/api/v1/backups/restore', {
    method: 'POST',
    body: JSON.stringify({ key, confirm: 'RESTORE' }),
  });
}

export async function setupRestore(input: {
  setupCode: string;
  passphrase: string;
  key?: string;
  s3: {
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle: boolean;
  };
}): Promise<{ key: string; tables: number; rows: number }> {
  return api('/api/v1/setup/restore', { method: 'POST', body: JSON.stringify(input) });
}

export interface RequiredRecord {
  key: string;
  purpose: string;
  type: string;
  name: string;
  content: string;
  priority?: number;
  status: 'ok' | 'missing' | 'different';
  found: string[];
  automatic: boolean;
}

export interface DomainSetup {
  domain: DirectoryDomain;
  provider: { id: string; name: string; nameservers: string[] };
  cloudflare: { connected: boolean; zone: boolean };
  verification: { name: string; value: string; found: boolean };
  records: RequiredRecord[];
  manualSteps: string[];
}

export async function getDomainSetup(id: string): Promise<DomainSetup> {
  return api(`/api/v1/domains/${id}/setup`);
}

export interface CloudflareStatus {
  connected: boolean;
  connectedAt: number | null;
  zones: string[] | null;
  problem: string | null;
  /** Set when the token is another organisation's, lent by the platform operator. */
  sharedFrom: { id: string; name: string | null } | null;
  /** The viewer is a platform operator and may lend another organisation's token. */
  canShare?: boolean;
}

/** Organisations whose own credentials the platform operator can lend to this one. */
export interface SharedSource {
  id: string;
  name: string;
  sending: 'cloudflare' | 'smtp' | null;
  cloudflare: boolean;
}

export async function listSharedSources(): Promise<SharedSource[]> {
  return (await api<{ items: SharedSource[] }>('/api/v1/integrations/shared-sources')).items;
}

/** Uses another organisation's Cloudflare token for this organisation's DNS setup. */
export async function shareCloudflare(from: string): Promise<CloudflareStatus> {
  return api('/api/v1/integrations/cloudflare/shared', {
    method: 'PUT',
    body: JSON.stringify({ from }),
  });
}

/** Cloudflare connection of this organisation. With check, the saved token is tested. */
export async function getCloudflareStatus(check = false): Promise<CloudflareStatus> {
  return api(`/api/v1/integrations/cloudflare${check ? '?check=1' : ''}`);
}

/** Connects Cloudflare, or replaces the saved token. */
export async function connectCloudflare(token: string): Promise<CloudflareStatus> {
  return api('/api/v1/integrations/cloudflare', { method: 'PUT', body: JSON.stringify({ token }) });
}

export async function disconnectCloudflare(): Promise<void> {
  await api('/api/v1/integrations/cloudflare', { method: 'DELETE' });
}

export async function verifyDomainWithCloudflare(id: string): Promise<void> {
  await api(`/api/v1/domains/${id}/verify/cloudflare`, { method: 'POST' });
}

export async function applyDomainRecords(
  id: string,
): Promise<{ created: string[]; skipped: string[] }> {
  return api(`/api/v1/domains/${id}/records/apply`, { method: 'POST' });
}

export interface DomainConnectSettings {
  configured: boolean;
  providerId: string;
  serviceId: string;
  keyId: string;
  publicKey: string | null;
  publicKeyTxt: string | null;
}

export async function getDomainConnect(): Promise<DomainConnectSettings> {
  return api('/api/v1/integrations/domain-connect');
}

export async function saveDomainConnect(input: {
  providerId: string;
  serviceId: string;
  keyId: string;
  privateKey?: string;
  generateKey?: boolean;
  removeKey?: boolean;
}): Promise<DomainConnectSettings> {
  return api('/api/v1/integrations/domain-connect', { method: 'PUT', body: JSON.stringify(input) });
}

export async function startDomainConnect(
  id: string,
): Promise<
  | { supported: true; providerName: string; applyUrl: string }
  | { supported: false; providerName: string | null; reason: string }
> {
  return api(`/api/v1/domains/${id}/domain-connect`, { method: 'POST' });
}

/** What a service credential may do with one mailbox. */
export interface MailboxGrant {
  mailboxId: string;
  read: boolean;
  write: boolean;
  send: boolean;
}

export interface ServiceCredential {
  id: string;
  kind: 'service' | 'mailbox';
  name: string;
  username: string;
  grants: MailboxGrant[];
  allowedIps: string[];
  enabled: boolean;
  expiresAt: number | null;
  lastUsedAt: number | null;
  lastUsedIp: string | null;
  createdAt: number;
}

export async function listCredentials(): Promise<ServiceCredential[]> {
  return (await api<{ items: ServiceCredential[] }>('/api/v1/mail/credentials')).items;
}

export async function createCredential(input: {
  kind: 'service' | 'mailbox';
  name?: string;
  mailboxId?: string;
  grants?: MailboxGrant[];
  allowedIps?: string[];
  expiresAt?: number | null;
  password?: string;
}): Promise<{ credential: ServiceCredential; password: string }> {
  return api('/api/v1/mail/credentials', { method: 'POST', body: JSON.stringify(input) });
}

export async function updateCredential(
  id: string,
  patch: {
    name?: string;
    grants?: MailboxGrant[];
    allowedIps?: string[];
    enabled?: boolean;
    expiresAt?: number | null;
  },
): Promise<ServiceCredential> {
  return api(`/api/v1/mail/credentials/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
}

export async function rotateCredential(id: string, password?: string): Promise<string> {
  const body = await api<{ password: string }>(`/api/v1/mail/credentials/${id}/rotate`, {
    method: 'POST',
    body: JSON.stringify(password ? { password } : {}),
  });
  return body.password;
}

export async function deleteCredential(id: string): Promise<void> {
  await api(`/api/v1/mail/credentials/${id}`, { method: 'DELETE' });
}

export interface ClusterNode {
  id: string;
  address: string | null;
  preferred: boolean;
  version: string;
  startedAt: number;
  lastSeen: number;
  online: boolean;
  leader: boolean;
  self: boolean;
}

export interface ClusterStatus {
  enabled: boolean;
  settings: {
    dnsFailover: boolean;
    lastFailover: { at: number; node: string; ok: boolean; detail: string } | null;
  };
  self: string;
  leader: string | null;
  term: number;
  nodes: ClusterNode[];
}

/** Redundancy nodes of this installation (platform operators). */
export async function getCluster(): Promise<ClusterStatus> {
  return api('/api/v1/cluster');
}

export async function saveClusterSettings(input: { dnsFailover: boolean }): Promise<ClusterStatus> {
  return api('/api/v1/cluster/settings', { method: 'PUT', body: JSON.stringify(input) });
}

export async function forgetClusterNode(id: string): Promise<ClusterStatus> {
  return api(`/api/v1/cluster/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export interface MessageStorage {
  kind: 'database' | 's3';
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  accessKeyId: string;
  hasSecret: boolean;
  forcePathStyle: boolean;
  lastError: string | null;
  inDatabase: { messages: number; bytes: number };
  inBucket: { messages: number; bytes: number };
}

export type MessageStorageInput = Omit<
  MessageStorage,
  'hasSecret' | 'lastError' | 'inDatabase' | 'inBucket'
> & { secretAccessKey?: string };

/** Where original messages are kept: the database or an R2 / S3 bucket (platform operators). */
export async function getMessageStorage(): Promise<MessageStorage> {
  return api('/api/v1/message-storage');
}

export async function saveMessageStorage(input: MessageStorageInput): Promise<MessageStorage> {
  return api('/api/v1/message-storage', { method: 'PUT', body: JSON.stringify(input) });
}

export async function testMessageStorage(input: MessageStorageInput): Promise<void> {
  await api('/api/v1/message-storage/test', { method: 'POST', body: JSON.stringify(input) });
}
