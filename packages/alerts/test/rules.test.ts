import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  AlertRulesError,
  builtinRules,
  durationText,
  parseRuleEntry,
  readRulesFile,
  resolveRules,
  ruleProblem,
  ruleToEntry
} from '../src/index.js';

const MIN = 60_000;
const DAY = 86_400_000;
const metrics = [
  'cpu_load',
  'load_1',
  'cpu_temperature',
  'swap_used',
  'swap_io',
  'disk_used',
  'boot_used'
].map((id) => ({ id, intervalMs: 10_000 }));
const base = { cores: 4, metrics, rawRetentionMs: 2 * DAY };
const withFile = (rules: unknown) => ({
  ...base,
  file: { name: 'alerts.json', text: JSON.stringify({ rules }) }
});

describe('builtinRules', () => {
  it('ships the agreed defaults', () => {
    const byId = new Map(builtinRules(4).map((rule) => [rule.id, rule]));
    expect(byId.get('cpu_warm')).toMatchObject({
      atLeast: 70,
      forMs: 10 * MIN,
      severity: 'warning'
    });
    expect(byId.get('cpu_hot')).toMatchObject({
      atLeast: 80,
      forMs: 2 * MIN,
      severity: 'critical'
    });
    expect(byId.get('disk_filling')).toMatchObject({ atLeast: 70, severity: 'warning' });
    expect(byId.get('disk_full')).toMatchObject({ atLeast: 90, severity: 'critical' });
    expect(byId.get('load_queueing')).toMatchObject({
      metric: 'load_1',
      atLeast: 4,
      forMs: 15 * MIN
    });
    expect(byId.get('not_collecting')).toMatchObject({ metric: '*', noReadingFor: 'auto' });
    expect(byId.get('swap_heavy')).toMatchObject({
      metric: 'swap_io',
      atLeast: 250,
      forMs: 10 * MIN
    });
    expect(byId.get('swap_full')).toMatchObject({ metric: 'swap_used', atLeast: 95 });
    for (const rule of byId.values()) {
      expect(rule.source).toBe('built-in');
      if (rule.noReadingFor === undefined) expect(rule.clearAfterMs).toBe(rule.forMs);
    }
  });

  it('puts the load threshold at the detected core count', () => {
    expect(builtinRules(8).find((rule) => rule.id === 'load_queueing')?.atLeast).toBe(8);
  });
});

