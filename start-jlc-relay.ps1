# 启动 jlcmcp relay (gateway) 中继服务，监听 127.0.0.1:18800/ws/bridge
# 用法：在 jlcmcp 目录下执行  .\start-jlc-relay.ps1
$ErrorActionPreference = 'Stop'
$relayPath = Join-Path $PSScriptRoot 'relay.js'
if (-not (Test-Path $relayPath)) {
    Write-Error "找不到 relay.js: $relayPath"
    exit 1
}
Write-Host "启动 jlcmcp relay (gateway) ...  保持窗口打开，Ctrl+C 退出"
& node $relayPath
