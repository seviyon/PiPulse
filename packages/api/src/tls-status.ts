import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  EXPIRING_SOON_MS,
  parseMeta,
  parseRenewStatus,
  readClock,
  validityOf,
  type CaMeta,
  type CertificateProvider,
  type ChainClass,
  type ClockState,
  type Constraints,
  type ModeReason,
  type ReloadState,
  type RenewStatus,
  type StateMode,
  type TlsConfig,
  type Validity
} from '@pipulse/tls';
import type { HealthResult } from './health.js';

export type MetadataFile = 'ca-meta.json' | 'renew-status.json';
/** For /api/config (read-protected): which file, and an errno code or the parser's one line. */
export interface MetadataProblem {
  file: MetadataFile;
  message: string;
}
export interface GeneratedExtras {
  meta?: CaMeta;
  renewal?: RenewStatus;
  problems: MetadataProblem[];
}

const shortMessage = (error: unknown): string =>
  (error as NodeJS.ErrnoException).code ??
  (error instanceof Error ? error.message : String(error)).slice(0, 120);

/**
 * Public facts about a generated CA and its renewal, read per request (two
 * small files). Only a missing renew-status.json is expected (no renewal has
 * run yet). A missing ca-meta.json (it is written with the CA), any other
 * read error and any content that doesn't validate are problems. Messages
 * are errno codes or the parsers' one-line reasons, never paths or contents.
 */
export function readGeneratedExtras(
  tlsDir: string,
  read: (path: string) => string = (path) => readFileSync(path, 'utf8')
): GeneratedExtras {
  const extras: GeneratedExtras = { problems: [] };
  function load<T>(
    file: MetadataFile,
    parse: (text: string) => T,
    optional: boolean
  ): T | undefined {
    let text: string;
    try {
      text = read(join(tlsDir, file));
    } catch (error) {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      if (!(missing && optional))
        extras.problems.push({ file, message: missing ? 'missing' : shortMessage(error) });
      return undefined;
    }
    try {
      return parse(text);
    } catch (error) {
      extras.problems.push({ file, message: shortMessage(error) });
      return undefined;
    }
  }
  const meta = load('ca-meta.json', parseMeta, false);
  const renewal = load('renew-status.json', parseRenewStatus, true);
  if (meta) extras.meta = meta;
  if (renewal) extras.renewal = renewal;
  return extras;
}

/** The CLI renews a generated certificate this long before it expires (RENEW_BEFORE_MS in @pipulse/tls). */
const RENEW_DUE_MS = 30 * 86_400_000;

/** What /api/config serves as `tls` (subject to read protection). */
export type TlsView =
  | { mode: 'http'; reason: ModeReason; stateMode?: StateMode }
  | {
      mode: 'https';
      source: 'operator' | 'generated';
      validity: Validity;
      notBefore: number;
      notAfter: number;
      fingerprint: string;
      caFingerprint?: string;
      sans: { dns: string[]; ip: string[] };
      class: ChainClass;
      reasons: string[];
      missingNames: string[];
      certificateAgeMs: number;
      clock: ClockState;
      clockSynced: boolean;
      reload: ReloadState;
      /** Generated certificates only: the served certificate's CA (never a scope it doesn't have). */
      ca?:
        | {
            state: 'ok';
            subject: string;
            createdAt: number;
            notAfter: number;
            constraints: Constraints;
            backups: number;
          }
        | { state: 'transitional' }
        | { state: 'unavailable' };
      /** Present only with `ca.state === 'ok'`. */
      coverage?: { dns: string[]; ipSubnets: string[] };
      renewal?: {
        state: 'ok' | 'waiting-clock' | 'failing' | 'unknown';
        lastAttempt: number | null;
        result: RenewStatus['result'] | null;
        reason: string | null;
      };
      metadata?: 'ok' | 'transitional' | 'unreadable';
      metadataProblems?: MetadataProblem[];
    };

