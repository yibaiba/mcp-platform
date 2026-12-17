import type { ConnectionInput } from '@platform/contracts';
import { errorMessage } from '../../shared/errors.js';

export function redactConnectionText(message: string, config: ConnectionInput) {
  let result = message.replace(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[redacted]',
  );
  const sshKeyLines = [config.ssh?.privateKey, config.sftp?.privateKey]
    .filter((value): value is string => Boolean(value))
    .flatMap((key) =>
      key
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length >= 12),
    );
  const urlQuerySecrets: string[] = [];
  if (config.url) {
    try {
      const parsed = new URL(config.url);
      if (parsed.search.length > 1) urlQuerySecrets.push(parsed.search.slice(1));
      for (const [, val] of parsed.searchParams) {
        if (val.length >= 4) urlQuerySecrets.push(val);
      }
      if (parsed.password) urlQuerySecrets.push(parsed.password);
    } catch {
      /* ignore unparseable url */
    }
  }
  const secrets = [
    ...(config.sensitiveArguments ?? []).map((index) => config.args[index]),
    ...Object.values(config.headers),
    ...Object.values(config.env),
    ...urlQuerySecrets,
    config.oauth?.clientSecret,
    config.ssh?.privateKey,
    config.sftp?.privateKey,
    ...sshKeyLines,
    ...Object.values(config.openapi?.credentials ?? {}).flatMap((credential) => [
      credential.value,
      credential.password,
      credential.clientSecret,
    ]),
  ]
    .filter((value): value is string => Boolean(value))
    .sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    if (secret) result = result.replaceAll(secret, '[redacted]');
  }
  return result
    .replace(
      /([?&](?:code|token|key|state|client_secret|access_token|refresh_token|api[-_]?key|apikey|access[-_]?key|secret|pass(?:word)?|pwd|auth|sig|signature|session|x-api-key)=)[^&\s]+/gi,
      '$1[redacted]',
    )
    .replace(/(\bauthorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s,;]+/gi, '$1[redacted]')
    .replace(/(\bbearer\s+)[^\s,;]+/gi, '$1[redacted]');
}

export function redactConnectionError(error: unknown, config: ConnectionInput) {
  return redactConnectionText(errorMessage(error), config);
}
