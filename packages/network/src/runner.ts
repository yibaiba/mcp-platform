import type { PackageCommand, PackageSpec } from './sources.js';
type Ecosystem = PackageSpec['ecosystem'];
type SourceArgument = { index: number; inline: boolean; value?: string; flag: string };
const runners: Record<string, { ecosystem: Ecosystem; prefix: string[] }> = {
  npx: { ecosystem: 'npm', prefix: [] },
  npm: { ecosystem: 'npm', prefix: ['exec'] },
  uvx: { ecosystem: 'pypi', prefix: [] },
  uv: { ecosystem: 'pypi', prefix: ['tool', 'run'] },
};
const packageFlags = new Set(['--package', '-p', '--from']);
const sourceFlags = new Set(['--registry', '--index-url', '--default-index', '-i']);
const switches = new Set(['-y', '--yes', '--no-install', '--no-cache', '--refresh', '--no-config']);
export function runner(input: PackageCommand) {
  const command = (input.command ?? '')
    .split(/[\\/]/)
    .at(-1)!
    .replace(/\.(exe|cmd)$/i, '');
  const definition = runners[command];
  if (!definition) return undefined;
  const args = input.args ?? [];
  const offset = definition.prefix.length;
  if (args.slice(0, offset).join(' ') !== definition.prefix.join(' ')) return undefined;
  return {
    ecosystem: definition.ecosystem,
    args: args.slice(offset),
    offset,
    interspersed: command === 'npm',
  };
}
function argumentAt(args: string[], index: number): SourceArgument {
  const arg = args[index]!;
  const separator = arg.indexOf('=');
  return separator < 0
    ? { index, inline: false, flag: arg, value: args[index + 1] }
    : { index, inline: true, flag: arg.slice(0, separator), value: arg.slice(separator + 1) };
}
function isSource(flag: string) {
  return sourceFlags.has(flag) || /^--@[\w.-]+:registry$/.test(flag);
}
function argumentsFor(args: string[], interspersed: boolean) {
  const candidates: { value: string; argIndex: number; inline: boolean; flag: string }[] = [];
  const sources = new Map<string, SourceArgument>();
  let positional: { value: string; argIndex: number } | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--') {
      if (!positional && args[index + 1] !== undefined) {
        positional = { value: args[index + 1]!, argIndex: index + 1 };
      }
      break;
    }
    if (!arg.startsWith('-')) {
      positional ??= { value: arg, argIndex: index };
      if (!interspersed) break;
      continue;
    }
    if (switches.has(arg)) continue;
    const value = argumentAt(args, index);
    if (packageFlags.has(value.flag)) {
      candidates.push({
        value: value.value ?? '',
        argIndex: value.inline ? index : index + 1,
        inline: value.inline,
        flag: value.flag,
      });
    } else if (isSource(value.flag)) {
      sources.set(value.flag, value);
    } else {
      return undefined;
    }
    if (!value.inline) index++;
  }
  return { candidates, positional, sources };
}
export function identifyPackage(input: PackageCommand): Omit<PackageSpec, 'source'> | undefined {
  const run = runner(input);
  if (!run) return undefined;
  const args = argumentsFor(run.args, run.interspersed);
  if (!args || args.candidates.length > 1) return undefined;
  const declared = args.candidates[0]?.value ?? args.positional?.value;
  if (!declared) return undefined;
  const spec = packageDeclaration(declared, run.ecosystem);
  if (input.registry?.distribution === 'package' && input.registry.identifier !== spec?.name)
    return undefined;
  return spec;
}
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
/**
 * Rewrites the single static npm/PyPI package declaration inside `input.args` to pin `nextVersion`.
 * Refuses ambiguous or non-static commands instead of mutating arbitrary shell arguments.
 */
export function rewritePackageVersion(input: PackageCommand, nextVersion: string) {
  const trimmed = nextVersion.trim();
  if (!SAFE_VERSION_RE.test(trimmed)) {
    throw new Error(`无效的目标版本号：${nextVersion}`);
  }
  const run = runner(input);
  if (!run) throw new Error('当前连接不是可自动升级的 npx / npm exec / uvx / uv tool run 命令');
  const parsed = argumentsFor(run.args, run.interspersed);
  if (!parsed || parsed.candidates.length > 1) {
    throw new Error('无法唯一定位要升级的包参数，请手动编辑连接参数');
  }
  const target = parsed.candidates[0]
    ? {
        raw: parsed.candidates[0].value,
        fullIndex: run.offset + parsed.candidates[0].argIndex,
        inline: parsed.candidates[0].inline,
        flag: parsed.candidates[0].flag,
      }
    : parsed.positional
      ? {
          raw: parsed.positional.value,
          fullIndex: run.offset + parsed.positional.argIndex,
          inline: false,
          flag: '',
        }
      : undefined;
  if (!target) throw new Error('未找到可升级的包声明参数');
  const spec = packageDeclaration(target.raw, run.ecosystem);
  if (!spec) throw new Error(`无法解析包声明：${target.raw}`);
  if (input.registry?.distribution === 'package' && input.registry.identifier !== spec.name) {
    throw new Error('连接注册表元数据与命令参数中的包名不一致，已拒绝自动改写');
  }
  const pinned =
    run.ecosystem === 'npm' ? `${spec.name}@${trimmed}` : `${spec.name}==${trimmed}`;
  const nextArgs = [...(input.args ?? [])];
  if (target.fullIndex < 0 || target.fullIndex >= nextArgs.length) {
    throw new Error('包参数索引越界，无法改写');
  }
  nextArgs[target.fullIndex] = target.inline ? `${target.flag}=${pinned}` : pinned;
  const nextRegistry = input.registry
    ? { ...input.registry, packageVersion: trimmed }
    : undefined;
  return {
    args: nextArgs,
    registry: nextRegistry,
    ecosystem: run.ecosystem,
    packageName: spec.name,
    previousVersion: spec.configured,
    nextVersion: trimmed,
  };
}
function packageDeclaration(declared: string, ecosystem: Ecosystem) {
  const pattern =
    ecosystem === 'npm'
      ? /^((?:@[\w.-]+\/)?[\w.-]+)(?:@([^\s/]+))?$/
      : /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:(==|>=|~=|<=|>|<|!=)([\w.!+*,-]+))?$/;
  const match = pattern.exec(declared);
  if (!match) return undefined;
  const configured =
    ecosystem === 'npm' ? (match[2] ?? 'latest') : match[2] ? match[2] + match[3] : '*';
  return { ecosystem, name: match[1]!, configured };
}
export function sourceArgument(input: PackageCommand, spec: Omit<PackageSpec, 'source'>) {
  const run = runner(input);
  if (!run) return undefined;
  const sources = argumentsFor(run.args, run.interspersed)?.sources;
  if (!sources) return undefined;
  const scoped = sources.get(`--${spec.name.split('/')[0]}:registry`);
  if (spec.ecosystem === 'npm') return scoped ?? sources.get('--registry');
  return [...sources.values()].filter((arg) => sourceFlags.has(arg.flag)).at(-1);
}
