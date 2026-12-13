#!/usr/bin/env node
/**
 * Codex Auto Router 跨平台通用安装 / 卸载器（v0.8.0）
 * - 优先自动查找全局 codex CLI 或 Codex Desktop App 内置 codex 二进制执行官方插件安装
 * - 若本机完全未安装任何 codex CLI，自动走「无 CLI 直装模式」：
 *   写入 ~/.agents/plugins/marketplace.json、同步插件缓存并安全启用 ~/.codex/config.toml
 *
 * 用法：
 *   node scripts/install.mjs             # 自动安装/刷新
 *   node scripts/install.mjs --no-cli    # 强制测试无 CLI 直装模式
 *   node scripts/install.mjs --uninstall # 卸载
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { getCodexHome } from '../server/config.mjs';
import { resolveCodexExecutable } from '../server/catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const PLUGIN_NAME = 'codex-auto-router';
const PLUGIN_ID = `${PLUGIN_NAME}@${PLUGIN_NAME}`;

const isUninstall = process.argv.includes('--uninstall');
const forceNoCli = process.argv.includes('--no-cli');

function readPluginVersion() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    return manifest.version || '0.8.0';
  } catch {
    return '0.8.0';
  }
}

function runCodex(execInfo, args) {
  return spawnSync(execInfo.command, args, {
    encoding: 'utf8',
    shell: execInfo.useShell,
    windowsHide: true,
    stdio: 'pipe',
  });
}

function copyDirClean(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function installWithoutCli() {
  const version = readPluginVersion();
  const codexHome = getCodexHome();
  const home = os.homedir();

  console.log('[codex-auto-router] 未检测到可用 codex CLI，启用「无 CLI 直装模式」...');

  // 1. 写入 ~/.agents/plugins/marketplace.json（保留已有条目）
  const mpPath = path.join(home, '.agents', 'plugins', 'marketplace.json');
  fs.mkdirSync(path.dirname(mpPath), { recursive: true });
  let mp = { name: 'local-plugins', interface: { displayName: 'Local Plugins' }, plugins: [] };
  if (fs.existsSync(mpPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(mpPath, 'utf8'));
      if (existing && typeof existing === 'object') {
        mp = { ...mp, ...existing, plugins: Array.isArray(existing.plugins) ? existing.plugins : [] };
      }
    } catch {}
  }

  const pluginEntry = {
    name: PLUGIN_NAME,
    source: { source: 'local', path: PLUGIN_ROOT },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Productivity',
  };
  const idx = mp.plugins.findIndex((p) => p && p.name === PLUGIN_NAME);
  if (idx >= 0) mp.plugins[idx] = pluginEntry;
  else mp.plugins.push(pluginEntry);
  fs.writeFileSync(mpPath, JSON.stringify(mp, null, 2) + '\n', 'utf8');
  console.log(`  ✔ 已更新 ${mpPath}`);

  // 2. 同步插件缓存到 ~/.codex/plugins/cache/codex-auto-router/codex-auto-router/<version>
  const cacheDir = path.join(codexHome, 'plugins', 'cache', PLUGIN_NAME, PLUGIN_NAME, version);
  copyDirClean(PLUGIN_ROOT, cacheDir);
  console.log(`  ✔ 已同步插件缓存 ${cacheDir}`);

  // 3. 安全更新 ~/.codex/config.toml（先备份，再确保注册 marketplace 与启用插件）
  const configTomlPath = path.join(codexHome, 'config.toml');
  fs.mkdirSync(codexHome, { recursive: true });
  let toml = fs.existsSync(configTomlPath) ? fs.readFileSync(configTomlPath, 'utf8') : '';
  if (toml) {
    fs.writeFileSync(`${configTomlPath}.before-auto-router.bak`, toml, 'utf8');
  }

  const escapedSource = PLUGIN_ROOT.replace(/'/g, "''");
  const mpSectionRe = /\[marketplaces\.codex-auto-router\][\s\S]*?(?=\r?\n\[|$)/;
  const mpBlock = `[marketplaces.codex-auto-router]\nsource_type = "local"\nsource = '${escapedSource}'`;
  if (mpSectionRe.test(toml)) {
    toml = toml.replace(mpSectionRe, mpBlock);
  } else {
    toml = `${toml.trimEnd()}\n\n${mpBlock}\n`;
  }

  const pluginSectionRe = /\[plugins\."codex-auto-router@codex-auto-router"\][\s\S]*?(?=\r?\n\[|$)/;
  const pluginBlock = `[plugins."codex-auto-router@codex-auto-router"]\nenabled = true`;
  if (pluginSectionRe.test(toml)) {
    toml = toml.replace(pluginSectionRe, pluginBlock);
  } else {
    toml = `${toml.trimEnd()}\n\n${pluginBlock}\n`;
  }

  fs.writeFileSync(configTomlPath, toml, 'utf8');
  console.log(`  ✔ 已启用 ${configTomlPath} 中的插件配置`);
  console.log('\n[完成] 无 CLI 直装成功！重启 Codex Desktop App 即可生效。');
}

function uninstallWithoutCli() {
  const codexHome = getCodexHome();
  const home = os.homedir();

  const mpPath = path.join(home, '.agents', 'plugins', 'marketplace.json');
  if (fs.existsSync(mpPath)) {
    try {
      const mp = JSON.parse(fs.readFileSync(mpPath, 'utf8'));
      if (Array.isArray(mp.plugins)) {
        mp.plugins = mp.plugins.filter((p) => p?.name !== PLUGIN_NAME);
        fs.writeFileSync(mpPath, JSON.stringify(mp, null, 2) + '\n', 'utf8');
      }
    } catch {}
  }

  const configTomlPath = path.join(codexHome, 'config.toml');
  if (fs.existsSync(configTomlPath)) {
    let toml = fs.readFileSync(configTomlPath, 'utf8');
    toml = toml.replace(/\r?\n?\[marketplaces\.codex-auto-router\][\s\S]*?(?=\r?\n\[|$)/g, '');
    toml = toml.replace(/\r?\n?\[plugins\."codex-auto-router@codex-auto-router"\][\s\S]*?(?=\r?\n\[|$)/g, '');
    fs.writeFileSync(configTomlPath, toml.trimEnd() + '\n', 'utf8');
  }
  console.log('[完成] 已清理本地无 CLI 插件注册（~/.codex/auto-router/ 个人配置已保留）。');
}

function main() {
  const execInfo = forceNoCli ? null : resolveCodexExecutable(null);

  if (isUninstall) {
    if (execInfo) {
      console.log(`[codex-auto-router] 使用 ${execInfo.command} (${execInfo.source}) 卸载插件...`);
      runCodex(execInfo, ['plugin', 'remove', PLUGIN_ID]);
      runCodex(execInfo, ['plugin', 'marketplace', 'remove', PLUGIN_NAME]);
      console.log('[完成] 已通过 Codex 卸载 codex-auto-router。');
    } else {
      uninstallWithoutCli();
    }
    return;
  }

  console.log(`[codex-auto-router] 插件目录: ${PLUGIN_ROOT}`);
  if (execInfo) {
    console.log(`[codex-auto-router] 检测到 Codex 二进制 (${execInfo.source}): ${execInfo.command}`);
    runCodex(execInfo, ['plugin', 'marketplace', 'remove', PLUGIN_NAME]);
    const r1 = runCodex(execInfo, ['plugin', 'marketplace', 'add', PLUGIN_ROOT]);
    if (r1.stdout) process.stdout.write(r1.stdout);
    if (r1.status === 0) {
      runCodex(execInfo, ['plugin', 'remove', PLUGIN_ID]);
      const r2 = runCodex(execInfo, ['plugin', 'add', PLUGIN_ID]);
      if (r2.stdout) process.stdout.write(r2.stdout);
      if (r2.status === 0) {
        console.log('\n[完成] codex-auto-router 已安装！在 Codex CLI 或 Desktop App 中即可使用。');
        return;
      }
      if (r2.stderr) process.stderr.write(r2.stderr);
    } else if (r1.stderr) {
      process.stderr.write(r1.stderr);
    }
    console.log('[codex-auto-router] CLI 安装未完成，自动回退到「无 CLI 直装模式」...');
  }

  installWithoutCli();
}

main();
