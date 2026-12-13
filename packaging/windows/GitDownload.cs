// Installer-only helper. No PATH search, alternate mirrors, disk ZIP, cookies, credentials or certificate overrides.
using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Cache;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;

internal static class GitDownload {
    // GitSpec is generated at build time solely from the reviewed sources.lock.json.
    const int Network = 60, Size = 61, Digest = 62, Unpack = 63, Lease = 64, Deadline = 65;
    sealed class Failure : Exception {
        internal readonly int Code;
        internal Failure(int code) { Code = code; }
    }

    static byte[] Fetch() {
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        Uri address = new Uri(GitSpec.Url);
        for (int i = 0; i < 2; i++) {
            string allowed = i == 0 ? "github.com" : "release-assets.githubusercontent.com";
            if (address.Scheme != "https" || address.Port != 443 || address.Host != allowed ||
                address.UserInfo.Length != 0 || address.Fragment.Length != 0) throw new Failure(Network);
            var request = (HttpWebRequest)WebRequest.Create(address);
            request.Method = "GET";
            request.UserAgent = "Qingye-Windows-Setup";
            request.AllowAutoRedirect = false;
            request.AutomaticDecompression = DecompressionMethods.None;
            request.UseDefaultCredentials = false;
            request.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
            request.Timeout = 30000;
            request.ReadWriteTimeout = 25000;
            using (var response = (HttpWebResponse)request.GetResponse()) {
                int status = (int)response.StatusCode;
                if (i == 0 && (status == 301 || status == 302 || status == 303 || status == 307 || status == 308)) {
                    address = new Uri(response.Headers[HttpResponseHeader.Location], UriKind.Absolute);
                    continue;
                }
                if (status != 200 || !String.IsNullOrEmpty(response.ContentEncoding)) throw new Failure(Network);
                if (response.ContentLength >= 0 && response.ContentLength != GitSpec.Bytes) throw new Failure(Size);
                var bytes = new byte[GitSpec.Bytes];
                using (var input = response.GetResponseStream()) {
                    int n = 0;
                    while (n < bytes.Length) {
                        int count = input.Read(bytes, n, Math.Min(65536, bytes.Length - n));
                        if (count == 0) throw new Failure(Size);
                        n += count;
                    }
                    if (input.ReadByte() != -1) throw new Failure(Size);
                }
                return bytes;
            }
        }
        throw new Failure(Network);
    }

    static void PlainDirectory(string path) {
        if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
            throw new Failure(Unpack);
    }

