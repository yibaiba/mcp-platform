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
  const secrets = [
    ...(config.sensitiveArguments ?? []).map((index) => config.args[index]),
    ...Object.values(config.headers),
    ...Object.values(config.env),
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
    .replace(/([?&](?:code|token|key|state|client_secret|access_token)=)[^&\s]+/gi, '$1[redacted]')
    .replace(/(\bauthorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s,;]+/gi, '$1[redacted]')
    .replace(/(\bbearer\s+)[^\s,;]+/gi, '$1[redacted]');
}

export function redactConnectionError(error: unknown, config: ConnectionInput) {
  return redactConnectionText(errorMessage(error), config);
}