describe('resolveRules', () => {
  it('returns the built-ins when there is no file', () => {
    expect(resolveRules(base)).toEqual(builtinRules(4));
  });

  it('adds, replaces and disables rules from the file by id', () => {
    const rules = resolveRules(
      withFile([
        {
          id: 'cpu_warm',
          metric: 'cpu_temperature',
          atLeast: 65,
          for: '5min',
          severity: 'warning',
          message: 'Warm'
        },
        { id: 'cpu_busy', disabled: true },
        {
          id: 'swap_any',
          metric: 'swap_used',
          atLeast: 1,
          severity: 'warning',
          message: 'Swapping',
          clearAfter: '30s'
        }
      ])
    );
    const byId = new Map(rules.map((rule) => [rule.id, rule]));
    expect(byId.get('cpu_warm')).toMatchObject({
      atLeast: 65,
      forMs: 5 * MIN,
      clearAfterMs: 5 * MIN,
      source: 'file'
    });
    expect(byId.has('cpu_busy')).toBe(false);
    expect(byId.get('swap_any')).toMatchObject({ forMs: 0, clearAfterMs: 30_000, source: 'file' });
  });

  it.each([
    [
      [{ id: 'x', metric: 'nope', atLeast: 1, severity: 'warning', message: 'm' }],
      /unknown metric "nope"/
    ],
    [[{ id: 'x', metric: 'cpu_load', severity: 'warning', message: 'm' }], /exactly one of/],
    [
      [{ id: 'x', metric: 'cpu_load', atLeast: 1, atMost: 2, severity: 'warning', message: 'm' }],
      /exactly one of/
    ],
    [
      [{ id: 'x', metric: 'cpu_load', atLeast: 1, for: '3d', severity: 'warning', message: 'm' }],
      /for is longer than raw retention/
    ],
    [
      [
        {
          id: 'x',
          metric: 'cpu_load',
          noReadingFor: '1min',
          for: '1min',
          severity: 'warning',
          message: 'm'
        }
      ],
      /for is not allowed with noReadingFor/
    ],
    [
      [
        {
          id: 'x',
          metric: 'cpu_load',
          noReadingFor: '1min',
          clearAfter: '1min',
          severity: 'warning',
          message: 'm'
        }
      ],
      /clearAfter is not allowed with noReadingFor/
    ],
    [
      [{ id: 'x', metric: '*', atLeast: 1, severity: 'warning', message: 'm' }],
      /"\*" is only allowed with noReadingFor/
    ],
    [
      [{ id: 'x', metric: 'cpu_load', atLeast: 1, for: '5m', severity: 'warning', message: 'm' }],
      /for must be a duration/
    ],
    [
      [{ id: 'x', metric: 'cpu_load', atLeast: 1, severity: 'loud', message: 'm' }],
      /severity must be warning or critical/
    ],
    [
      [
        {
          id: 'x',
          metric: 'cpu_load',
          atLeast: 1,
          severity: 'warning',
          message: 'm',
          colour: 'red'
        }
      ],
      /unknown field "colour"/
    ],
    [
      [{ id: 'Bad-Id', metric: 'cpu_load', atLeast: 1, severity: 'warning', message: 'm' }],
      /lowercase snake_case/
    ],
    [
      [{ id: 'x', metric: 'cpu_load', bitsSet: 1.5, severity: 'warning', message: 'm' }],
      /bitsSet must be an integer mask/
    ],
    [
      [
        { id: 'x', metric: 'cpu_load', atLeast: 1, severity: 'warning', message: 'm' },
        { id: 'x', metric: 'cpu_load', atLeast: 2, severity: 'warning', message: 'm' }
      ],
      /"x" appears twice/
    ],
    [
      [{ id: 'cpu_wam', disabled: true }],
      /alerts\.json: rule "cpu_wam" is disabled but no rule has that id/
    ]
  ])('rejects an invalid file (%#)', (rules, problem) => {
    expect(() => resolveRules(withFile(rules))).toThrow(problem);
    expect(() => resolveRules(withFile(rules))).toThrow(AlertRulesError);
  });

  it('names the file when it is not JSON or has no rules array', () => {
    const bad = (text: string) => resolveRules({ ...base, file: { name: 'alerts.json', text } });
    expect(() => bad('{ rules: [')).toThrow(/alerts\.json is not valid JSON/);
    expect(() => bad('[]')).toThrow(/alerts\.json must be an object with a "rules" array/);
  });
});

describe('readRulesFile', () => {
  it('reads the file', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'pipulse-')), 'alerts.json');
    writeFileSync(path, '{"rules":[]}');
    expect(readRulesFile(path)).toEqual({ name: path, text: '{"rules":[]}' });
  });

  it('explains a missing file in one line, naming the variable and path', () => {
    expect(() => readRulesFile('/nonexistent/alerts.json')).toThrow(
      /^PIPULSE_ALERTS_FILE \/nonexistent\/alerts\.json could not be read: ENOENT$/
    );
  });
});

describe('parseRuleEntry', () => {
  const full = {
    id: 'my_rule',
    metric: 'cpu_load',
    atLeast: 50,
    for: '1min',
    severity: 'warning',
    message: 'Busy'
  };

  it('names the field at fault, with the problem apart from where it is', () => {
    const fieldOf = (raw: unknown) => {
      try {
        parseRuleEntry(raw, 'rule', 'saved');
      } catch (error) {
        const e = error as AlertRulesError;
        return [e.field, e.detail];
      }
      return undefined;
    };
    expect(fieldOf({ ...full, bogus: 1 })).toEqual(['bogus', 'unknown field "bogus"']);
    expect(fieldOf({ ...full, id: 'Bad Id' })).toEqual(['id', 'id must be lowercase snake_case']);
    expect(fieldOf({ ...full, severity: 'loud' })[0]).toBe('severity');
    expect(fieldOf({ ...full, message: ' ' })[0]).toBe('message');
    expect(fieldOf({ ...full, for: '5m' })[0]).toBe('for');
    expect(fieldOf({ ...full, atLeast: 'x' })[0]).toBe('atLeast');
    expect(fieldOf({ ...full, atMost: 3 })[0]).toBe('condition');
    expect(fieldOf({ ...full, metric: '*' })[0]).toBe('metric');
  });

  it('reads a bare disable, and in the saved layer a full rule that is switched off', () => {
    expect(parseRuleEntry({ id: 'cpu_busy', disabled: true }, 'rule', 'saved')).toEqual({
      id: 'cpu_busy',
      disabled: true
    });
    const off = parseRuleEntry({ ...full, disabled: true }, 'rule', 'saved');
    expect(off).toMatchObject({
      id: 'my_rule',
      disabled: true,
      rule: { atLeast: 50, source: 'saved' }
    });
  });

  it('keeps the file ignoring the other fields of a disabled entry', () => {
    expect(parseRuleEntry({ ...full, disabled: true, for: 'nonsense' }, 'rule', 'file')).toEqual({
      id: 'my_rule',
      disabled: true
    });
  });
});

