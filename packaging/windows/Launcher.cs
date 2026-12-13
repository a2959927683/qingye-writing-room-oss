// Qingye's Windows launcher. Build with the in-box .NET Framework compiler (see build.ps1).
using System;
using System.IO;
using System.Net;
using System.Text;
using System.Diagnostics;
using System.Drawing;
using System.Security.Cryptography;
using System.Threading;
using System.Windows.Forms;
using System.Reflection;
[assembly: AssemblyTitle("青野写作室")]
[assembly: AssemblyProduct("青野写作室")]
[assembly: AssemblyDescription("本地写作工作台")]
[assembly: AssemblyCompany("青野写作室")]

internal sealed class Qingye : ApplicationContext {
    const string Title = "青野写作室";
    static readonly string App = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
    static string Install, Parent, checkHome;
    static bool Test, checking;
    static int result;
    static string home, data, nonce;
    static EventWaitHandle show, quit;
    static Process node;
    static NotifyIcon tray;
    static volatile int port;
    static volatile string fault = "";
    static bool closing, opened;
    static DateTime deadline;
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();

    [STAThread]
    static int Main(string[] args) {
        try {
            checking = args.Length == 1 && args[0] == "--preflight";
            Install = Directory.GetParent(App).FullName;
            if (checking) {
                if (Path.GetFileName(App) != "incoming" || Path.GetFileName(Install) != ".qy-update") return 2;
                Install = Directory.GetParent(Install).FullName;
            } else if (Path.GetFileName(App) != "app") {
                throw new Exception("请从开始菜单启动青野写作室，不要直接打开安装暂存目录。");
            }
            Parent = Directory.GetParent(Install).FullName;
            Test = File.Exists(Path.Combine(Install, ".qingye-test"));
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (Test) {
                if (Path.GetFileName(Install) != "Program" || !File.Exists(Path.Combine(Parent, ".qingye-sandbox")))
                    throw new Exception("测试目录不完整。");
                home = Path.Combine(Parent, "Profile");
            } else {
                string expected = Path.Combine(local, "Programs", "QingyeWritingRoom");
                if (!String.Equals(Install, expected, StringComparison.OrdinalIgnoreCase))
                    throw new Exception("请从开始菜单打开青野写作室，或重新运行安装程序。");
                home = Path.Combine(local, "QingyeWritingRoom");
            }
            if (checking) {
                // The new server is allowed to initialise only an empty throwaway profile.
                home = Path.Combine(Path.GetTempPath(), "QingyeCheck-" + Guid.NewGuid().ToString("N"));
                if (Directory.Exists(home)) return 2;
                Directory.CreateDirectory(home);
                checkHome = home;
            }
            data = Path.Combine(home, "data");
            string key;
            using (var hash = SHA256.Create())
                key = "Local\\Qingye-" + Hex(hash.ComputeHash(Encoding.UTF8.GetBytes(home.ToUpperInvariant())));
            bool exit = args.Length == 1 && args[0] == "--quit";
            bool owner;
            using (var single = new Mutex(true, key, out owner)) {
                if (!owner || exit) {
                    if (owner) return 0;
                    for (int i = 0; i < 120; i++) {
                        EventWaitHandle signal;
                        if (EventWaitHandle.TryOpenExisting(key + (exit ? "-quit" : "-open"), out signal)) {
                            using (signal) signal.Set();
                            if (exit) {
                                try {
                                    if (!single.WaitOne(30000)) return 12;
                                    single.ReleaseMutex();
                                } catch (AbandonedMutexException) { return 13; }
                            }
                            return 0;
                        }
                        Thread.Sleep(40);
                    }
                    throw new Exception("上一次操作尚未完成，请稍后再试。");
                }
                using (var guard = File.Open(Path.Combine(checking ? home : Install, ".qingye.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None))
                using (show = new EventWaitHandle(false, EventResetMode.AutoReset, key + "-open"))
                using (quit = new EventWaitHandle(false, EventResetMode.AutoReset, key + "-quit")) {
                    if (!checking && File.Exists(Path.Combine(Install, ".qy-update", "pending"))) {
                        Report("上次更新未完成。请重新运行安装程序进行修复，暂不打开书稿。");
                        return 14;
                    }
                    Directory.CreateDirectory(data);
                    Directory.CreateDirectory(Path.Combine(home, "tmp"));
                    Application.EnableVisualStyles();
                    Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
                    try {
                        if (checking) CheckRuntime();
                        else MarkVersionBeforeStart();
                        using (var context = new Qingye()) Application.Run(context);
                    } finally {
                        // The install exclusion lock must outlive the service, including unexpected UI exits.
                        if (node != null) {
                            try {
                                if (!node.HasExited) {
                                    node.StandardInput.Close();
                                    node.WaitForExit();
                                }
                            } catch (InvalidOperationException) { result = 1; }
                            finally { node.Dispose(); }
                        }
                    }
                }
                single.ReleaseMutex();
            }
            return result;
        } catch (Exception ex) {
            Report("启动或运行遇到问题：" + ex.Message + "\n请确认安装已完成，且当前账户可以写入数据目录。");
            return 1;
        } finally {
            if (tray != null) { tray.Visible = false; tray.Dispose(); }
            if (checkHome != null) {
                // Only the private, randomly named directory created above can be removed.
                try { Directory.Delete(checkHome, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            }
        }
    }

    static void MarkVersionBeforeStart() {
        // No automatic downgrade once a new core may have touched its real database.
        string marker = Path.Combine(home, ".last-core-version");
        Version current = Assembly.GetExecutingAssembly().GetName().Version;
        bool exists = File.Exists(marker);
        if (exists) {
            Version old;
            if (!Version.TryParse(File.ReadAllText(marker).Trim(), out old) || old > current)
                throw new Exception("数据可能已由较新版青野打开。请使用原版或更高版本，不能直接降级。");
            if (old == current) return;
        }
        string tmp = marker + "." + Guid.NewGuid().ToString("N");
        File.WriteAllText(tmp, current.ToString(), Encoding.ASCII);
        if (exists) File.Replace(tmp, marker, null); else File.Move(tmp, marker);
    }

    static void CheckRuntime() {
        string git = Path.Combine(App, "runtime", "git", "cmd", "git.exe");
        var info = new ProcessStartInfo(git, "--version") {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = App
        };
        info.EnvironmentVariables.Clear();
        info.EnvironmentVariables["SystemRoot"] = Directory.GetParent(Environment.SystemDirectory).FullName;
        info.EnvironmentVariables["HOME"] = home;
        info.EnvironmentVariables["TEMP"] = info.EnvironmentVariables["TMP"] = Path.Combine(home, "tmp");
        info.EnvironmentVariables["GIT_CONFIG_NOSYSTEM"] = "1";
        info.EnvironmentVariables["GIT_CONFIG_GLOBAL"] = "NUL";
        using (Process process = Process.Start(info)) {
            if (!process.WaitForExit(15000) || process.ExitCode != 0)
                throw new Exception("内置 Git 未通过检查。");
        }
    }

    static string Hex(byte[] bytes) { return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant(); }
    static string RandomKey() {
        byte[] buf = new byte[32];
        using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(buf);
        return Hex(buf);
    }
    static void Report(string message) {
        if (checking) { result = 1; return; }
        if (Test) File.AppendAllText(Path.Combine(Parent, "launcher-error.txt"), message + "\r\n");
        else MessageBox.Show(message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    Qingye() {
        nonce = RandomKey();
        if (!checking && !Test) {
            var menu = new ContextMenuStrip();
            menu.Items.Add("打开青野写作室", null, (s,e) => Reopen());
            menu.Items.Add("打开数据文件夹", null, (s,e) => OpenShell(data));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出青野写作室", null, (s,e) => Stop());
            tray = new NotifyIcon { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath),
                Text = "青野写作室 · 正在启动", ContextMenuStrip = menu, Visible = true };
            tray.DoubleClick += (s,e) => Reopen();
        }
        var start = new ProcessStartInfo(Path.Combine(App, "runtime", "node.exe"), "start.mjs");
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WorkingDirectory = App;
        start.RedirectStandardInput = start.RedirectStandardError = start.RedirectStandardOutput = true;
        start.StandardOutputEncoding = start.StandardErrorEncoding = Encoding.UTF8;
        var env = start.EnvironmentVariables;
        env.Clear(); // Never inherit NODE_OPTIONS, model tokens, proxy overrides, or the user's git settings.
        string sys = Environment.SystemDirectory;
        env["SYSTEMROOT"] = env["WINDIR"] = Directory.GetParent(sys).FullName;
        env["COMSPEC"] = Path.Combine(sys, "cmd.exe");
        env["PATH"] = Path.Combine(App, "runtime", "git", "cmd") + ";" + sys + ";" + env["SYSTEMROOT"];
        env["PATHEXT"] = ".COM;.EXE;.BAT;.CMD";
        env["TEMP"] = env["TMP"] = Path.Combine(home, "tmp");
        env["HOME"] = env["USERPROFILE"] = env["LOCALAPPDATA"] = env["APPDATA"] = home;
        env["GIT_CONFIG_NOSYSTEM"] = "1";
        env["GIT_CONFIG_GLOBAL"] = "NUL";
        env["GIT_TERMINAL_PROMPT"] = "0";
        env["PORT"] = checking ? "0" : "47831";
        env["HOST"] = "127.0.0.1";
        env["WRITE_DATA_DIR"] = data;
        env["WRITE_AUTH_ENABLED"] = "1";
        env["WRITE_ALLOW_REGISTRATION"] = "0";
        env["QINGYE_DESKTOP_NONCE"] = nonce;
        node = new Process { StartInfo = start };
        node.OutputDataReceived += (s,e) => {
            int n;
            if (e.Data != null && e.Data.StartsWith("QINGYE_READY ", StringComparison.Ordinal) &&
                Int32.TryParse(e.Data.Substring(13), out n) && n > 0 && n < 65536) port = n;
        };
        node.ErrorDataReceived += (s,e) => {
            // Test fixtures only. Never log manuscript text, access tokens or model output in normal use.
            if (Test && !checking && !String.IsNullOrWhiteSpace(e.Data) && fault.Length < 8000) fault += e.Data + "\n";
        };
        node.Start();
        node.BeginOutputReadLine();
        node.BeginErrorReadLine();
        deadline = DateTime.UtcNow.AddSeconds(90);
        timer.Interval = 150;
        timer.Tick += Tick;
        timer.Start();
    }
    void Stop() {
        if (closing) return;
        closing = true;
        deadline = DateTime.UtcNow.AddSeconds(25);
        if (tray != null) tray.Text = "青野写作室 · 正在保存并退出";
        if (!node.HasExited) {
            try { node.StandardInput.Close(); } catch (IOException) { }
        }
    }
    static bool Healthy() {
        if (port == 0 || node.HasExited) return false;
        string challenge = RandomKey();
        string expected;
        using (var h = new HMACSHA256(Encoding.ASCII.GetBytes(nonce)))
            expected = Hex(h.ComputeHash(Encoding.ASCII.GetBytes(challenge)));
        try {
            var req = (HttpWebRequest)WebRequest.Create(Url + "api/health");
            req.Proxy = null;
            req.KeepAlive = false;
            req.Timeout = req.ReadWriteTimeout = 1800;
            req.AllowAutoRedirect = false;
            req.Headers["X-Qingye-Challenge"] = challenge;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var reader = new StreamReader(res.GetResponseStream()))
                return res.StatusCode == HttpStatusCode.OK && res.Headers["X-Qingye-Proof"] == expected &&
                    reader.ReadToEnd() == "{\"ok\":true}" && !node.HasExited;
        } catch (WebException) { return false; }
    }
    static string Url { get { return "http://127.0.0.1:" + port + "/"; } }
    static void OpenShell(string target) {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); }
        catch (Exception) { Report("无法自动打开，请手动访问：\n" + target); }
    }
    void Reopen() {
        if (closing || !Healthy()) return;
        if (checking) { opened = true; Stop(); return; }
        if (Test) File.AppendAllText(Path.Combine(Parent, "opened.tsv"),
            Process.GetCurrentProcess().Id + "\t" + node.Id + "\t" + Url + "\r\n");
        else OpenShell(Url);
        opened = true;
        if (tray != null) tray.Text = "青野写作室 · 双击打开，右键退出";
    }
    void Tick(object sender, EventArgs e) {
        if (node.HasExited) {
            timer.Stop();
            if (!closing || node.ExitCode != 0 || (checking && !opened)) {
                result = node.ExitCode == 0 ? 10 : node.ExitCode;
                Report("本地服务已停止（代码 " + node.ExitCode +
                    "）。请确认没有其他程序占用数据目录，重新启动青野写作室。\n" + fault);
            }
            ExitThread();
            return;
        }
        if (quit.WaitOne(0)) Stop();
        if (closing) {
            if (DateTime.UtcNow > deadline) {
                deadline = DateTime.MaxValue;
                Report("仍在等待本地服务退出。为保护书稿，未强制结束进程。");
            }
            return;
        }
        bool again = show.WaitOne(0);
        if ((!opened && port > 0) || again) Reopen();
        if (!opened && DateTime.UtcNow > deadline) {
            result = 11;
            Stop();
            Report("本地服务未通过启动检查，未打开网页。请稍后重试。\n" + fault);
        }
    }
    protected override void Dispose(bool disposing) {
        if (disposing) timer.Dispose();
        base.Dispose(disposing);
    }
}