export function tlsView(
  config: TlsConfig,
  provider: CertificateProvider | undefined,
  now: number,
  options: { extras?: GeneratedExtras } = {}
): TlsView {
  if (config.mode === 'http' || !provider) {
    return {
      mode: 'http',
      reason: config.modeReason,
      ...(config.stateMode !== undefined ? { stateMode: config.stateMode } : {})
    };
  }
  const cert = provider.current();
  const extras = cert.source === 'generated' ? (options.extras ?? { problems: [] }) : undefined;
  type Https = Extract<TlsView, { mode: 'https' }>;
  let ca: Https['ca'];
  if (extras) {
    if (!extras.meta) ca = { state: 'unavailable' };
    // ca-meta.json must describe the CA of the certificate being SERVED: a CA
    // change installs it before the reloader switches to the new leaf.
    else if (cert.caFingerprint === undefined || extras.meta.fingerprint !== cert.caFingerprint)
      ca = { state: 'transitional' };
    else {
      ca = {
        state: 'ok',
        subject: extras.meta.subject,
        createdAt: extras.meta.createdAt,
        notAfter: extras.meta.notAfter,
        constraints: extras.meta.constraints,
        backups: extras.meta.backups.length
      };
    }
  }
  const renewal = extras && {
    state: !extras.renewal
      ? ('unknown' as const)
      : extras.renewal.result === 'failed'
        ? ('failing' as const)
        : extras.renewal.result === 'waiting-clock'
          ? // The clock keeping renewals waiting is a note while the leaf has time; once the
            // renewal is due (the CLI renews 30 days ahead) it is a renewal that is not happening.
            cert.notAfter - now <= RENEW_DUE_MS
            ? ('failing' as const)
            : ('waiting-clock' as const)
          : ('ok' as const),
    lastAttempt: extras.renewal?.lastAttempt ?? null,
    result: extras.renewal?.result ?? null,
    reason: extras.renewal?.reason ?? null
  };
  const metadata =
    extras &&
    (extras.problems.length > 0
      ? ('unreadable' as const)
      : ca?.state === 'transitional'
        ? ('transitional' as const)
        : ('ok' as const));
  const clock = readClock({
    timesyncDir: config.timesyncDir,
    now,
    trust: config.clockTrust
  });
  return {
    mode: 'https',
    source: cert.source,
    validity: validityOf(cert, now, EXPIRING_SOON_MS[cert.source]),
    notBefore: cert.notBefore,
    notAfter: cert.notAfter,
    fingerprint: cert.fingerprint,
    ...(cert.caFingerprint !== undefined ? { caFingerprint: cert.caFingerprint } : {}),
    sans: cert.sans,
    class: cert.class,
    reasons: cert.reasons,
    missingNames: cert.missingNames,
    certificateAgeMs: now - cert.notBefore,
    clock: clock.state,
    clockSynced: clock.synced,
    reload: provider.reload(),
    ...(ca ? { ca } : {}),
    ...(ca?.state === 'ok'
      ? { coverage: { dns: ca.constraints.dns, ipSubnets: ca.constraints.subnets } }
      : {}),
    ...(renewal ? { renewal } : {}),
    ...(metadata ? { metadata } : {}),
    ...(extras && extras.problems.length > 0 ? { metadataProblems: extras.problems } : {})
  };
}

/**
 * /api/health: public, so enums only — no paths, fingerprints, names or
 * settings. `certificate` describes the certificate being served. There is
 * always one in HTTPS mode (refused material stops startup, and a refused
 * replacement never replaces it), so parse/key-match of the active pair are
 * never anything but ok and aren't reported; a refused *replacement* shows as
 * reload 'failing', or 'no-valid-reload' when the served one has expired.
 */
export interface HealthBody {
  status: 'ok' | 'degraded' | 'failing';
  monitoring: 'ok' | 'failing';
  transport: 'http' | 'https';
  problems?: string[];
  reasons?: string[];
  certificate?: {
    source: 'operator' | 'generated';
    validity: Validity;
    clockSynced: ClockState;
    class: ChainClass;
    reload: 'ok' | 'failing' | 'no-valid-reload';
    renewal?: 'ok' | 'waiting-clock' | 'failing' | 'unknown';
    metadata?: 'ok' | 'transitional' | 'unreadable';
  };
}

/**
 * failing (503) only when monitoring fails; a certificate problem alone is
 * degraded (200), because collection, alerts and notifications keep running.
 */
export function healthBody(
  result: HealthResult,
  tls: TlsView | undefined,
  signInConfigured: boolean
): HealthBody {
  const reasons: string[] = [];
  let certificate: HealthBody['certificate'];
  if (tls?.mode === 'https') {
    if (tls.validity === 'expired' || tls.validity === 'not-yet-valid') reasons.push(tls.validity);
    reasons.push(...tls.reasons);
    const reload =
      tls.reload.state === 'ok' ? 'ok' : tls.validity === 'expired' ? 'no-valid-reload' : 'failing';
    if (reload !== 'ok') reasons.push(reload === 'failing' ? 'reload-failing' : reload);
    if (tls.source === 'generated' && !tls.clockSynced) reasons.push(`clock-${tls.clock}`);
    if (tls.renewal?.state === 'failing') reasons.push('renewal-failing');
    if (tls.metadata === 'unreadable') reasons.push('generated-metadata-unreadable');
    certificate = {
      source: tls.source,
      validity: tls.validity,
      clockSynced: tls.clock,
      class: tls.class,
      reload,
      ...(tls.renewal ? { renewal: tls.renewal.state } : {}),
      ...(tls.metadata ? { metadata: tls.metadata } : {})
    };
  } else if (signInConfigured) {
    reasons.push('http-with-sign-in');
  }
  return {
    status: !result.ok ? 'failing' : reasons.length > 0 ? 'degraded' : 'ok',
    monitoring: result.ok ? 'ok' : 'failing',
    transport: tls?.mode ?? 'http',
    ...(result.ok ? {} : { problems: result.problems }),
    ...(reasons.length > 0 ? { reasons } : {}),
    ...(certificate ? { certificate } : {})
  };
}
