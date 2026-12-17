param(
  [Parameter(Mandatory=$true)][string]$PlaywrightModule,
  [switch]$SkipBuild,
  [switch]$KeepRunning,
  [switch]$Persistence,
  [switch]$EditRestart,
  [switch]$EditPasteOnly
)
$ErrorActionPreference = 'Stop'
$chatRepo = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $chatRepo
$chatFixtureOutput = if ($Persistence) { 'output/playwright/chat-lifecycle/persistence' } elseif ($EditPasteOnly) { 'output/playwright/chat-lifecycle/edit-paste' } else { 'output/playwright/chat-lifecycle' }
$chatOutput = Join-Path $chatRepo $chatFixtureOutput
New-Item -ItemType Directory -Path $chatOutput -Force | Out-Null
$chatTarget = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $chatRepo 'src-tauri/target' }
if (-not [IO.Path]::IsPathRooted($chatTarget)) { $chatTarget = Join-Path $chatRepo $chatTarget }
$chatExecutable = [IO.Path]::GetFullPath((Join-Path $chatTarget 'debug/tauri-appkokoro-engine.exe'))
# Stop only this fixture's recorded executable/command, never arbitrary PID reuse.
foreach ($chatPidFile in @('app.pid','fixture.pid')) {
  $chatPidPath = Join-Path $chatOutput $chatPidFile
  if (Test-Path -LiteralPath $chatPidPath) {
    $chatPrevious = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + [int](Get-Content -LiteralPath $chatPidPath))
    if ($chatPrevious -and ($chatPrevious.ExecutablePath -eq $chatExecutable -or $chatPrevious.CommandLine -like '*scripts/chat-lifecycle-model-fixture.mjs*')) { Stop-Process -Id $chatPrevious.ProcessId }
  }
}
$chatRun = Get-Date -Format 'yyyyMMdd-HHmmss'
foreach ($chatArtifact in @('native-report.json','persistence-report.json','controlled-model-calls.json','recovery-report.json','recovery-model-calls.json','recovery-check.log','edit-restart-report.json','run-info.json')) {
  $chatSource = Join-Path $chatOutput $chatArtifact
  if (Test-Path -LiteralPath $chatSource) { Copy-Item -LiteralPath $chatSource -Destination (Join-Path $chatOutput ($chatRun + '-previous-' + $chatArtifact)) }
}
$env:TAURI_CONFIG = Get-Content -Raw (Join-Path $PSScriptRoot 'chat-lifecycle.tauri.conf.json')
if (-not $SkipBuild) {
  cargo build --manifest-path src-tauri/Cargo.toml *> (Join-Path $chatOutput 'build.log')
  if ($LASTEXITCODE -ne 0) { throw 'Isolated native build failed; see build.log' }
}
$env:KOKORO_TEST_DATA_ROOT = Join-Path $chatOutput ('data-' + $chatRun)
$env:KOKORO_CHAT_LIFECYCLE_TEST_PREPARATION = '1'
$env:KOKORO_CHAT_PREPARATION_TIMEOUT_SECS = '6'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $env:TEMP ('kokoro-chat-validation-' + $chatRun)
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=19333'
$env:PLAYWRIGHT_MODULE = $PlaywrightModule
$chatData = Join-Path $env:KOKORO_TEST_DATA_ROOT 'com.chyin.kokoro'
New-Item -ItemType Directory -Path $chatData -Force | Out-Null
# This isolated fixture exercises returning-user startup. Consent and refusal
# are tested independently in the native license_acceptance module.
$terms = [IO.File]::ReadAllText((Join-Path $chatRepo 'src-tauri/resources/EULA.txt')).Replace("`r`n", "`n")
$digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($terms))).ToLowerInvariant()
@{ sha256=$digest; accepted_at=1; app_version='fixture' } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $chatData 'license-acceptance.json') -Encoding utf8NoBOM
@{ active_provider='fixture'; system_provider='fixture'; providers=@(@{ id='fixture'; provider_type='openai'; enabled=$true; supports_native_tools=$true; api_key='controlled-fixture'; base_url='http://127.0.0.1:19334/v1'; model='controlled-sse'; extra=@{} }) } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $chatData 'llm_config.json') -Encoding utf8
'{"enabled":false}' | Set-Content -LiteralPath (Join-Path $chatData 'proactive_enabled.json') -Encoding utf8
$chatVite = $null
if (-not (Get-NetTCPConnection -LocalPort 1420 -State Listen -ErrorAction SilentlyContinue)) {
  $chatVite = Start-Process -FilePath (Get-Command node).Source -ArgumentList 'node_modules/vite/bin/vite.js' -WorkingDirectory $chatRepo -WindowStyle Hidden -RedirectStandardOutput (Join-Path $chatOutput 'vite.log') -RedirectStandardError (Join-Path $chatOutput 'vite.stderr.log') -PassThru
  $chatVite.Id | Set-Content -LiteralPath (Join-Path $chatOutput 'vite.pid')
}
$chatModel = Start-Process -FilePath (Get-Command node).Source -ArgumentList 'scripts/chat-lifecycle-model-fixture.mjs',$chatFixtureOutput -WorkingDirectory $chatRepo -WindowStyle Hidden -RedirectStandardOutput (Join-Path $chatOutput 'model.log') -RedirectStandardError (Join-Path $chatOutput 'model.stderr.log') -PassThru
$chatModel.Id | Set-Content -LiteralPath (Join-Path $chatOutput 'fixture.pid')
$chatApp = Start-Process -FilePath $chatExecutable -WorkingDirectory $chatRepo -WindowStyle Hidden -RedirectStandardOutput (Join-Path $chatOutput 'app.stdout.log') -RedirectStandardError (Join-Path $chatOutput 'app.stderr.log') -PassThru
$chatApp.Id | Set-Content -LiteralPath (Join-Path $chatOutput 'app.pid')
Get-FileHash -LiteralPath $chatExecutable | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $chatOutput 'executable.json')
$chatRunInfo = @{ run=$chatRun; dataRoot=$env:KOKORO_TEST_DATA_ROOT; webviewProfile=$env:WEBVIEW2_USER_DATA_FOLDER; appPid=$chatApp.Id; fixturePid=$chatModel.Id }
$chatRunInfo | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $chatOutput 'run-info.json')
function Wait-ChatDebugPort([bool]$Listening) {
  $chatDeadline = (Get-Date).AddSeconds(30)
  while ([bool](Get-NetTCPConnection -LocalPort 19333 -State Listen -ErrorAction SilentlyContinue) -ne $Listening) {
    if ((Get-Date) -gt $chatDeadline) { throw "Timed out waiting for WebView2 CDP listening state $Listening" }
    Start-Sleep -Milliseconds 100
  }
}
try {
  Wait-ChatDebugPort $true
  $chatCheck = if ($Persistence) { 'scripts/chat-persistence-native-check.mjs' } else { 'scripts/chat-lifecycle-native-check.mjs' }
  $chatCheckArgs = @($chatCheck, $chatOutput)
  if (-not $Persistence) {
    if ($EditPasteOnly) { $chatCheckArgs += '--edit-paste-only' }
    elseif ($EditRestart) { $chatCheckArgs += '--edit-restart' }
  }
  node @chatCheckArgs *> (Join-Path $chatOutput 'native-check.log')
  if ($LASTEXITCODE -ne 0) { Get-Content -Tail 80 (Join-Path $chatOutput 'native-check.log'); throw 'Native assertions failed; see the report in the validation output directory' }
  Get-Content -LiteralPath (Join-Path $chatOutput 'native-check.log')
  if ($Persistence) {
    node 'scripts/chat-persistence-recovery-check.mjs' $chatOutput *> (Join-Path $chatOutput 'recovery-check.log')
    if ($LASTEXITCODE -ne 0) { Get-Content -Tail 80 (Join-Path $chatOutput 'recovery-check.log'); throw 'Native recovery assertions failed; see recovery-report.json' }
    Get-Content -LiteralPath (Join-Path $chatOutput 'recovery-check.log')
  } elseif ($EditRestart -and -not $EditPasteOnly) {
    Stop-Process -InputObject $chatApp
    if (-not $chatApp.WaitForExit(30000)) { throw 'Native app process did not exit before restart' }
    Wait-ChatDebugPort $false
    $chatApp = Start-Process -FilePath $chatExecutable -WorkingDirectory $chatRepo -WindowStyle Hidden -RedirectStandardOutput (Join-Path $chatOutput 'app-restarted.stdout.log') -RedirectStandardError (Join-Path $chatOutput 'app-restarted.stderr.log') -PassThru
    $chatApp.Id | Set-Content -LiteralPath (Join-Path $chatOutput 'app.pid')
    $chatRunInfo.restartedAppPid = $chatApp.Id
    $chatRunInfo | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $chatOutput 'run-info.json')
    Wait-ChatDebugPort $true
    node 'scripts/chat-lifecycle-edit-restart-check.mjs' $chatOutput *> (Join-Path $chatOutput 'edit-restart-check.log')
    if ($LASTEXITCODE -ne 0) { Get-Content -Tail 80 (Join-Path $chatOutput 'edit-restart-check.log'); throw 'Native edit restart assertion failed; see edit-restart-report.json' }
    Get-Content -LiteralPath (Join-Path $chatOutput 'edit-restart-check.log')
  }
} finally {
  if (-not $KeepRunning) {
    Stop-Process -Id $chatApp.Id,$chatModel.Id -ErrorAction SilentlyContinue
    if ($chatVite) { Stop-Process -Id $chatVite.Id -ErrorAction SilentlyContinue }
  }
}
