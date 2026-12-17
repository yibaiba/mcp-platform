import { RE2JS } from 're2js';
import type { CallToolResult } from '@platform/mcp';
import {
  DLP_DETECTOR_META,
  type DlpCustomPattern,
  type DlpDetectorId,
  type DlpPolicy,
} from '@platform/contracts';

const MAX_RE2_PROGRAM_SIZE = 2_000;

export type DlpRuleHit = {
  ruleId: string;
  ruleName: string;
  count: number;
};

export type DlpScanResult<T> = {
  value: T;
  redactedCount: number;
  hits: DlpRuleHit[];
};

type CompiledRule = {
  id: string;
  name: string;
  replacement: string;
  regex?: RegExp;
  re2?: RE2JS;
  validate?: (match: string) => boolean;
};

function passesLuhn(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, '');
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false;
  // Reject trivial repeated digits like 0000000000000000
  if (/^(\d)\1+$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

function validChinaId(raw: string): boolean {
  if (!/^[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(raw)) {
    return false;
  }
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(raw[i]) * weights[i]!;
  return codes[sum % 11] === raw[17]!.toUpperCase();
}

const BUILTIN_RULES: Record<DlpDetectorId, CompiledRule[]> = {
  aws_keys: [
    {
      id: 'aws_keys',
      name: DLP_DETECTOR_META.aws_keys.label,
      replacement: '[REDACTED:AWS_KEY]',
      regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    },
  ],
  api_tokens: [
    {
      id: 'api_tokens',
      name: DLP_DETECTOR_META.api_tokens.label,
      replacement: '[REDACTED:API_TOKEN]',
      regex:
        /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g,
    },
  ],
  private_keys: [
    {
      id: 'private_keys',
      name: DLP_DETECTOR_META.private_keys.label,
      replacement: '[REDACTED:PRIVATE_KEY]',
      regex:
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{16,8192}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    },
  ],
  jwt_tokens: [
    {
      id: 'jwt_tokens',
      name: DLP_DETECTOR_META.jwt_tokens.label,
      replacement: '[REDACTED:JWT]',
      regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    },
  ],
  db_credentials: [
    {
      id: 'db_credentials',
      name: DLP_DETECTOR_META.db_credentials.label,
      replacement: '[REDACTED:DB_URI]',
      regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/@"']+?:[^@\s"']+?@[^\s"']+/gi,
    },
  ],
  china_pii: [
    {
      id: 'china_pii',
      name: '中国大陆身份证号',
      replacement: '[REDACTED:CN_ID]',
      regex: /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g,
      validate: validChinaId,
    },
    {
      id: 'china_pii',
      name: '中国大陆手机号',
      replacement: '[REDACTED:CN_PHONE]',
      regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    },
  ],
  payment_cards: [
    {
      id: 'payment_cards',
      name: DLP_DETECTOR_META.payment_cards.label,
      replacement: '[REDACTED:CARD]',
      regex: /(?<!\d)(?:\d[ -]?){13,19}(?!\d)/g,
      validate: passesLuhn,
    },
  ],
  emails: [
    {
      id: 'emails',
      name: DLP_DETECTOR_META.emails.label,
      replacement: '[REDACTED:EMAIL]',
      re2: RE2JS.compile('\\b[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\\.)+[A-Za-z]{2,}\\b'),
    },
  ],
};

export function validateCustomDlpPattern(pattern: string): { ok: true } | { ok: false; error: string } {
  if (!pattern || pattern.length > 300) {
    return { ok: false, error: '自定义正则长度需在 1–300 字符之间' };
  }
  try {
    const compiled = RE2JS.compile(pattern);
    if (compiled.programSize() > MAX_RE2_PROGRAM_SIZE) {
      return { ok: false, error: '自定义正则过于复杂，请简化重复次数或分支数量' };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? `正则语法无效或不受线性时间引擎支持：${error.message}` : '正则语法无效',
    };
  }
}

export function compileDlpRules(policy: Pick<DlpPolicy, 'detectors' | 'customPatterns'>): CompiledRule[] {
  const rules: CompiledRule[] = [];
  for (const id of policy.detectors) {
    const group = BUILTIN_RULES[id];
    if (group) rules.push(...group);
  }
  for (const custom of policy.customPatterns) {
    if (!custom.enabled) continue;
    const valid = validateCustomDlpPattern(custom.pattern);
    if (!valid.ok) continue;
    rules.push({
      id: `custom:${custom.id}`,
      name: custom.name,
      replacement: custom.replacement?.trim() || `[REDACTED:${custom.name}]`,
      re2: RE2JS.compile(custom.pattern),
    });
  }
  return rules;
}

function replaceWithRe2(
  input: string,
  re2: RE2JS,
  replacement: string,
): { text: string; count: number } {
  const matcher = re2.matcher(input);
  let out = '';
  let lastIndex = 0;
  let count = 0;
  while (matcher.find()) {
    const start = matcher.start();
    const end = matcher.end();
    // Guard against zero-length matches causing infinite loops
    if (end === start) {
      if (end >= input.length) break;
      out += input.slice(lastIndex, end + 1);
      lastIndex = end + 1;
      continue;
    }
    out += input.slice(lastIndex, start) + replacement;
    lastIndex = end;
    count += 1;
  }
  if (count === 0) return { text: input, count: 0 };
  out += input.slice(lastIndex);
  return { text: out, count };
}

export function scanStringWithRules(
  input: string,
  rules: CompiledRule[],
  hitAccumulator: Map<string, DlpRuleHit>,
): { text: string; redactedCount: number } {
  if (!input || rules.length === 0) return { text: input, redactedCount: 0 };
  let text = input;
  let redactedCount = 0;

  for (const rule of rules) {
    let ruleHits = 0;
    if (rule.re2) {
      const replaced = replaceWithRe2(text, rule.re2, rule.replacement);
      text = replaced.text;
      ruleHits = replaced.count;
    } else if (rule.regex) {
      // Reset stateful /g regex safely
      const regex = new RegExp(rule.regex.source, rule.regex.flags);
      text = text.replace(regex, (match) => {
        if (rule.validate && !rule.validate(match)) return match;
        ruleHits += 1;
        return rule.replacement;
      });
    }
    if (ruleHits > 0) {
      redactedCount += ruleHits;
      const prev = hitAccumulator.get(rule.id);
      if (prev) prev.count += ruleHits;
      else hitAccumulator.set(rule.id, { ruleId: rule.id, ruleName: rule.name, count: ruleHits });
    }
  }
  return { text, redactedCount };
}

function scanUnknownValue(
  value: unknown,
  rules: CompiledRule[],
  hits: Map<string, DlpRuleHit>,
  depth = 0,
): { value: unknown; redactedCount: number } {
  if (depth > 16) return { value, redactedCount: 0 };
  if (typeof value === 'string') {
    const res = scanStringWithRules(value, rules, hits);
    return { value: res.text, redactedCount: res.redactedCount };
  }
  if (Array.isArray(value)) {
    let total = 0;
    const next = value.map((item) => {
      const res = scanUnknownValue(item, rules, hits, depth + 1);
      total += res.redactedCount;
      return res.value;
    });
    return { value: total > 0 ? next : value, redactedCount: total };
  }
  if (value && typeof value === 'object') {
    let total = 0;
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      const res = scanUnknownValue(v, rules, hits, depth + 1);
      total += res.redactedCount;
      out[k] = res.value;
    }
    return { value: total > 0 ? out : value, redactedCount: total };
  }
  return { value, redactedCount: 0 };
}

