using System;
using System.IO;
using System.Reflection;
using System.Text.RegularExpressions;

public static class Askpass {
  private static int Main(string[] args) {
    byte[] bytes = null;
    try {
      if (args.Length != 1) return 1;
      string path = Environment.GetEnvironmentVariable("DSH_SSH_SECRET_FILE");
      string executable = Assembly.GetExecutingAssembly().Location;
      string expected = Path.ChangeExtension(executable, "secret");
      if (!string.Equals(path, expected, StringComparison.OrdinalIgnoreCase)) return 1;
      if (!Regex.IsMatch(Path.GetFileName(executable), @"\A\.dsh-askpass-[0-9a-f]{32}\.exe\z")) return 1;
      using (FileStream input = new FileStream(expected, FileMode.Open, FileAccess.Read, FileShare.None, 4096, FileOptions.DeleteOnClose)) {
        long length = input.Length;
        if (length < 1 || length > 4096) return 1;
        bytes = new byte[(int)length];
        int offset = 0;
        while (offset < bytes.Length) {
          int count = input.Read(bytes, offset, bytes.Length - offset);
          if (count <= 0) return 1;
          offset += count;
        }
        for (int index = 0; index < bytes.Length; index += 1) {
          if (bytes[index] == 0 || bytes[index] == 10 || bytes[index] == 13) return 1;
        }
        Stream stdout = Console.OpenStandardOutput();
        stdout.Write(bytes, 0, bytes.Length);
        stdout.WriteByte(10);
        stdout.Flush();
        return 0;
      }
    } catch {
      return 1;
    } finally {
      if (bytes != null) Array.Clear(bytes, 0, bytes.Length);
    }
  }
}
