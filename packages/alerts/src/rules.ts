import { readFileSync } from 'node:fs';
import { parseDuration } from '@pipulse/storage';

export type Severity = 'warning' | 'critical';

/** The `alerts.metric` value of certificate alerts (the column is NOT NULL; they have no plugin). */
export const CERTIFICATE_METRIC = 'certificate';

/** A resolved rule: built-in or from the rules file, durations in ms. */
export interface Rule {
  id: string;
  /** A plugin id, or '*' for every plugin (noReadingFor only). */
  metric: string;
  atLeast?: number;
  atMost?: number;
  bitsSet?: number;
  /** ms, or 'auto': 5 × the metric's poll interval, at least 2 minutes. */
  noReadingFor?: number | 'auto';
  /** ms: raise while 0 < notAfter − now ≤ this (the served certificate; HTTPS only). */
  certExpiresWithin?: number;
  /** Raise once notAfter ≤ now. */
  certExpired?: boolean;
  forMs: number;
  clearAfterMs: number;
  severity: Severity;
  message: string;
  /** built-in, from the rules file, or saved from the browser. */
  source: 'built-in' | 'file' | 'saved';
}

export const isCertificateRule = (rule: Pick<Rule, 'certExpiresWithin' | 'certExpired'>): boolean =>
  rule.certExpiresWithin !== undefined || rule.certExpired !== undefined;

export interface MetricInfo {
  id: string;
  intervalMs: number;
}

export interface RulesFile {
  name: string;
  text: string;
}

/**
 * A problem with the rules; its message is one line meant for the operator.
 * `field` names the rules-file field at fault and `detail` is the problem
 * alone, so the editor can show it under that field.
 */
