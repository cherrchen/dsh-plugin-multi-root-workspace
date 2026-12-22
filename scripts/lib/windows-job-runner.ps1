param([Parameter(Mandatory=$true)][string]$RequestPath)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class DshJob {
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS {
    public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
    public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
  }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public IntPtr PerProcessUserTimeLimit, PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct STARTUPINFO {
    public int cb;
    public string lpReserved, lpDesktop, lpTitle;
    public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public ushort wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION {
    public IntPtr hProcess, hThread;
    public uint dwProcessId, dwThreadId;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public UIntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szExeFile;
  }
  public struct ProcessInfo {
    public IntPtr Process, Thread;
    public uint ProcessId;
  }

  const uint CREATE_SUSPENDED = 0x00000004;
  const uint STARTF_USESTDHANDLES = 0x00000100;
  const uint TH32CS_SNAPPROCESS = 0x00000002;
  const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x00001000;
  const uint PROCESS_TERMINATE = 0x00000001;
  const uint SYNCHRONIZE = 0x00100000;
  const uint WAIT_TIMEOUT = 0x00000102;

  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcessW(string applicationName, StringBuilder commandLine, IntPtr processAttributes,
    IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory,
    ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32 entry);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr sourceHandle, IntPtr targetProcess,
    out IntPtr targetHandle, uint desiredAccess, bool inheritHandle, uint options);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern IntPtr GetCurrentProcess();

  public static IntPtr Create() {
    var job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) throw new Win32Exception();
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    int size = Marshal.SizeOf(info);
    var buffer = Marshal.AllocHGlobal(size);
    try {
      Marshal.StructureToPtr(info, buffer, false);
      if (!SetInformationJobObject(job, 9, buffer, (uint)size)) throw new Win32Exception();
    } catch {
      CloseHandle(job);
      throw;
    }
    return job;
  }
  public static ProcessInfo StartSuspended(string executable, string arguments, string workingDirectory) {
    var commandLine = new StringBuilder(Quote(executable) + " " + arguments);
    var startup = new STARTUPINFO();
    startup.cb = Marshal.SizeOf(startup);
    startup.dwFlags = STARTF_USESTDHANDLES;
    startup.hStdInput = GetStdHandle(-10);
    startup.hStdOutput = GetStdHandle(-11);
    startup.hStdError = GetStdHandle(-12);
    PROCESS_INFORMATION information;
    if (!CreateProcessW(null, commandLine, IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED,
      IntPtr.Zero, workingDirectory, ref startup, out information)) throw new Win32Exception();
    return new ProcessInfo { Process = information.hProcess, Thread = information.hThread, ProcessId = information.dwProcessId };
  }
  public static void Assign(IntPtr job, IntPtr process) {
    if (!AssignProcessToJobObject(job, process)) throw new Win32Exception();
  }
  public static void Resume(IntPtr thread) {
    if (ResumeThread(thread) == UInt32.MaxValue) throw new Win32Exception();
  }
  public static void Kill(IntPtr job) {
    if (!TerminateJobObject(job, 124)) throw new Win32Exception();
  }
  public static void KillProcess(IntPtr process) {
    if (!TerminateProcess(process, 124)) throw new Win32Exception();
  }
  public static void CloseThread(IntPtr thread) { CloseHandle(thread); }
  public static void Close(IntPtr handle) {
    if (!CloseHandle(handle)) throw new Win32Exception();
  }
  public static bool Wait(IntPtr handle, int milliseconds) {
    uint result = WaitForSingleObject(handle, (uint)milliseconds);
    if (result == WAIT_TIMEOUT) return false;
    if (result != 0) throw new Win32Exception();
    return true;
  }
  public static int ExitCode(IntPtr process) {
    uint code;
    if (!GetExitCodeProcess(process, out code)) throw new Win32Exception();
    return unchecked((int)code);
  }
  public static string Quote(string value) {
    if (value.Length > 0 && value.IndexOfAny(new [] {' ', '\t', '"'}) < 0) return value;
    var result = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in value) {
      if (c == '\\') { slashes++; continue; }
      if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); slashes = 0; continue; }
      result.Append('\\', slashes); slashes = 0; result.Append(c);
    }
    result.Append('\\', slashes * 2); result.Append('"');
    return result.ToString();
  }

  public sealed class Tracker {
    readonly Dictionary<uint, IntPtr> handles = new Dictionary<uint, IntPtr>();
    public int Count { get { return handles.Count; } }
    public void Add(IntPtr process, uint processId) {
      IntPtr duplicate;
      if (!DuplicateHandle(GetCurrentProcess(), process, GetCurrentProcess(), out duplicate, 0, false, 2)) throw new Win32Exception();
      handles[processId] = duplicate;
    }
    public void Refresh(IntPtr job) {
      IntPtr snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      if (snapshot == new IntPtr(-1)) throw new Win32Exception();
      try {
        var entry = new PROCESSENTRY32();
        entry.dwSize = (uint)Marshal.SizeOf(entry);
        if (!Process32FirstW(snapshot, ref entry)) {
          int error = Marshal.GetLastWin32Error();
          if (error == 18) return; // ERROR_NO_MORE_FILES
          throw new Win32Exception(error);
        }
        do {
          if (entry.th32ProcessID == 0) continue;
          IntPtr process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, false, entry.th32ProcessID);
          if (process == IntPtr.Zero) {
            int openError = Marshal.GetLastWin32Error();
            IntPtr existing;
            if (openError == 5 && handles.TryGetValue(entry.th32ProcessID, out existing)) {
              uint waited = WaitForSingleObject(existing, 0);
              if (waited != WAIT_TIMEOUT && waited != 0) throw new Win32Exception();
              continue;
            }
            continue;
          }
          try {
            bool member;
            if (!IsProcessInJob(process, job, out member)) throw new Win32Exception();
            if (!member) continue;
            IntPtr existing;
            if (handles.TryGetValue(entry.th32ProcessID, out existing)) {
              uint waited = WaitForSingleObject(existing, 0);
              if (waited != WAIT_TIMEOUT && waited != 0) throw new Win32Exception();
              continue;
            }
            IntPtr duplicate;
            if (!DuplicateHandle(GetCurrentProcess(), process, GetCurrentProcess(), out duplicate, 0, false, 2)) throw new Win32Exception();
            handles[entry.th32ProcessID] = duplicate;
          } finally { CloseHandle(process); }
        } while (Process32NextW(snapshot, ref entry));
      } finally { CloseHandle(snapshot); }
    }
    public uint[] LivePids() {
      var result = new List<uint>();
      foreach (var pair in handles) {
        uint waited = WaitForSingleObject(pair.Value, 0);
        if (waited == WAIT_TIMEOUT) result.Add(pair.Key);
        else if (waited != 0) throw new Win32Exception();
      }
      return result.ToArray();
    }
    public void TerminateAndWait(int graceMs) {
      foreach (IntPtr handle in handles.Values) {
        if (WaitForSingleObject(handle, 0) == WAIT_TIMEOUT) {
          if (!TerminateProcess(handle, 124)) throw new Win32Exception();
        }
      }
      DateTime deadline = DateTime.UtcNow.AddMilliseconds(graceMs);
      while (LivePids().Length > 0 && DateTime.UtcNow < deadline) Thread.Sleep(25);
      uint[] survivors = LivePids();
      if (survivors.Length > 0) throw new Win32Exception(258, "job survivors: " + string.Join(", ", survivors));
    }
    public void Close() {
      foreach (IntPtr handle in handles.Values) CloseHandle(handle);
      handles.Clear();
    }
  }
}
'@
$request = Get-Content -LiteralPath $RequestPath -Raw -Encoding UTF8 | ConvertFrom-Json
$arguments = ($request.args | ForEach-Object { [DshJob]::Quote([string]$_) }) -join ' '
$command = [string]$request.command
if ($request.shell -and $command -eq 'pnpm') {
  # The pnpm shim locates its CLI relative to %~dp0. A quoted bare name
  # resolves that directory against the isolated checkout on Windows.
  $command = (Get-Command pnpm -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
  # pnpm/action-setup installs a .bin shim alongside the pnpm package.
  # Run that package with the lane's pinned Node, without cmd re-parsing argv.
  $binDir = Split-Path -Parent $command
  $cli = Join-Path $binDir '..\pnpm\bin\pnpm.mjs'
  if ((Split-Path -Leaf $binDir) -eq '.bin' -and (Test-Path -LiteralPath $cli -PathType Leaf)) {
    $command = [string]$request.nodePath
    $arguments = [DshJob]::Quote([IO.Path]::GetFullPath($cli)) + ' ' + $arguments
  }
}
if ($request.shell -and $command -match '\.cmd$') {
  $executable = [string]$env:ComSpec
  # /s strips the outer quotes. Keep the command path separately quoted.
  $arguments = '/d /s /c ""' + $command + '" ' + $arguments + '"'
} else {
  $executable = $command
}
if ($null -ne $request.env) {
  # PowerShell inherits the full parent environment so it can start reliably;
  # replace the process environment with the caller's exact child env before
  # launching the owned process, so deleted secrets cannot leak through.
  $wantedNames = @{}
  foreach ($name in @('systemroot', 'windir', 'comspec', 'systemdrive', 'pathext', 'os')) {
    $wantedNames[$name] = $true
  }
  foreach ($property in $request.env.PSObject.Properties) {
    $wantedNames[([string]$property.Name).ToLowerInvariant()] = $true
  }
  foreach ($name in @([Environment]::GetEnvironmentVariables('Process').Keys)) {
    if (-not $wantedNames.ContainsKey(([string]$name).ToLowerInvariant())) {
      [Environment]::SetEnvironmentVariable([string]$name, $null, 'Process')
    }
  }
  foreach ($property in $request.env.PSObject.Properties) {
    [Environment]::SetEnvironmentVariable($property.Name, [string]$property.Value, 'Process')
  }
}
$graceMs = [Math]::Max(0, [int]$request.graceMs)
$job = [IntPtr]::Zero
$processHandle = [IntPtr]::Zero
$threadHandle = [IntPtr]::Zero
$owned = New-Object DshJob+Tracker
$exitCode = 1
$cleanupError = $null
$survivors = @()
$started = $false
$cleanupVerified = $false
$exited = $false
$cancelPath = $request.resultPath + '.cancel'
function Write-RunnerResult {
  $json = @{ started = $started; cleanupVerified = $cleanupVerified; timedOut = ($started -and -not $exited -and ![IO.File]::Exists($cancelPath)); startError = $cleanupError; ownedPid = $(if ($started) { [int]$info.ProcessId } else { $null }) } | ConvertTo-Json -Compress
  # Windows PowerShell's Set-Content -Encoding UTF8 prefixes a BOM that JSON.parse rejects.
  [IO.File]::WriteAllText($request.resultPath, $json)
}
if ([IO.File]::Exists($cancelPath)) {
  # No child was created. Acknowledge only after deciding never to start it.
  $cleanupVerified = $true
  Write-RunnerResult
  exit 1
}
try {
  # The job exists before any child code can execute. Assignment precedes resume.
  $job = [DshJob]::Create()
  $info = [DshJob]::StartSuspended($executable, $arguments, [string]$request.cwd)
  $processHandle = $info.Process
  $threadHandle = $info.Thread
  [DshJob]::Assign($job, $processHandle)
  $owned.Add($processHandle, $info.ProcessId)
  if (![IO.File]::Exists($cancelPath)) {
    [DshJob]::Resume($threadHandle)
    $started = $true
  }
  Write-RunnerResult
  [DshJob]::CloseThread($threadHandle)
  $threadHandle = [IntPtr]::Zero

  $deadline = [DateTime]::UtcNow.AddMilliseconds([int]$request.timeoutMs)
  $exited = $false
  do {
    $owned.Refresh($job)
    if (!$started -or [IO.File]::Exists($cancelPath)) { break }
    $remaining = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
    if ($remaining -le 0) { break }
    if ([DshJob]::Wait($processHandle, [Math]::Min(250, $remaining))) { $exited = $true; break }
  } while ($true)
  $owned.Refresh($job)
  if ($exited) { $exitCode = [DshJob]::ExitCode($processHandle) } else { $exitCode = 124 }

  # Track descendants while the root is alive, then enforce grace after it exits.
  if ($owned.LivePids().Length -gt 0) { [DshJob]::Kill($job) }
  $deadline = [DateTime]::UtcNow.AddMilliseconds($graceMs)
  while ($owned.LivePids().Length -gt 0 -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 25
    $owned.Refresh($job)
  }
  # KILL_ON_JOB_CLOSE performs final termination. Recheck retained handles after
  # closing the job; a surviving member is a failed cleanup, never success.
  $owned.Refresh($job)
  [DshJob]::Close($job)
  $job = [IntPtr]::Zero
  $deadline = [DateTime]::UtcNow.AddMilliseconds($graceMs)
  do {
    $survivors = @($owned.LivePids())
    if ($survivors.Length -eq 0) { break }
    Start-Sleep -Milliseconds 25
  } while ([DateTime]::UtcNow -lt $deadline)
  if ($survivors.Length -gt 0) { $cleanupError = "child cleanup left processes running: $($survivors -join ', ')" }
} catch {
  if ($processHandle -ne [IntPtr]::Zero -and $owned.Count -eq 0) {
    try {
      if (![DshJob]::Wait($processHandle, [Math]::Max(1, $graceMs))) { [DshJob]::KillProcess($processHandle) }
      if (![DshJob]::Wait($processHandle, 0)) { throw "failed to terminate suspended child process" }
    } catch { $cleanupError = $_.Exception.Message }
  }
  $cleanupError = $_.Exception.Message
  $cause = $_.Exception.GetBaseException()
  if (-not $started -and $cause -is [System.ComponentModel.Win32Exception] -and $cause.NativeErrorCode -in 2, 3) {
    $cleanupError = "ENOENT: $cleanupError"
  }
  if (-not $started) { Write-RunnerResult }
} finally {
  if ($job -ne [IntPtr]::Zero) {
    try {
      $owned.Refresh($job)
      try { $owned.TerminateAndWait($graceMs) } finally { [DshJob]::Close($job) }
      $job = [IntPtr]::Zero
    } catch { $cleanupError = $_.Exception.Message }
  }
  if ($threadHandle -ne [IntPtr]::Zero) { try { [DshJob]::CloseThread($threadHandle) } catch { } }
  if ($processHandle -ne [IntPtr]::Zero) {
    try {
      if (![DshJob]::Wait($processHandle, 0) -and $owned.Count -eq 0) { $cleanupError = 'failed to terminate suspended child process' }
    } catch { }
    try { [DshJob]::Close($processHandle) } catch { }
  }
  $owned.Close()
  if ($survivors -and $survivors.Length -gt 0) {
    [Console]::Error.WriteLine($survivors)
    exit 1
  }
}
if ($cleanupError) {
  Write-RunnerResult
  [Console]::Error.WriteLine($cleanupError)
  exit 1
}
$cleanupVerified = $true
Write-RunnerResult
exit $exitCode
