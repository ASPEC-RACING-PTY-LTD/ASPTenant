import { randomBytes } from 'node:crypto';
import type { MxRecord } from 'node:dns';
import { Resolver } from 'node:dns/promises';
import { createAuditLogger } from '@aspec/audit';
import { createSqlAuditStore, migrate as migrateAudit } from '@aspec/audit/sql';
import { type Auth, createAuth } from '@aspec/auth';
import { createSqlAuthStore, migrate as migrateAuth } from '@aspec/auth/sql';
import { createDatabase, type Database } from '@aspec/db';
import { createLogger, type Logger } from '@aspec/observability';
import { createOrgs, type OrgsService } from '@aspec/orgs';
import { createSqlOrgsStore, migrate as migrateOrgs } from '@aspec/orgs/sql';
import { createRbac, type Rbac } from '@aspec/rbac';
import { createSqlStore as createSqlRbacStore, migrate as migrateRbac } from '@aspec/rbac/sql';
import { createUsers, type UsersService } from '@aspec/users';
import { createSqlUsersStore, migrate as migrateUsers } from '@aspec/users/sql';
import { BackupService } from './backup/index.js';
import { Cluster } from './cluster.js';
import type { AppConfig } from './config.js';
import { loadAppConfig } from './config.js';
import { ServiceCredentials } from './credentials.js';
import { DirectoryService, migrateDirectory, PLATFORM_SCOPE } from './directory/index.js';
import { DomainConnect } from './dns/domainconnect.js';
import { DomainSetup } from './dns/index.js';
import { PstImporter } from './imports/pst.js';
import { TenantLimitsService } from './limits.js';
import { MessageBodies } from './mail/bodies.js';
import { MailService } from './mail/service.js';
import { SettingsStore } from './mail/store.js';
import { MailServers } from './mailserver/index.js';
import { IdentityKeyStore, type IdentityKeys } from './oidc/keys.js';
import { IdentityProvider } from './oidc/provider.js';
import { platformRbacDefinition } from './permissions.js';
import { SecretBox } from './secrets.js';
import { inScope, reconcileLegacyRoleAssignments, rowLevelSecurityStatus } from './tenancy.js';
import { UpdateService } from './updates.js';

/** DNS lookups used for domain verification and checks. */
export interface DnsLookup {
  /** TXT records, each as its character-string chunks. */
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<MxRecord[]>;
}

function publicDns(): DnsLookup {
  const resolver = new Resolver({ timeout: 4000, tries: 2 });
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  return {
    resolveTxt: (name) => resolver.resolveTxt(name),
    resolveMx: (name) => resolver.resolveMx(name),
  };
}

export interface Platform {
  readonly config: AppConfig;
  readonly db: Database;
  readonly logger: Logger;
  readonly auth: Auth;
  readonly users: UsersService;
  readonly orgs: OrgsService;
  readonly rbac: Rbac;
  readonly audit: ReturnType<typeof createAuditLogger>;
  readonly directory: DirectoryService;
  readonly mail: MailService;
  readonly updates: UpdateService;
  readonly mailServers: MailServers;
  readonly imports: PstImporter;
  readonly limits: TenantLimitsService;
  readonly credentials: ServiceCredentials;
  readonly backups: BackupService;
  readonly domainSetup: DomainSetup;
  readonly domainConnect: DomainConnect;
  /** Redundancy nodes sharing this database, and which one leads. */
  readonly cluster: Cluster;
  /** Where original messages are kept: the database, or an R2 or S3 bucket. */
  readonly messageBodies: MessageBodies;
  readonly secrets: SecretBox;
  /** Sign-in keys: MFA secret encryption, OIDC cookie and token signing keys. */
  readonly identity: { store: IdentityKeyStore; keys: IdentityKeys };
  /** OpenID Connect provider for registered applications. */
  readonly oidc: IdentityProvider;
  readonly dns: DnsLookup;
  /** Public origin from Settings (or PUBLIC_URL). Changing it restarts the API. */
  publicUrl: string | null;
  /** Restart after settings that are read at boot change. Disabled in tests. */
  restart: () => void;
  /** One-time code printed to the log while first-run setup is open. */
  setupCode: string | null;
  readonly startedAt: number;
}

export interface CreatePlatformOptions {
  config?: AppConfig;
  database?: Database;
  logger?: Logger;
  /** DNS used for domain verification. Defaults to public resolvers. */
  dns?: DnsLookup;
}

const DAY_MS = 86_400_000;

export function sessionLifetime(config: AppConfig): {
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
} {
  const max = Math.min(Math.max(config.sessionMaxDays, 1), 400);
  const idle = Math.min(Math.max(config.sessionIdleDays, 1), max);
  return { idleTimeoutMs: idle * DAY_MS, absoluteTimeoutMs: max * DAY_MS };
}