export class AlertRulesError extends Error {
  constructor(
    message: string,
    readonly field?: string,
    readonly detail?: string
  ) {
    super(message);
  }
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/**
 * The rules PiPulse ships with. Temperatures suit a Pi 5 with active
 * cooling (busy ≈ 55–65 °C) and a passively cooled Pi 2 alike.
 */
export function builtinRules(cores: number, options: { certificate?: boolean } = {}): Rule[] {
  const rule = (r: Omit<Rule, 'source' | 'clearAfterMs'> & { clearAfterMs?: number }): Rule => ({
    ...r,
    clearAfterMs: r.clearAfterMs ?? r.forMs,
    source: 'built-in'
  });
  return [
    rule({
      id: 'cpu_warm',
      metric: 'cpu_temperature',
      atLeast: 70,
      forMs: 10 * MIN,
      severity: 'warning',
      message: 'CPU running warm'
    }),
    rule({
      id: 'cpu_hot',
      metric: 'cpu_temperature',
      atLeast: 80,
      forMs: 2 * MIN,
      severity: 'critical',
      message: 'CPU running hot'
    }),
    rule({
      id: 'disk_filling',
      metric: 'disk_used',
      atLeast: 70,
      forMs: 10 * MIN,
      severity: 'warning',
      message: 'Disk filling up'
    }),
    rule({
      id: 'disk_full',
      metric: 'disk_used',
      atLeast: 90,
      forMs: 10 * MIN,
      severity: 'critical',
      message: 'Disk almost full'
    }),
    rule({
      id: 'boot_filling',
      metric: 'boot_used',
      atLeast: 70,
      forMs: 10 * MIN,
      severity: 'warning',
      message: '/boot filling up'
    }),
    rule({
      id: 'boot_full',
      metric: 'boot_used',
      atLeast: 90,
      forMs: 10 * MIN,
      severity: 'critical',
      message: '/boot almost full'
    }),
    rule({
      id: 'load_queueing',
      metric: 'load_1',
      atLeast: cores,
      forMs: 15 * MIN,
      severity: 'warning',
      message: 'Work is queueing for the CPU or disk'
    }),
    rule({
      id: 'cpu_busy',
      metric: 'cpu_load',
      atLeast: 90,
      forMs: 15 * MIN,
      severity: 'warning',
      message: 'CPU busy for a long time'
    }),
    rule({
      id: 'swap_heavy',
      // Pages moving to and from swap, not how full it is: a small swap file
      // holding idle pages sits "full" for weeks without any pressure.
      // 250 pages/s is about 1 MB/s with 4 KiB pages.
      metric: 'swap_io',
      atLeast: 250,
      forMs: 10 * MIN,
      severity: 'warning',
      message: 'Swapping heavily'
    }),
    rule({
      id: 'swap_full',
      metric: 'swap_used',
      atLeast: 95,
      forMs: 10 * MIN,
      severity: 'critical',
      message: 'Swap nearly full'
    }),
    rule({
      id: 'not_collecting',
      metric: '*',
      noReadingFor: 'auto',
      forMs: 0,
      severity: 'warning',
      message: 'No new readings'
    }),
    // Only with HTTPS: with HTTP there is no certificate to watch.
    ...(options.certificate
      ? [
          rule({
            id: 'cert_expiring',
            metric: CERTIFICATE_METRIC,
            certExpiresWithin: 14 * DAY,
            forMs: 0,
            severity: 'warning',
            message: 'HTTPS certificate expires soon'
          }),
          rule({
            id: 'cert_expired',
            metric: CERTIFICATE_METRIC,
            certExpired: true,
            forMs: 0,
            severity: 'critical',
            message: 'HTTPS certificate has expired'
          })
        ]
      : [])
  ];
}

/** Reads PIPULSE_ALERTS_FILE; a missing or unreadable file is an AlertRulesError. */
export function readRulesFile(path: string): RulesFile {
  try {
    return { name: path, text: readFileSync(path, 'utf8') };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? String(error);
    throw new AlertRulesError(`PIPULSE_ALERTS_FILE ${path} could not be read: ${code}`);
  }
}

const FIELDS = new Set([
  'id',
  'metric',
  'atLeast',
  'atMost',
  'bitsSet',
  'noReadingFor',
  'certExpiresWithin',
  'certExpired',
  'for',
  'clearAfter',
  'severity',
  'message',
  'disabled'
]);
const CONDITIONS = [
  'atLeast',
  'atMost',
  'bitsSet',
  'noReadingFor',
  'certExpiresWithin',
  'certExpired'
] as const;

/** A parsed file or saved entry; `rule` is absent for a bare `{ id, disabled: true }`. */
export interface Entry {
  id: string;
  disabled: boolean;
  rule?: Rule;
}

export function parseRuleEntry(raw: unknown, where: string, source: 'file' | 'saved'): Entry {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new AlertRulesError(`${where} must be an object`, 'rule', 'must be an object');
  }
  const r = raw as Record<string, unknown>;
  const label = typeof r['id'] === 'string' ? ` ("${r['id']}")` : '';
  const fail: (problem: string, field: string) => never = (problem, field) => {
    throw new AlertRulesError(`${where}${label}: ${problem}`, field, problem);
  };
  for (const key of Object.keys(r)) if (!FIELDS.has(key)) fail(`unknown field "${key}"`, key);

