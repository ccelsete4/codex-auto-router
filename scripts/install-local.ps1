<#
.SYNOPSIS
  将 codex-auto-router 安装到本机 Codex（自动适配：全局 CLI / Codex Desktop 内置二进制 / 无 CLI 直装模式）。
#>
[CmdletBinding()]
param(
    [switch]$NoCli
)

$ErrorActionPreference = 'Stop'
$Installer = Join-Path $PSScriptRoot 'install.mjs'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    throw "未找到 node 命令，请先安装 Node.js 18+。"
}

$nodeArgs = @($Installer)
if ($NoCli) { $nodeArgs += '--no-cli' }

& node @nodeArgs
if ($LASTEXITCODE -ne 0) {
    throw "安装失败，退出码: $LASTEXITCODE"
}
