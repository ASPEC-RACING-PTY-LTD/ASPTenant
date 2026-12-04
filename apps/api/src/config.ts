import { type DefineConfigOptions, defineConfig, env, type InferConfig } from '@aspec/config';

export const configShape = {
  databaseUrl: env
    .string('DATABASE_URL')
    .secret()
    .description('PostgreSQL URL for the control plane.')
    .example('postgres://aspec:aspec@127.0.0.1:5432/aspec'),
  publicUrl: env
    .url('PUBLIC_URL', { protocols: ['http', 'https'] })
    .optional()
    .description('Optional. Public origin of the admin UI; normally set on the Settings page.'),
  appName: env
    .string('APP_NAME')
    .default('ASPECTenant')
    .description('Product name shown in the UI and audit actor metadata.'),
  logLevel: env
    .enum('LOG_LEVEL', ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const)
    .default('info'),
  listenHost: env.string('LISTEN_HOST').default('0.0.0.0'),
  listenPort: env.port('LISTEN_PORT').default(3000),
  trustedProxies: env
    .string('TRUSTED_PROXIES')
    .optional()
    .description('Comma-separated CIDRs or presets trusted for forwarded client IPs.'),
  auditHmacKey: env
    .string('AUDIT_HMAC_KEY', { min: 32 })
    .optional()
    .secret()
    .description('Optional HMAC key for the audit hash chain.'),
  appVersion: env
    .string('APP_VERSION')
    .default('dev')
    .description('Release version baked into published images.'),
  updateRepo: env
    .string('UPDATE_REPO')
    .default('ASPEC-RACING-PTY-LTD/ASPTenant')
    .description('GitHub repository checked for new releases.'),
  updatesDir: env
    .string('UPDATES_DIR')
    .default('/updates')
    .description('Directory shared with the updater sidecar.'),
  mailPublicPorts: env
    .string('MAIL_PUBLIC_PORTS')
    .default('993,465,587')
    .description('Host ports for IMAPS, SMTPS and submission, as shown to users.'),
  mailListenHost: env
    .string('MAIL_LISTEN_HOST')
    .default('0.0.0.0')
    .description('Address the IMAP and SMTP listeners bind inside the container.'),
  mailListenPorts: env
    .string('MAIL_LISTEN_PORTS')
    .default('1993,1465,1587')
    .description('Container ports for IMAPS, SMTPS and submission.'),
  dataDir: env
    .string('DATA_DIR')
    .default('/data')
    .description('Writable directory for uploads and backup staging.'),
  secretKey: env
    .string('SECRET_KEY', { min: 32 })
    .optional()
    .secret()
    .description('Key for encrypting stored credentials. Defaults to AUDIT_HMAC_KEY.'),
  sessionIdleDays: env
    .integer('SESSION_IDLE_DAYS')
    .default(30)
    .description('Days a sign-in lasts without being used. Each use starts the count again.'),
  sessionMaxDays: env
    .integer('SESSION_MAX_DAYS')
    .default(90)
    .description('Days after which a sign-in ends even when it is used every day.'),
  cookieSecure: env
    .boolean('COOKIE_SECURE')
    .optional()
    .description('Force Secure cookies. When unset, derived from PUBLIC_URL.'),
  nodeName: env
    .string('NODE_NAME')
    .optional()
    .description('Name of this machine among redundancy nodes. Defaults to the host name.'),
  nodeRole: env
    .enum('NODE_ROLE', ['primary', 'secondary'] as const)
    .optional()
    .description(
      'Redundancy role. The primary leads whenever it is up; a secondary takes over when it is not. Unset for a single machine.',
    ),
  nodeAddress: env
    .string('NODE_ADDRESS')
    .optional()
    .description('Public IP address of this machine, for moving the mail hostname on failover.'),
};

export type AppConfig = InferConfig<typeof configShape>;

export function loadAppConfig(options: DefineConfigOptions = {}): AppConfig {
  return defineConfig(configShape, options);
}

export function cookieSecure(config: AppConfig, publicUrl: string | null): boolean {
  if (config.cookieSecure !== undefined) return config.cookieSecure;
  return publicUrl ? new URL(publicUrl).protocol === 'https:' : false;
}

export function trustedProxyList(config: AppConfig): string[] {
  return (config.trustedProxies ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
}
