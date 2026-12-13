<#
.SYNOPSIS
  从本机 Codex 卸载 codex-auto-router 插件并移除本地 marketplace 注册。
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

if (-not (Get-Command codex -ErrorAction SilentlyContinue)) {
    throw "未找到 codex 命令。"
}

Write-Host "[1/2] 卸载插件 codex-auto-router@codex-auto-router ..." -ForegroundColor Yellow
codex plugin remove codex-auto-router@codex-auto-router 2>$null

Write-Host "[2/2] 移除本地 marketplace codex-auto-router ..." -ForegroundColor Yellow
codex plugin marketplace remove codex-auto-router 2>$null

Write-Host "[完成] 已从 Codex 卸载 codex-auto-router（用户配置 ~/.codex/auto-router/ 已保留）。" -ForegroundColor Green