export function scanTextForDlp(text: string, policy: Pick<DlpPolicy, 'detectors' | 'customPatterns'>): DlpScanResult<string> {
  const rules = compileDlpRules(policy);
  const hits = new Map<string, DlpRuleHit>();
  const { text: out, redactedCount } = scanStringWithRules(text, rules, hits);
  return {
    value: out,
    redactedCount,
    hits: [...hits.values()],
  };
}

export function scanToolResultForDlp(
  result: CallToolResult,
  policy: Pick<DlpPolicy, 'detectors' | 'customPatterns'>,
): DlpScanResult<CallToolResult> {
  const rules = compileDlpRules(policy);
  if (rules.length === 0) return { value: result, redactedCount: 0, hits: [] };

  const hits = new Map<string, DlpRuleHit>();
  let total = 0;

  const content = Array.isArray(result.content)
    ? result.content.map((item) => {
        if (item.type === 'text' && typeof item.text === 'string') {
          const res = scanStringWithRules(item.text, rules, hits);
          if (res.redactedCount > 0) {
            total += res.redactedCount;
            return { ...item, text: res.text };
          }
          return item;
        }
        if (item.type === 'resource' && 'resource' in item && item.resource && typeof item.resource === 'object') {
          const resource = item.resource as Record<string, unknown>;
          if (typeof resource.text === 'string') {
            const res = scanStringWithRules(resource.text, rules, hits);
            if (res.redactedCount > 0) {
              total += res.redactedCount;
              return { ...item, resource: { ...resource, text: res.text } };
            }
          }
        }
        return item;
      })
    : result.content;

  let structuredContent = result.structuredContent;
  if (structuredContent !== undefined) {
    const scanned = scanUnknownValue(structuredContent, rules, hits);
    if (scanned.redactedCount > 0) {
      total += scanned.redactedCount;
      structuredContent = scanned.value as Record<string, unknown>;
    }
  }

  const hitList = [...hits.values()];
  if (total === 0) {
    return { value: result, redactedCount: 0, hits: [] };
  }

  return {
    value: {
      ...result,
      content,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
      _meta: {
        ...result._meta,
        'platform/dlp': {
          redactedCount: total,
          rules: hitList.map((h) => h.ruleName),
        },
      },
    } as CallToolResult,
    redactedCount: total,
    hits: hitList,
  };
}

