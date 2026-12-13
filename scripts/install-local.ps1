<#
.SYNOPSIS
  将 codex-auto-router 本地注册并安装到本机 Codex（CLI + Desktop App 通用）。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$PluginRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

Write-Host "[codex-auto-router] 插件目录: $PluginRoot" -ForegroundColor Cyan

# 检查 codex CLI 是否可用
if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
    throw "未找到 codex 命令，请先确认已安装 Codex CLI 并加入 PATH。"
}

# 1. 注册本地 marketplace（如已存在先移除再重新添加，保证路径最新）
Write-Host "[1/2] 注册本地 marketplace: codex-auto-router ..." -ForegroundColor Yellow
$ErrorActionPreference = 'Continue'
codex plugin marketplace remove codex-auto-router 2>$null | Out-Null
$ErrorActionPreference = 'Stop'
codex plugin marketplace add "$PluginRoot"
if ($LASTEXITCODE -ne 0) {
    throw "注册本地 marketplace 失败，退出码: $LASTEXITCODE"
}

# 2. 安装/刷新插件
Write-Host "[2/2] 安装插件: codex-auto-router@codex-auto-router ..." -ForegroundColor Yellow
$ErrorActionPreference = 'Continue'
codex plugin remove codex-auto-router@codex-auto-router 2>$null | Out-Null
$ErrorActionPreference = 'Stop'
codex plugin add codex-auto-router@codex-auto-router
if ($LASTEXITCODE -ne 0) {
    throw "安装插件失败，退出码: $LASTEXITCODE"
}

Write-Host ""
Write-Host "[完成] codex-auto-router 已安装！可在 Codex CLI 或 Desktop App 中新开会话使用。" -ForegroundColor Green
Write-Host "提示：首次触发 UserPromptSubmit Hook 时，Codex 可能会提示确认信任 Hook，允许即可。" -ForegroundColor Gray
