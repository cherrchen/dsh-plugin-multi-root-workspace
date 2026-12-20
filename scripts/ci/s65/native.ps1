$ErrorActionPreference = 'Stop'
$info = @{}
# A runner's scratch volume can be NTFS without an active USN journal.
$info.tempVolume = [IO.Path]::GetPathRoot($env:TEMP)
$info.tempJournal = (fsutil usn queryjournal $info.tempVolume.Substring(0,2) | Out-String).Trim()
$info.systemJournal = (fsutil usn queryjournal C: | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Missing USN journal on system volume' }
$authority = New-Item -ItemType Directory 'C:/s65-authority'
"DSH_AUTHORITY_FIXTURE_ROOT=$($authority.FullName)" >> $env:GITHUB_ENV
if (!(Get-PSDrive D -ErrorAction SilentlyContinue)) {
  # The tests look specifically for D:. Only format the newly created VHD.
  $disk = Join-Path $env:RUNNER_TEMP 'cross-drive.vhdx'
  if (Test-Path $disk) { throw 'Expected a fresh disk path' }
  @("create vdisk file=`"$disk`" maximum=512 type=expandable", 'attach vdisk',
    'create partition primary', 'format fs=ntfs quick', 'assign letter=D') |
    Set-Content "$env:RUNNER_TEMP/disk.txt" -Encoding ascii
  diskpart /s "$env:RUNNER_TEMP/disk.txt"
  $info.diskpart = $LASTEXITCODE
}
$info.fixed = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object DeviceID)
$aliasPath = "$env:LOCALAPPDATA/Microsoft/WindowsApps/pwsh.exe"
if (!(Test-Path -LiteralPath $aliasPath)) {
  try {
    $bundle = "$env:RUNNER_TEMP/PowerShell.msixbundle"
    Invoke-WebRequest 'https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1.msixbundle' -OutFile $bundle
    if ((Get-FileHash $bundle).Hash -ne '5e53f222e28bd08af2bd8c9f604cbe626f2452c275a53a6925ea069d5cf2c637') {
      throw 'Unexpected MSIX digest'
    }
    Add-AppxPackage -Path $bundle
  } catch {
    $info.msixError = $_.Exception.Message
  }
}
$info.aliasPresent = Test-Path -LiteralPath $aliasPath
$info | ConvertTo-Json | Tee-Object "$env:RUNNER_TEMP/evidence/preconditions.json"
if ($info.diskpart -or $info.msixError) { throw 'Optional native prerequisite failed; see preconditions.json' }