const SENSITIVE_KEY_RE = /(?:pass(?:word|wd)?|secret|token|api[-_]?key|private[-_]?key|auth(?:orization)?|cookie|credential|session)/i;

const PREVIEW_DLP_RULES = compileDlpRules({
  detectors: ['aws_keys', 'api_tokens', 'private_keys', 'jwt_tokens', 'db_credentials'],
  customPatterns: [] as DlpCustomPattern[],
});

/** Produces a bounded, secret-safe preview of tool arguments for approval UI and webhooks. */
export function sanitizeArgumentsPreview(
  args: Record<string, unknown>,
  maxStringLen = 240,
): Record<string, unknown> {
  const hits = new Map<string, DlpRuleHit>();
  const walk = (val: unknown, depth: number): unknown => {
    if (depth > 4) return '[...]';
    if (typeof val === 'string') {
      const redacted = scanStringWithRules(val, PREVIEW_DLP_RULES, hits).text;
      return redacted.length > maxStringLen ? `${redacted.slice(0, maxStringLen)}…` : redacted;
    }
    if (Array.isArray(val)) {
      const sliced = val.slice(0, 12).map((item) => walk(item, depth + 1));
      if (val.length > 12) sliced.push(`…(+${val.length - 12} items)`);
      return sliced;
    }
    if (val && typeof val === 'object') {
      const out: Record<string, unknown> = {};
      const entries = Object.entries(val as Record<string, unknown>).slice(0, 24);
      for (const [key, v] of entries) {
        if (SENSITIVE_KEY_RE.test(key)) {
          out[key] = '[REDACTED]';
        } else {
          out[key] = walk(v, depth + 1);
        }
      }
      return out;
    }
    return val;
  };
  return walk(args, 0) as Record<string, unknown>;
}
