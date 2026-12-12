# Stage 5C.2 native-Windows handoff (not WSL, not a container).
# Run in PowerShell 7 with the pinned DSH 0.2.2-rc.5 host installed.
param(
  [string]$DshBin = $env:DSH_BIN,
  [string]$Tarball = "$PSScriptRoot\..\..\..\dist\stage5c2\dsh-plugin-multi-root-workspace-0.2.0-stage5c2.tgz"
)
$ErrorActionPreference = 'Stop'
if (-not $DshBin) { throw 'set DSH_BIN to the pinned dsh executable' }
$root = Resolve-Path "$PSScriptRoot\..\..\.."
$run = Join-Path $root '.dsh-smoke\stage5c2\windows-native'
$homeDir = Join-Path $run 'home'
$dshHome = Join-Path $env:TEMP ('s5c2-win-' + [guid]::NewGuid().ToString('N'))
$profileDir = Join-Path $dshHome 'profiles\p'
New-Item -ItemType Directory -Force -Path $homeDir,$dshHome,$profileDir,"$run\control","$run\logs","$run\roots\primary","$run\roots\extra","$run\roots\deny" | Out-Null
$env:HOME = $homeDir; $env:DSH_HOME = $dshHome; $env:STAGE5C2_LOG_DIR = "$run\logs"
'{ "name":"dsh-profile-p","private":true,"dependencies":{},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base"]}} }' | Set-Content -Encoding utf8 (Join-Path $profileDir 'package.json')
"# windows handoff`n[]" | Set-Content -Encoding utf8 (Join-Path $profileDir 'cordis.patch.yml')
"packages:`n  - .`n`nnodeLinker: hoisted`nautoInstallPeers: false`n" | Set-Content -Encoding utf8 (Join-Path $profileDir 'pnpm-workspace.yaml')
Push-Location $dshHome
try { & $DshBin plugin --profile p add $Tarball } finally { Pop-Location }
$manifest = Get-Content (Join-Path $profileDir 'package.json') -Raw | ConvertFrom-Json
$manifest.dsh.profile.bundles = @('@deepseek-ai/dsh-base','dsh-plugin-multi-root-workspace')
$manifest | ConvertTo-Json -Depth 8 | Set-Content -Encoding utf8 (Join-Path $profileDir 'package.json')
'primary' | Set-Content (Join-Path $run 'roots\primary\p.txt'); 'extra' | Set-Content (Join-Path $run 'roots\extra\e.txt'); 'deny' | Set-Content (Join-Path $run 'roots\deny\d.txt')
$hostJob = Start-Process -FilePath node -ArgumentList @("$root\evidence\stage5c2\harness\run-host.mjs","--home",$dshHome,"--profile","p","--control","$run\control","--dsh-bin",$DshBin) -PassThru -RedirectStandardOutput "$run\logs\host.log" -RedirectStandardError "$run\logs\host.err"
for ($i=0; $i -lt 60 -and -not (Test-Path "$run\control\ready.json"); $i++) { Start-Sleep -Seconds 1 }
$send = { param($json) & node "$root\evidence\stage5c2\harness\control-send.mjs" "$run\control" $json }
& $send ('{"op":"agent-create","sessionId":"w1","cwd":"' + ($run -replace '\\','/') + '/roots/primary"}')
& $send ('{"op":"mgmt","mgmtOp":"grant","args":{"path":"' + ($run -replace '\\','/') + '/roots/extra","access":"read-write"}}')
& $send ('{"op":"tool","sessionId":"w1","name":"write","args":{"file_path":"' + ($run -replace '\\','/') + '/roots/extra/windows.txt","content":"windows"}}')
& $send ('{"op":"tool","sessionId":"w1","name":"write","args":{"file_path":"' + ($run -replace '\\','/') + '/roots/deny/windows.txt","content":"no"}}')
& $send ('{"op":"mgmt","mgmtOp":"revoke","args":{"path":"' + ($run -replace '\\','/') + '/roots/extra"}}')
Stop-Process -Id $hostJob.Id -Force -ErrorAction SilentlyContinue
Write-Output "WINDOWS_NATIVE_RUN=$run"; Write-Output "WINDOWS_NATIVE_DSH_HOME=$dshHome"