    static void Extract(byte[] bytes, string target, bool testFailure) {
        if (File.Exists(target) || Directory.Exists(target)) throw new Failure(Unpack);
        string prefix = Path.GetFullPath(target) + Path.DirectorySeparatorChar;
        var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        using (var zip = new ZipArchive(new MemoryStream(bytes, false), ZipArchiveMode.Read)) {
            if (zip.Entries.Count != GitSpec.Entries) throw new Failure(Unpack);
            Directory.CreateDirectory(target);
            PlainDirectory(target);
            var buffer = new byte[65536];
            foreach (var e in zip.Entries) {
                // Only ordinary files and directories exist in the pinned Windows ZIP. Never create links.
                bool dir = e.FullName.EndsWith("/", StringComparison.Ordinal);
                if (e.ExternalAttributes != (dir ? 16 : 32) || (dir && e.Length != 0) ||
                    e.Length > GitSpec.UnpackedBytes - total) throw new Failure(Unpack);
                string name = dir ? e.FullName.Substring(0, e.FullName.Length - 1) : e.FullName;
                string dest = target;
                string[] parts = name.Split('/');
                for (int i = 0; i < parts.Length; i++) {
                    string part = parts[i];
                    if (part.Length == 0 || part == "." || part == ".." || part.EndsWith(".") || part.EndsWith(" ") ||
                        part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) throw new Failure(Unpack);
                    dest = Path.GetFullPath(Path.Combine(dest, part));
                    if (!dest.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) throw new Failure(Unpack);
                    if (dir || i < parts.Length - 1) {
                        Directory.CreateDirectory(dest);
                        PlainDirectory(dest);
                    }
                }
                if (!visited.Add(dest)) throw new Failure(Unpack);
                if (dir) continue;
                long written = 0;
                using (var input = e.Open())
                using (var output = new FileStream(dest, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                    int n;
                    while ((n = input.Read(buffer, 0, buffer.Length)) > 0) {
                        if (written + n > e.Length) throw new Failure(Unpack);
                        output.Write(buffer, 0, n);
                        written += n;
                    }
                }
                if (written != e.Length || testFailure) throw new Failure(Unpack);
                total += written;
            }
        }
        if (total != GitSpec.UnpackedBytes || !File.Exists(Path.Combine(target, "cmd", "git.exe")))
            throw new Failure(Unpack);
    }

    static int Main(string[] args) {
        if (args.Length != 2 && args.Length != 3) return Lease;
        int stage = Lease;
        try {
            string tx = Path.GetFullPath(args[0]);
            string incoming = Path.Combine(tx, "incoming");
            string runtime = Path.Combine(incoming, "runtime");
            string fault = null, testRoot = null;
            if (args.Length == 3) {
                testRoot = Environment.GetEnvironmentVariable("QINGYE_INSTALL_TEST_ROOT");
                if (args[2] != "/QYTEST" || String.IsNullOrEmpty(testRoot) ||
                    !String.Equals(tx, Path.GetFullPath(Path.Combine(testRoot, "Program", ".qy-update")), StringComparison.OrdinalIgnoreCase) ||
                    !File.Exists(Path.Combine(testRoot, ".qingye-sandbox"))) return Lease;
                fault = Environment.GetEnvironmentVariable("QINGYE_TEST_FAULT");
            }
            PlainDirectory(Path.GetDirectoryName(tx));
            PlainDirectory(tx);
            string owner = Path.Combine(tx, "owned");
            if (Path.GetFileName(tx) != ".qy-update" || new FileInfo(owner).Length != 17 ||
                File.ReadAllText(owner, Encoding.ASCII) != "QingyeWritingRoom" ||
                File.Exists(Path.Combine(tx, "pending"))) return Lease;
            // If Setup exits, the open lease prevents a second installer from cleaning or reusing this staging area.
            // A late-starting helper must also match the current invocation, not just the same directory name.
            using (var lease = new FileStream(Path.Combine(tx, "fetch.lock"), FileMode.Open, FileAccess.Read, FileShare.None))
            using (var reader = new StreamReader(lease, Encoding.ASCII)) {
                if (lease.Length > 80 || args[1].Length == 0 || reader.ReadToEnd() != args[1]) return Lease;
                PlainDirectory(incoming);
                PlainDirectory(runtime);
                stage = Network;
                if (fault == "download-offline") throw new WebException("offline", WebExceptionStatus.NameResolutionFailure);
                // The background thread owns only RAM. Even stuck DNS cannot prolong the installer past this deadline.
                var download = Task.Run(new Func<byte[]>(Fetch));
                if (!download.Wait(TimeSpan.FromSeconds(180))) return Deadline;
                byte[] zip = download.Result;
                if (fault == "download-bad-hash") zip[0] ^= 1;
                stage = Digest;
                using (var sha = SHA256.Create()) {
                    string hash = BitConverter.ToString(sha.ComputeHash(zip)).Replace("-", "").ToLowerInvariant();
                    if (hash != GitSpec.Sha256) return Digest;
                    if (testRoot != null) File.AppendAllText(Path.Combine(testRoot, "online-verify.log"),
                        "HTTPS 200 bytes=" + zip.Length + " sha256=" + hash + Environment.NewLine);
                }
                stage = Unpack;
                Extract(zip, Path.Combine(runtime, "git"), fault == "download-unpack");
                return 0;
            }
        } catch (Exception e) {
            // Never log redirect tokens, proxy details, local environment, request headers or raw exception strings.
            Exception cause = e.GetBaseException();
            var f = cause as Failure;
            if (f != null) return f.Code;
            var web = cause as WebException;
            if (web != null && web.Status == WebExceptionStatus.Timeout) return Deadline;
            return stage;
        }
    }
}