  const id = r['id'];
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_]*$/.test(id))
    fail('id must be lowercase snake_case', 'id');
  const ruleId = id as string;
  if (r['disabled'] !== undefined && typeof r['disabled'] !== 'boolean')
    fail('disabled must be true or false', 'disabled');
  const disabled = r['disabled'] === true;
  const bare = Object.keys(r).every((key) => key === 'id' || key === 'disabled');
  // The file has always ignored a disabled entry's other fields; the saved
  // layer keeps them, so an added rule can be switched off and on again.
  if (disabled && (bare || source === 'file')) return { id: ruleId, disabled: true };

  const duration = (field: string, allowZero: boolean): number | undefined => {
    const value = r[field];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') fail(`${field} must be a duration string like "5min"`, field);
    let ms = 0;
    try {
      ms = parseDuration(field, value as string, { allowZero });
    } catch (error) {
      fail((error as Error).message, field);
    }
    if (!Number.isFinite(ms)) fail(`${field} must not be forever`, field);
    return ms;
  };

  const present = CONDITIONS.filter((condition) => r[condition] !== undefined);
  if (present.length !== 1) {
    fail(`needs exactly one of ${CONDITIONS.join(', ')} (found ${present.length})`, 'condition');
  }
  const condition = present[0]!;
  if (condition === 'certExpiresWithin' || condition === 'certExpired') {
    for (const field of ['metric', 'for', 'clearAfter'] as const) {
      if (r[field] !== undefined) fail(`${field} is not allowed with ${condition}`, field);
    }
    const certSeverity = r['severity'];
    if (certSeverity !== 'warning' && certSeverity !== 'critical')
      fail('severity must be warning or critical', 'severity');
    const certMessage = r['message'];
    if (typeof certMessage !== 'string' || certMessage.trim() === '')
      fail('message must be non-empty text', 'message');
    const certRule: Rule = {
      id: ruleId,
      metric: CERTIFICATE_METRIC,
      forMs: 0,
      clearAfterMs: 0,
      severity: certSeverity as Severity,
      message: certMessage as string,
      source
    };
    if (condition === 'certExpired') {
      if (r['certExpired'] !== true) fail('certExpired must be true', 'certExpired');
      certRule.certExpired = true;
    } else {
      certRule.certExpiresWithin = duration('certExpiresWithin', false)!;
    }
    return { id: ruleId, disabled, rule: certRule };
  }
  const metric = r['metric'];
  if (typeof metric !== 'string' || metric === '') fail('metric must be a plugin id', 'metric');
  if (metric === '*' && condition !== 'noReadingFor')
    fail('metric "*" is only allowed with noReadingFor', 'metric');
  const severity = r['severity'];
  if (severity !== 'warning' && severity !== 'critical')
    fail('severity must be warning or critical', 'severity');
  const message = r['message'];
  if (typeof message !== 'string' || message.trim() === '')
    fail('message must be non-empty text', 'message');

  const rule: Rule = {
    id: ruleId,
    metric: metric as string,
    forMs: 0,
    clearAfterMs: 0,
    severity: severity as Severity,
    message: message as string,
    source
  };
  if (condition === 'noReadingFor') {
    if (r['for'] !== undefined)
      fail('for is not allowed with noReadingFor (the limit is the duration)', 'for');
    if (r['clearAfter'] !== undefined)
      fail(
        'clearAfter is not allowed with noReadingFor (a new reading ends the silence)',
        'clearAfter'
      );
    rule.noReadingFor = r['noReadingFor'] === 'auto' ? 'auto' : duration('noReadingFor', false)!;
  } else {
    const value = r[condition];
    if (condition === 'bitsSet') {
      // 32 bits: JavaScript's & and SQLite's & only agree below that.
      if (!Number.isInteger(value) || (value as number) <= 0 || (value as number) > 0xffffffff)
        fail('bitsSet must be an integer mask from 1 to 4294967295 (32 bits)', 'bitsSet');
    } else if (typeof value !== 'number' || !Number.isFinite(value)) {
      fail(`${condition} must be a number`, condition);
    }
    rule[condition] = value as number;
    rule.forMs = duration('for', true) ?? 0;
    rule.clearAfterMs = duration('clearAfter', true) ?? rule.forMs;
  }
  return { id: ruleId, disabled, rule };
}

function parseFile({ name, text }: RulesFile): Entry[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new AlertRulesError(`${name} is not valid JSON: ${(error as Error).message}`);
  }
  const list =
    typeof json === 'object' && json !== null && !Array.isArray(json)
      ? (json as { rules?: unknown }).rules
      : undefined;
  if (!Array.isArray(list))
    throw new AlertRulesError(`${name} must be an object with a "rules" array`);
  const seen = new Set<string>();
  return list.map((raw, i) => {
    const entry = parseRuleEntry(raw, `${name} rules[${i}]`, 'file');
    if (seen.has(entry.id))
      throw new AlertRulesError(`${name}: rule id "${entry.id}" appears twice`);
    seen.add(entry.id);
    return entry;
  });
}

/** Gone with the vcgencmd readings; a rules file from before may still name them. */
const REMOVED_METRICS = new Set(['cpu_voltage', 'throttled']);
const REMOVED_RULES = new Set(['throttled_now', 'throttled_before']);

