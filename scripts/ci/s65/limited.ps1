# Remove only the backup privilege from this disposable step and its children.
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class ReadDeny {
  [StructLayout(LayoutKind.Sequential, Pack=4)]
  struct Privilege { public int count; public long luid; public int attributes; }
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool OpenProcessToken(IntPtr p, int access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool LookupPrivilegeValue(string system, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool AdjustTokenPrivileges(IntPtr t, bool all, ref Privilege p, int len, IntPtr old, IntPtr size);
  public static void DropBackup() {
    var p = new Privilege { count=1, attributes=4 };
    if (!OpenProcessToken(new IntPtr(-1), 0x28, out var token) ||
        !LookupPrivilegeValue(null,"SeBackupPrivilege",out p.luid) ||
        !AdjustTokenPrivileges(token,false,ref p,0,IntPtr.Zero,IntPtr.Zero))
      throw new InvalidOperationException("Unable to drop backup privilege");
  }
}
'@
[ReadDeny]::DropBackup()
node scripts/ci/s65/run.mjs limited
