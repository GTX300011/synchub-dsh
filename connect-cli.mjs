#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ConnectionError, parseAuthorizationConfig, verifyConnection } from './connect.mjs';

const HELP = `SyncHub DSH connection check

Usage:
  node connect-cli.mjs --config-file <path> [--json]
  node connect-cli.mjs --config '<pasted authorization JSON>' [--json]
  node connect-cli.mjs --server https://sync.example.com --token shk_... [--json]

Options:
  --server <url>          SyncHub base URL (domain)
  --token <device token>  Device token, never printed or written to config
  --config <text>         Pasted authorization config (JSON or synchub-connect:<base64url>)
  --config-file <path>    Read authorization config from a file
  --allow-insecure-http   Allow plain HTTP for non-loopback LAN development
  --timeout-ms <ms>       Network timeout (default 10000)
  --json                  Print machine-readable result
  --help                  Show this help
`;

function parseArgs(argv) {
  const options = { json: false, allowInsecureHttp: false, timeoutMs: 10_000 };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const next = () => {
      if (index + 1 >= argv.length) throw new ConnectionError(`参数 ${arg} 缺少值。`, { code: 'usage_error', stage: 'cli' });
      return argv[++index];
    };
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--allow-insecure-http') options.allowInsecureHttp = true;
    else if (arg === '--server') options.server = next();
    else if (arg === '--token') options.token = next();
    else if (arg === '--config') options.config = next();
    else if (arg === '--config-file') options.configFile = next();
    else if (arg === '--timeout-ms') {
      options.timeoutMs = Number(next());
      if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
        throw new ConnectionError('--timeout-ms 必须是正数。', { code: 'usage_error', stage: 'cli' });
      }
    } else {
      throw new ConnectionError(`未知参数：${arg}`, { code: 'usage_error', stage: 'cli' });
    }
  }
  return options;
}

export async function runCli(argv, { fetchImpl = globalThis.fetch, stdout = console.log, stderr = console.error } = {}) {
  let options;
  try { options = parseArgs(argv); } catch (error) { stderr(`参数错误：${error.message}`); return 2; }
  if (options.help) { stdout(HELP.trimEnd()); return 0; }
  const hasManual = options.server !== undefined || options.token !== undefined;
  const hasConfig = options.config !== undefined || options.configFile !== undefined;
  if (hasManual && hasConfig) { stderr('请选择粘贴授权配置，或手填域名和令牌，不要同时提供。'); return 2; }
  if (!hasManual && !hasConfig) { stderr(HELP.trimEnd()); return 2; }
  try {
    let configText = options.config;
    if (options.configFile !== undefined) {
      try { configText = fs.readFileSync(options.configFile, 'utf8'); } catch (error) {
        throw new ConnectionError(`无法读取授权配置文件：${error.message}`, { code: 'config_file_error', stage: 'config' });
      }
    }
    if (hasConfig) {
      // Validate the pasted config (including its checksum) before any request.
      parseAuthorizationConfig(configText, { allowInsecureHttp: options.allowInsecureHttp });
    }
    const result = await verifyConnection({
      configText: hasConfig ? configText : undefined,
      serverUrl: hasManual ? options.server : undefined,
      token: hasManual ? options.token : undefined,
      fetchImpl, timeoutMs: options.timeoutMs, allowInsecureHttp: options.allowInsecureHttp,
    });
    if (options.json) {
      stdout(JSON.stringify(result, null, 2));
    } else {
      stdout(`已连接 · ${result.instance.name} / ${result.device.name} (${result.device.id})`);
      stdout(`服务地址：${result.server}`);
      stdout(`实例 ID：${result.instance.id} · 协议 v${result.protocol}`);
      if (result.checksum) stdout('授权配置校验和：通过');
    }
    return 0;
  } catch (error) {
    if (error instanceof ConnectionError) {
      stderr(`连接失败 [${error.code}]：${error.message}`);
      return 1;
    }
    stderr(`连接失败：${error?.message ?? String(error)}`);
    return 1;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  process.exitCode = await runCli(process.argv.slice(2));
}