export async function createPlatform(options: CreatePlatformOptions = {}): Promise<Platform> {
  const config = options.config ?? loadAppConfig();
  const logger =
    options.logger ??
    createLogger({
      level: config.logLevel,
      pretty: process.env.NODE_ENV !== 'production',
      bindings: { service: 'aspectenant-api' },
    });
  const databaseUrl = config.databaseUrl.reveal();
  const db =
    options.database ??
    (await createDatabase({
      url: databaseUrl,
      ...(databaseUrl.startsWith('postgres') ? { applicationName: 'aspectenant' } : {}),
    }));

  await migrateAuth(db);
  await migrateUsers(db);
  await migrateOrgs(db);
  await migrateRbac(db);
  await migrateAudit(db);
  await migrateDirectory(db);

  const auditKey = config.auditHmacKey?.reveal();
  const audit = createAuditLogger({
    sink: createSqlAuditStore(db),
    logger,
    ...(auditKey ? { chain: { hmacKey: auditKey } } : {}),
  });

  const secrets = new SecretBox(config);
  const identityStore = new IdentityKeyStore(db, secrets);
  const identityKeys = await identityStore.load();

  const auth = createAuth({
    store: createSqlAuthStore(db),
    audit,
    logger,
    appName: config.appName,
    passwordPolicy: { minLength: 12 },
    // Stay signed in on a device in use, in the browser and the installed mail app. The cookie
    // lasts until the maximum; an unused sign-in ends after the idle period.
    session: sessionLifetime(config),
    // Time-based one-time codes (authenticator apps) with recovery codes.
    mfa: { encryptionKey: identityKeys.mfaKey, issuer: config.appName },
  });

  const rbac = createRbac({
    store: createSqlRbacStore(db),
    definition: platformRbacDefinition,
    audit,
    logger,
  });
  await rbac.init();

  const users = createUsers({
    store: createSqlUsersStore(db),
    audit,
    permissions: rbac,
    logger,
  });

  const orgs = createOrgs({
    mode: 'multi',
    store: createSqlOrgsStore(db),
    audit,
    permissions: rbac,
    logger,
    invitations: { appName: config.appName },
  });

  const platform: Platform = {
    config,
    db,
    logger,
    auth,
    users,
    orgs,
    rbac,
    audit,
    directory: undefined as unknown as DirectoryService,
    mail: undefined as unknown as MailService,
    updates: undefined as unknown as UpdateService,
    mailServers: undefined as unknown as MailServers,
    imports: undefined as unknown as PstImporter,
    limits: undefined as unknown as TenantLimitsService,
    credentials: undefined as unknown as ServiceCredentials,
    oidc: undefined as unknown as IdentityProvider,
    backups: undefined as unknown as BackupService,
    domainSetup: undefined as unknown as DomainSetup,
    domainConnect: undefined as unknown as DomainConnect,
    cluster: undefined as unknown as Cluster,
    messageBodies: undefined as unknown as MessageBodies,
    secrets,
    identity: { store: identityStore, keys: identityKeys },
    dns: options.dns ?? publicDns(),
    publicUrl: config.publicUrl ? new URL(config.publicUrl).origin : null,
    restart: () => {
      setTimeout(() => process.exit(0), 1500).unref();
    },
    setupCode: null,
    startedAt: Date.now(),
  };
  // Message storage first: the mail service hands it to its message store.
  Object.assign(platform, { messageBodies: new MessageBodies(platform) });
  Object.assign(platform, {
    directory: new DirectoryService(platform),
    mail: new MailService(platform),
    updates: new UpdateService(platform),
    mailServers: new MailServers(platform),
    limits: new TenantLimitsService(platform),
    credentials: new ServiceCredentials(platform),
    oidc: new IdentityProvider(platform),
    imports: new PstImporter(platform),
    backups: new BackupService(platform),
    domainSetup: new DomainSetup(platform),
    domainConnect: new DomainConnect(platform),
    cluster: new Cluster(platform),
  });
  // Redundancy: other nodes restart, or reload the mail listeners, when told to; the leading
  // node resumes interrupted imports. A single machine is always its own leader.
  platform.cluster.onSignal('restart', () => {
    // Spread restarts so the nodes are not all down at the same moment.
    setTimeout(() => platform.restart(), Math.floor(Math.random() * 10_000)).unref();
  });
  platform.cluster.onSignal('mail-clients', () => {
    void platform.mailServers.reconcile('cluster');
  });
  platform.cluster.onSignal('message-storage', () => platform.messageBodies.invalidate());
  platform.cluster.onLeader(() => {
    platform.imports.kick();
    void platform.messageBodies.moveNow();
  });
  await platform.cluster.start();
  await reconcileLegacyRoleAssignments(platform);
  if (db.dialect === 'postgres') {
    const rls = await rowLevelSecurityStatus(db);
    if (!rls.enforced) logger.warn({ rls }, rls.detail);
  }
  const general = await inScope(platform, PLATFORM_SCOPE, () =>
    new SettingsStore(db).get<{ publicUrl?: string }>(PLATFORM_SCOPE, 'general'),
  );
  if (general?.publicUrl) platform.publicUrl = general.publicUrl;
  const firstUser = await users.listUsers({ limit: 1 });
  if (firstUser.items.length === 0) {
    const code = randomBytes(5).toString('hex').toUpperCase();
    platform.setupCode = `${code.slice(0, 5)}-${code.slice(5)}`;
    logger.warn(
      `Setup code: ${platform.setupCode} (enter it on /setup to create the administrator)`,
    );
  }
  return platform;
}

export async function closePlatform(platform: Platform): Promise<void> {
  await platform.cluster.stop();
  platform.messageBodies.stop();
  platform.updates.stop();
  platform.mailServers.shutdown();
  platform.imports.stop();
  platform.oidc.stop();
  platform.backups.stop();
  await platform.auth.idle();
  await platform.db.close();
}