/** Why `rule` can't run on this host: an unknown metric, or a look-back beyond raw readings. */
export function ruleProblem(
  rule: Rule,
  known: string[],
  rawRetentionMs: number,
  metrics: MetricInfo[] = []
): { field: string; message: string } | undefined {
  // Certificate rules read the served certificate, not readings: no metric, no look-back.
  if (isCertificateRule(rule)) return undefined;
  if (rule.metric !== '*' && !known.includes(rule.metric)) {
    return {
      field: 'metric',
      message: REMOVED_METRICS.has(rule.metric)
        ? `metric "${rule.metric}" was removed from PiPulse; delete this rule`
        : `unknown metric "${rule.metric}" (known: ${known.join(', ')})`
    };
  }
  // A window shorter than one poll can fall between two readings and never decide.
  const polls = metrics.filter((m) => rule.metric === '*' || m.id === rule.metric);
  const slowest = Math.max(0, ...polls.map((m) => m.intervalMs));
  for (const [field, ms] of [
    ['for', rule.forMs],
    ['clearAfter', rule.clearAfterMs]
  ] as const) {
    if (rule.noReadingFor === undefined && ms > 0 && ms < slowest) {
      return {
        field,
        message: `${field} is shorter than the ${slowest / 1000} s between readings of ${rule.metric === '*' ? 'the slowest metric' : rule.metric}; use ${slowest / 1000} s or more, or 0 to act on the latest reading`
      };
    }
    if (ms > rawRetentionMs) {
      return {
        field,
        message: `${field} is longer than raw retention (PIPULSE_RETENTION_RAW); alerts only read raw readings`
      };
    }
  }
  return undefined;
}

/**
 * The effective rules: built-ins, with the file's entries merged over them
 * by id (a new id adds, an existing one replaces, disabled removes). Throws
 * AlertRulesError on anything invalid, so a typo stops startup instead of
 * silently not alerting.
 */
export function resolveRules(options: {
  cores: number;
  metrics: MetricInfo[];
  rawRetentionMs: number;
  file?: RulesFile;
  /** HTTPS is on: the certificate rules are built in. */
  certificate?: boolean;
  /** Told about a file entry that is ignored. */
  onWarning?: (message: string) => void;
}): Rule[] {
  const rules = new Map(
    builtinRules(options.cores, { certificate: options.certificate ?? false }).map((rule) => [
      rule.id,
      rule
    ])
  );
  if (options.file) {
    for (const entry of parseFile(options.file)) {
      if (entry.disabled) {
        // Switching off a rule that is gone asks for nothing: don't stop monitoring over it.
        if (!rules.has(entry.id) && REMOVED_RULES.has(entry.id)) {
          options.onWarning?.(
            `${options.file.name}: rule "${entry.id}" was removed from PiPulse; delete this entry`
          );
        } else if (!rules.has(entry.id)) {
          throw new AlertRulesError(
            `${options.file.name}: rule "${entry.id}" is disabled but no rule has that id`
          );
        }
        rules.delete(entry.id);
      } else rules.set(entry.id, entry.rule!);
    }
  }
  const known = options.metrics.map((metric) => metric.id);
  for (const rule of rules.values()) {
    const problem = ruleProblem(rule, known, options.rawRetentionMs, options.metrics);
    if (problem) {
      throw new AlertRulesError(
        `alert rule "${rule.id}": ${problem.message}`,
        problem.field,
        problem.message
      );
    }
  }
  return [...rules.values()];
}

/** "15min", "2h", "1d": the largest whole unit, as the rules file writes durations. */
export function durationText(ms: number): string {
  if (ms === 0) return '0s';
  if (ms % DAY === 0) return `${ms / DAY}d`;
  if (ms % HOUR === 0) return `${ms / HOUR}h`;
  if (ms % MIN === 0) return `${ms / MIN}min`;
  return `${Math.ceil(ms / 1000)}s`;
}

/** A resolved rule written back in the rules-file format, e.g. to fill the editor's form. */
export function ruleToEntry(rule: Rule): Record<string, unknown> {
  if (isCertificateRule(rule)) {
    return {
      id: rule.id,
      ...(rule.certExpired
        ? { certExpired: true }
        : { certExpiresWithin: durationText(rule.certExpiresWithin ?? 0) }),
      severity: rule.severity,
      message: rule.message
    };
  }
  const entry: Record<string, unknown> = { id: rule.id, metric: rule.metric };
  if (rule.atLeast !== undefined) entry['atLeast'] = rule.atLeast;
  if (rule.atMost !== undefined) entry['atMost'] = rule.atMost;
  if (rule.bitsSet !== undefined) entry['bitsSet'] = rule.bitsSet;
  if (rule.noReadingFor !== undefined) {
    entry['noReadingFor'] = rule.noReadingFor === 'auto' ? 'auto' : durationText(rule.noReadingFor);
  } else {
    entry['for'] = durationText(rule.forMs);
    entry['clearAfter'] = durationText(rule.clearAfterMs);
  }
  entry['severity'] = rule.severity;
  entry['message'] = rule.message;
  return entry;
}