describe('ruleProblem', () => {
  const rule = builtinRules(4).find((r) => r.id === 'cpu_warm')!;
  it('flags an unknown metric and a look-back beyond raw retention', () => {
    expect(ruleProblem(rule, ['cpu_load'], 2 * DAY)?.field).toBe('metric');
    expect(ruleProblem(rule, ['cpu_temperature'], 5 * MIN)?.field).toBe('for');
    expect(ruleProblem(rule, ['cpu_temperature'], 2 * DAY)).toBeUndefined();
  });

  it('refuses a for or clearAfter shorter than the metric polls, which could never decide', () => {
    const metrics = [{ id: 'disk_used', intervalMs: 60_000 }];
    const base = { ...rule, metric: 'disk_used', forMs: 60_000, clearAfterMs: 60_000 };
    expect(ruleProblem(base, ['disk_used'], DAY, metrics)).toBeUndefined();
    expect(ruleProblem({ ...base, forMs: 10_000 }, ['disk_used'], DAY, metrics)?.field).toBe('for');
    expect(ruleProblem({ ...base, clearAfterMs: 10_000 }, ['disk_used'], DAY, metrics)?.field).toBe(
      'clearAfter'
    );
    // zero means "the latest reading", which always decides
    expect(
      ruleProblem({ ...base, forMs: 0, clearAfterMs: 0 }, ['disk_used'], DAY, metrics)
    ).toBeUndefined();
    // a '*' rule must fit its slowest metric
    const slow = [...metrics, { id: 'cpu_load', intervalMs: 5000 }];
    expect(
      ruleProblem({ ...base, metric: '*', forMs: 30_000 }, ['disk_used'], DAY, slow)?.field
    ).toBe('for');
  });
});

describe('bitsSet masks', () => {
  const entry = (bitsSet: number) => ({
    id: 'x',
    metric: 'cpu_load',
    bitsSet,
    severity: 'warning',
    message: 'm'
  });
  it('must fit 32 bits, where the two ways of masking agree', () => {
    expect(parseRuleEntry(entry(0xffffffff), 'rule', 'file').rule?.bitsSet).toBe(0xffffffff);
    for (const bad of [0, -1, 1.5, 2 ** 32, 2 ** 40])
      expect(() => parseRuleEntry(entry(bad), 'rule', 'file')).toThrow(/bitsSet/);
  });
});

describe('ruleToEntry', () => {
  it('writes a rule back in the rules-file format, and parses back to the same rule', () => {
    for (const rule of builtinRules(4)) {
      const entry = ruleToEntry(rule);
      expect(parseRuleEntry(entry, 'rule', 'file').rule).toEqual({ ...rule, source: 'file' });
    }
    expect(durationText(0)).toBe('0s');
    expect(durationText(10 * MIN)).toBe('10min');
    expect(durationText(2 * DAY)).toBe('2d');
  });
});

describe('the removed voltage and throttling readings', () => {
  it.each(['throttled_now', 'throttled_before'])(
    'ignores a rules file that only disables %s, and says so',
    (id) => {
      const warnings: string[] = [];
      const rules = resolveRules({
        ...withFile([{ id, disabled: true }]),
        onWarning: (line) => warnings.push(line)
      });
      expect(rules).toEqual(resolveRules(base));
      expect(warnings).toEqual([
        `alerts.json: rule "${id}" was removed from PiPulse; delete this entry`
      ]);
    }
  );

  it.each(['cpu_voltage', 'throttled'])(
    'says %s was removed when a rule still names it',
    (metric) => {
      const rule = { id: 'mine', metric, atLeast: 1, severity: 'warning', message: 'm' };
      expect(() => resolveRules(withFile([rule]))).toThrow(
        `metric "${metric}" was removed from PiPulse; delete this rule`
      );
    }
  );
});
