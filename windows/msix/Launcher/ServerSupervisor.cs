using System.Collections.Concurrent;
using System.Diagnostics;
using System.Linq;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace TellerKlar.Launcher;

/// <summary>
/// The program files in the working copy are damaged or missing and could not be restored. Distinct from a database
/// problem so the window can say so (and say the data is untouched) instead of blaming the database.
/// </summary>
internal sealed class AppFilesException : InvalidOperationException
{
    public AppFilesException(string message) : base(message) { }
}

/// <summary>
/// Owns the lifecycle of the embedded server: Postgres, the NestJS
/// backend, and the Next.js web app, all run as native child processes of
/// this launcher (no Docker). Only used when the user chose "this is the
/// main computer" at first run (see MainForm's embedded-mode flow) —
/// otherwise the app stays a pure thin client pointed at someone else's
/// server, exactly as before this feature.
///
/// v1 scope: fixed ports (see ServerPaths), no Windows Service — these
/// processes live and die with this launcher's process tree. The launcher
/// itself minimizes to a tray icon instead of exiting on window close (see
/// TrayIcon.cs / MainForm.cs) so other LAN devices keep working as long as
/// this app keeps running in the background, not necessarily visible.
/// </summary>
internal sealed class ServerSupervisor : IDisposable
{
    public event Action<string>? StatusChanged;
    public event Action<string>? Faulted;

    private Process? _backend;
    private Process? _web;
    private bool _stopping;

    public async Task StartAsync(CancellationToken ct)
    {
        var folderProblems = ServerPaths.EnsureDirectoriesExist();

        var firstRun = !File.Exists(ServerPaths.BackendEnvPath);

        foreach (var problem in folderProblems) LogStartup($"WARNING: {problem}");
        LogStartup($"postgres bin dir: {ServerPaths.PostgresBinDir}");
        LogStartup($"postgres data dir: {ServerPaths.PgDataDir}");
        LogStartup($"postgres port: {ServerPaths.PostgresPort}");

        await EnsureRuntimeCopyAsync(ct);

        Report("Preparing local database…");
        await EnsurePostgresInitializedAsync(ct);
        await StartPostgresAsync(ct);
        await EnsureDatabaseCreatedAsync(ct);

        if (firstRun)
        {
            Report("Setting up for first run…");
            WriteBackendEnv();
        }

        if (await AllMigrationsAppliedAsync(ct))
        {
            // Normal start: nothing new to apply. Skipping the Prisma CLI here saves 30-60 s on every launch (it is a
            // large Node program, and loading it is most of what "Running database migrations" used to cost).
            LogStartup("migrations: all applied, skipping prisma migrate deploy");
        }
        else
        {
            Report("Updating the database…");
            await RunMigrationsAsync(ct);
        }

        Report("Starting server…");
        StartBackend();
        // The web app boots in parallel: it does not need the backend to start, only to answer requests, so starting
        // it now instead of after the backend's health check takes its whole boot time off the wait.
        StartWeb();
        LogStartup("backend and web processes started, waiting for health checks");
        // Generous budget: the first start after install or update runs files that antivirus (Windows Defender) scans
        // on first read, which on a modest PC can take minutes (backend took 2.5 min on a customer PC with 1.0.13.0,
        // past the old limit). A crash is still reported at once - the wait ends as soon as the process exits.
        await WaitForHttpHealthAsync($"http://127.0.0.1:{ServerPaths.BackendPort}/api/health", TimeSpan.FromMinutes(10), _backend, "backend", ct);
        LogStartup("backend health check: OK");

        Report("Starting the web app…");
        await WaitForHttpHealthAsync($"http://127.0.0.1:{ServerPaths.WebPort}/api/health", TimeSpan.FromMinutes(5), _web, "web", ct);
        LogStartup("web health check: OK");

        // /api/health is proxied to the backend, so it says nothing about whether the web app can actually serve its
        // pages and JavaScript. A damaged working copy answered it fine and then showed a blank window.
        Report("Checking the app files…");
        await VerifyWebAppAsync(ct);

        Report("Ready.");
    }

    public async Task StopAsync()
    {
        _stopping = true;
        StopProcess(ref _web, "web");
        StopProcess(ref _backend, "backend");

        if (await GetPostgresStatusAsync(CancellationToken.None) == PostgresStatus.Running)
        {
            await RunToolAsync(
                Path.Combine(ServerPaths.PostgresBinDir, "pg_ctl.exe"),
                $"stop -D \"{ServerPaths.PgDataDir}\" -m fast -w",
                ServerPaths.PostgresBinDir,
                env: null,
                "pg_ctl-stop",
                CancellationToken.None);
        }
        _stopping = false;
    }

    // --- Runtime copy -------------------------------------------------------

    // MSIX install directories (C:\Program Files\WindowsApps\...) carry
    // restrictive ACLs that block spawning arbitrary bundled executables
    // as child processes, even for a runFullTrust app — confirmed on real
    // CI: initdb.exe failed with "Access is denied" trying to run
    // postgres.exe -V directly from the install location. Only the
    // package's own declared entry point (TellerKlar.exe itself) is
    // actually launchable in place. The standard fix: copy the runtime
    // payload to a writable location once, and execute everything from
    // there instead — see ServerPaths.RuntimeServerDir.
    private async Task EnsureRuntimeCopyAsync(CancellationToken ct)
    {
        // node.exe existing is the marker that a copy already completed —
        // skipped on every launch after the first (this is a one-time,
        // possibly slow — a few hundred MB — cost, not something to redo
        // on every start). Known v1 limitation: doesn't detect an MSIX
        // upgrade to a newer version and re-copy automatically; deleting
        // %LOCALAPPDATA%\TellerKlar\server\server-runtime forces a
        // fresh copy if ever needed.
        // The marker also records which package version made the copy: an
        // MSIX upgrade changes the bundled payload (e.g. 1.0.5.0 added the
        // VC++ runtime DLLs next to postgres.exe), and a stale copy from an
        // older build is exactly what made Postgres fail to start after an
        // update. Version mismatch -> redo the copy (data dir is untouched).
        var stamp = Path.Combine(ServerPaths.DataDir, "runtime.version");
        var pkgVersion = typeof(ServerSupervisor).Assembly.GetName().Version?.ToString() ?? "0";
        var stampOk = File.Exists(stamp) && File.ReadAllText(stamp).Trim() == pkgVersion;
        if (File.Exists(ServerPaths.NodeExePath) && stampOk)
        {
            // Same version, copy already made: confirm every file is still there at the right size (antivirus
            // quarantine, a cleanup tool or an interrupted copy can leave holes), and put back whatever is not.
            // A previous blank window asks for a full hash check this time.
            var deep = File.Exists(RepairFlagPath);
            await RepairRuntimeAsync(deep, ct, stopDatabase: true);
            if (deep) { try { File.Delete(RepairFlagPath); } catch { } }
            return;
        }
        LogStartup($"runtime copy needed (package {pkgVersion}, stamp ok: {stampOk})");
        await StopStaleRuntimeAsync();

        // This build's package genuinely has no embedded-server payload —
        // either it was built without -IncludeEmbeddedServer (the default;
        // see build-windows-msix.ps1), or an OLDER thin-client-only build
        // got installed over a newer one. Without this check, robocopy
        // just fails on a missing source directory with a bare "exit 16"
        // — nothing here explains WHY, and config.json's Mode: embedded
        // (written by FirstRunChoiceForm) persists in %LOCALAPPDATA%
        // independently of whichever package is actually installed, so a
        // stale choice from an earlier embedded install can silently
        // outlive a later thin-client-only reinstall.
        if (!Directory.Exists(ServerPaths.InstallServerDir) || !Directory.EnumerateFileSystemEntries(ServerPaths.InstallServerDir).Any())
        {
            throw new InvalidOperationException(
                "This installed build does not include the embedded server (it was built without -IncludeEmbeddedServer), " +
                "but this PC is configured to run in embedded mode — likely left over from a previous install.\n\n" +
                $"Delete \"{AppConfig.ConfigPath}\" and relaunch to choose again, or reinstall using a package built with -IncludeEmbeddedServer.");
        }

        Directory.CreateDirectory(ServerPaths.RuntimeServerDir);
        var copyWatch = Stopwatch.StartNew();
        var incremental = await TrySyncChangedFilesAsync(ct);
        if (!incremental)
        {
            Report("Setting up (first launch only — this can take a minute)…");
            // robocopy, not a hand-rolled copy loop: this source tree is the final packaged/dereferenced output (see
            // stage-server-assets.ps1) with no symlinks left in it. /MIR instead of delete-then-copy: files that are
            // already identical are skipped and leftovers from an older version are removed. /MT copies many files at
            // once (tens of thousands of small files - one at a time took almost 4 minutes on a customer PC).
            // /NFL /NDL keep the log to a summary instead of one line per file.
            var exitCode = await RunToolAsync(
                "robocopy.exe",
                $"\"{ServerPaths.InstallServerDir}\" \"{ServerPaths.RuntimeServerDir}\" /MIR /MT:16 /R:2 /W:2 /NFL /NDL /NP",
                workingDir: ServerPaths.DataDir,
                env: null,
                "runtime-copy",
                ct);
            // robocopy's exit codes are a bitmask where 0-7 are all "success" variants - only 8+ is a real failure.
            if (exitCode >= 8)
            {
                throw new InvalidOperationException($"Could not copy the embedded server runtime to a writable location (robocopy exit {exitCode}) — see {ServerPaths.ServerLogDir}\\runtime-copy.log");
            }
        }
        LogStartup($"runtime copy done in {copyWatch.Elapsed.TotalSeconds:0.0}s");
        // robocopy exit codes 0-7 all count as success, including "some files skipped"; do not trust it blindly.
        // Size check only: hashing all ~28,000 files took 107 s on a PC with real-time antivirus, which is a long time to
        // add to every update. A missing or cut-short file is what actually happens; the full hash is kept for when it
        // is asked for (Repair-TellerKlar, the blank-page watchdog) and when the page check below fails.
        await RepairRuntimeAsync(deep: false, ct, stopDatabase: true);
        File.WriteAllText(stamp, pkgVersion);
        try { File.Delete(RepairFlagPath); } catch { }
    }

    /// <summary>Dropped by the window when a page loaded but stayed blank; the next start then hashes every file.</summary>
    internal static string RepairFlagPath => Path.Combine(ServerPaths.DataDir, "repair-requested.flag");

    /// <summary>
    /// Checks the working copy against the package's runtime-manifest.tsv (every file's size, and with
    /// <paramref name="deep"/> its SHA-1) and copies back what is missing or different. Only touches the program
    /// files under server-runtime; the database (pgdata), uploads and settings are never read or written here.
    /// Throws <see cref="AppFilesException"/> if something cannot be restored.
    /// </summary>
    private async Task RepairRuntimeAsync(bool deep, CancellationToken ct, bool stopDatabase = false)
    {
        var manifestPath = Path.Combine(ServerPaths.InstallServerDir, ManifestName);
        if (!File.Exists(manifestPath)) return;
        var watch = Stopwatch.StartNew();
        var entries = ReadManifest(manifestPath);
        var bad = new ConcurrentBag<string>();
        await Parallel.ForEachAsync(entries, new ParallelOptions { MaxDegreeOfParallelism = 8, CancellationToken = ct }, (e, _) =>
        {
            if (!RuntimeFileMatches(e.Key, e.Value, deep)) bad.Add(e.Key);
            return ValueTask.CompletedTask;
        });
        LogStartup($"runtime check ({(deep ? "full hash" : "size")}): {entries.Count} files, {bad.Count} missing or different, {watch.Elapsed.TotalSeconds:0.0}s");
        if (bad.IsEmpty) return;

        var sample = string.Join(", ", bad.Take(5));
        LogStartup($"restoring {bad.Count} program files, e.g. {sample}");
        Report($"Repairing program files… ({bad.Count})");
        if (stopDatabase) await StopStaleRuntimeAsync(); else KillStrayWorkingProcesses();
        var failed = new ConcurrentBag<string>();
        await Parallel.ForEachAsync(bad, new ParallelOptions { MaxDegreeOfParallelism = 8, CancellationToken = ct }, async (relPath, innerCt) =>
        {
            for (var attempt = 0; ; attempt++)
            {
                try
                {
                    var dst = RuntimePath(relPath);
                    Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
                    File.Copy(InstallPath(relPath), dst, overwrite: true);
                    if (RuntimeFileMatches(relPath, entries[relPath], deep: true)) return;
                    throw new IOException("copy does not match the package");
                }
                catch (Exception ex) when (attempt < 3 && ex is IOException or UnauthorizedAccessException)
                {
                    await Task.Delay(500, innerCt);
                }
                catch (Exception ex)
                {
                    LogStartup($"could not restore {relPath}: {ex.Message}");
                    failed.Add(relPath);
                    return;
                }
            }
        });
        if (failed.IsEmpty)
        {
            LogStartup($"restored {bad.Count} program files");
            return;
        }
        throw new AppFilesException(
            $"{failed.Count} of TellerKlar's program files are missing or damaged and could not be restored " +
            $"(for example {string.Join(", ", failed.Take(3))}).\n\n" +
            "This is usually antivirus software blocking or removing files, or a very long Windows user name " +
            $"(longest file path here: {LongestPathHint()}). Your restaurant data has not been touched.\n\n" +
            $"Details: {Path.Combine(ServerPaths.ServerLogDir, "startup.log")}");
    }

    private bool RuntimeFileMatches(string relPath, string sizeAndHash, bool deep)
    {
        try
        {
            var sep = sizeAndHash.IndexOf(':');
            var size = long.Parse(sizeAndHash[..sep]);
            var info = new FileInfo(RuntimePath(relPath));
            if (!info.Exists || info.Length != size) return false;
            if (!deep) return true;
            using var fs = new FileStream(info.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            return Convert.ToHexString(SHA1.HashData(fs)).Equals(sizeAndHash[(sep + 1)..], StringComparison.OrdinalIgnoreCase);
        }
        catch
        {
            return false;
        }
    }

    private static string LongestPathHint()
    {
        try
        {
            var longest = File.ReadLines(Path.Combine(ServerPaths.InstallServerDir, ManifestName))
                .Select(l => l.Split('\t')[0])
                .OrderByDescending(p => p.Length)
                .FirstOrDefault() ?? "";
            var total = ServerPaths.RuntimeServerDir.Length + 1 + longest.Length;
            var longPaths = Microsoft.Win32.Registry.GetValue(
                @"HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\FileSystem", "LongPathsEnabled", 0);
            return $"{total} characters, Windows long paths {(Equals(longPaths, 1) ? "on" : "off")}, limit 260 when off";
        }
        catch { return "unknown"; }
    }

    /// <summary>Stops the web/backend processes that run from the working copy (not the database) so files can be replaced.</summary>
    private void KillStrayWorkingProcesses()
    {
        StopProcess(ref _web, "web");
        StopProcess(ref _backend, "backend");
        KillRuntimeNodeProcesses();
    }

    private static void KillRuntimeNodeProcesses()
    {
        foreach (var proc in Process.GetProcessesByName("node"))
        {
            try
            {
                if (proc.MainModule?.FileName?.StartsWith(ServerPaths.RuntimeServerDir, StringComparison.OrdinalIgnoreCase) == true)
                    proc.Kill(entireProcessTree: true);
            }
            catch { }
        }
    }

    // --- Web app check ------------------------------------------------------

    private static readonly Regex StaticAssetUrl = new(@"/_next/static/[^""'\\\s<>)]+", RegexOptions.Compiled);

    /// <summary>
    /// Loads the login page like a browser would, then every script/style/font file it points at. Returns what
    /// failed (empty = the web app can really serve itself).
    /// </summary>
    private async Task<List<string>> CheckWebAssetsAsync(CancellationToken ct)
    {
        var problems = new List<string>();
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(30) };
        var baseUrl = $"http://127.0.0.1:{ServerPaths.WebPort}";
        string html = "";
        string? pageError = null;
        for (var attempt = 0; attempt < 3; attempt++)
        {
            try
            {
                using var response = await client.GetAsync(baseUrl + "/login", ct);
                if (response.IsSuccessStatusCode) { html = await response.Content.ReadAsStringAsync(ct); pageError = null; break; }
                pageError = $"/login answered HTTP {(int)response.StatusCode}";
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                pageError = $"/login failed: {ex.Message}";
            }
            await Task.Delay(1000, ct);
        }
        if (pageError is not null) { problems.Add(pageError); return problems; }

        var urls = StaticAssetUrl.Matches(html).Select(m => m.Value.Replace("&amp;", "&")).Distinct().Take(80).ToList();
        if (urls.Count == 0) { problems.Add("/login has no script or style files to load"); return problems; }
        var failures = new ConcurrentBag<string>();
        await Parallel.ForEachAsync(urls, new ParallelOptions { MaxDegreeOfParallelism = 6, CancellationToken = ct }, async (url, innerCt) =>
        {
            try
            {
                using var response = await client.GetAsync(baseUrl + url, HttpCompletionOption.ResponseHeadersRead, innerCt);
                if (!response.IsSuccessStatusCode) failures.Add($"HTTP {(int)response.StatusCode} {url}");
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !innerCt.IsCancellationRequested)
            {
                failures.Add($"{ex.Message} {url}");
            }
        });
        problems.AddRange(failures);
        LogStartup($"web check: /login and {urls.Count} files, {failures.Count} failed");
        return problems;
    }

    /// <summary>
    /// If the web app cannot serve its own page or files, hashes the whole working copy against the package,
    /// restores whatever differs, restarts the web app and checks again. Throws <see cref="AppFilesException"/>
    /// (with the web log's tail) if it still cannot - a clear message instead of a blank window.
    /// </summary>
    private async Task VerifyWebAppAsync(CancellationToken ct)
    {
        var problems = await CheckWebAssetsAsync(ct);
        if (problems.Count == 0) return;
        LogStartup($"web check FAILED: {string.Join(" | ", problems.Take(5))}");

        Report("Repairing program files…");
        KillStrayWorkingProcesses();
        await RepairRuntimeAsync(deep: true, ct);
        var healthUrl = $"http://127.0.0.1:{ServerPaths.WebPort}/api/health";
        StartBackend();
        StartWeb();
        await WaitForHttpHealthAsync($"http://127.0.0.1:{ServerPaths.BackendPort}/api/health", TimeSpan.FromMinutes(10), _backend, "backend", ct);
        await WaitForHttpHealthAsync(healthUrl, TimeSpan.FromMinutes(5), _web, "web", ct);

        problems = await CheckWebAssetsAsync(ct);
        if (problems.Count == 0) { LogStartup("web check: OK after repair"); return; }
        LogStartup($"web check still FAILED after repair: {string.Join(" | ", problems.Take(5))}");
        throw new AppFilesException(
            "TellerKlar's web app starts but cannot show its pages:\n" +
            string.Join("\n", problems.Take(5)) +
            $"\n\n{LogTail(Path.Combine(ServerPaths.ServerLogDir, "web.log"), 12)}\n\n" +
            $"Your restaurant data has not been touched. Details: {Path.Combine(ServerPaths.ServerLogDir, "startup.log")}");
    }

    private const string ManifestName = "runtime-manifest.tsv";

    /// <summary>
    /// Update path: the package ships runtime-manifest.tsv (path, size, sha1 of every file - written at build time by
    /// finalize-server-payload.js). If the copy we already have has the previous version's manifest, only the files
    /// whose hash changed are copied and files the new version no longer has are deleted - usually a few hundred
    /// files of app code instead of the whole 800 MB runtime. Returns false when there is nothing to diff against
    /// (first install, or a copy made by a version without a manifest); the caller then does a full copy.
    /// </summary>
    private async Task<bool> TrySyncChangedFilesAsync(CancellationToken ct)
    {
        var newManifestPath = Path.Combine(ServerPaths.InstallServerDir, ManifestName);
        var oldManifestPath = Path.Combine(ServerPaths.RuntimeServerDir, ManifestName);
        if (!File.Exists(newManifestPath) || !File.Exists(oldManifestPath) || !File.Exists(ServerPaths.NodeExePath)) return false;

        Dictionary<string, string> newEntries, oldEntries;
        try
        {
            newEntries = ReadManifest(newManifestPath);
            oldEntries = ReadManifest(oldManifestPath);
        }
        catch (Exception ex)
        {
            LogStartup($"manifest unreadable, doing a full copy: {ex.Message}");
            return false;
        }
        if (newEntries.Count == 0) return false;

        var toCopy = newEntries
            .Where(e => !oldEntries.TryGetValue(e.Key, out var oldSig) || oldSig != e.Value || !File.Exists(RuntimePath(e.Key)))
            .Select(e => e.Key)
            .ToList();
        var toDelete = oldEntries.Keys.Where(k => !newEntries.ContainsKey(k)).ToList();
        LogStartup($"incremental update: {toCopy.Count} changed/new files, {toDelete.Count} removed, {newEntries.Count - toCopy.Count} unchanged");

        // Drop the old manifest first: if this is interrupted, the next start does a full copy instead of trusting a
        // half-updated tree.
        File.Delete(oldManifestPath);

        var done = 0;
        await Parallel.ForEachAsync(toCopy, new ParallelOptions { MaxDegreeOfParallelism = 8, CancellationToken = ct }, async (relPath, innerCt) =>
        {
            var dst = RuntimePath(relPath);
            Directory.CreateDirectory(Path.GetDirectoryName(dst)!);
            for (var attempt = 0; ; attempt++)
            {
                try { File.Copy(InstallPath(relPath), dst, overwrite: true); break; }
                catch (IOException) when (attempt < 3) { await Task.Delay(500, innerCt); }
                catch (UnauthorizedAccessException) when (attempt < 3) { await Task.Delay(500, innerCt); }
            }
            var n = Interlocked.Increment(ref done);
            if (n % 500 == 0) Report($"Updating… ({n} of {toCopy.Count} files)");
        });
        foreach (var relPath in toDelete)
        {
            try { File.Delete(RuntimePath(relPath)); } catch (Exception ex) { LogStartup($"could not delete old file {relPath}: {ex.Message}"); }
        }
        File.Copy(newManifestPath, oldManifestPath, overwrite: true);
        return true;
    }

    private static Dictionary<string, string> ReadManifest(string path)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var line in File.ReadLines(path))
        {
            var parts = line.Split('\t');
            if (parts.Length != 3) continue;
            map[parts[0]] = parts[1] + ":" + parts[2];
        }
        return map;
    }

    private static string RuntimePath(string relPath) =>
        Path.Combine(ServerPaths.RuntimeServerDir, relPath.Replace('/', Path.DirectorySeparatorChar));

    private static string InstallPath(string relPath) =>
        Path.Combine(ServerPaths.InstallServerDir, relPath.Replace('/', Path.DirectorySeparatorChar));

    // An old runtime copy may still have its own postgres/node running from
    // a previous launch; they hold file locks that block the re-copy.
    private async Task StopStaleRuntimeAsync()
    {
        try
        {
            var pgCtl = Path.Combine(ServerPaths.PostgresBinDir, "pg_ctl.exe");
            if (File.Exists(pgCtl) && Directory.Exists(ServerPaths.PgDataDir))
            {
                await RunToolAsync(pgCtl, $"stop -D \"{ServerPaths.PgDataDir}\" -m fast -w -t 20",
                    ServerPaths.DataDir, env: null, "pg_ctl-stop-stale", CancellationToken.None);
            }
        }
        catch (Exception ex) { LogStartup($"stale postgres stop failed (ignored): {ex.Message}"); }
        KillRuntimeNodeProcesses();
    }

    // --- Postgres ---------------------------------------------------------

    private async Task EnsurePostgresInitializedAsync(CancellationToken ct)
    {
        var versionFile = Path.Combine(ServerPaths.PgDataDir, "PG_VERSION");
        if (File.Exists(versionFile))
        {
            // Existing database — never re-initialize it. Only verify it's
            // compatible with the Postgres binaries this build actually
            // ships, since a Microsoft Store update can bump the bundled
            // major version while a restaurant's existing data directory
            // stays on the old one. Postgres data files are NOT forward/
            // backward compatible across major versions — starting the new
            // binary against old-major data fails immediately, and running
            // initdb "to fix it" would destroy the existing database.
            await VerifyPostgresVersionCompatibleAsync(versionFile, ct);
            return;
        }

        // A data dir without PG_VERSION is a half-finished initdb from an
        // earlier failed start (initdb writes PG_VERSION first, so there is
        // no real data in it); initdb refuses a non-empty directory, which
        // would otherwise make every retry fail forever.
        if (Directory.Exists(ServerPaths.PgDataDir) && Directory.EnumerateFileSystemEntries(ServerPaths.PgDataDir).Any())
        {
            LogStartup("clearing incomplete pgdata (no PG_VERSION) before initdb");
            Directory.Delete(ServerPaths.PgDataDir, recursive: true);
        }
        Directory.CreateDirectory(ServerPaths.PgDataDir);
        var pwFile = Path.Combine(Path.GetTempPath(), $"tellerklar-pg-{Guid.NewGuid():N}.txt");
        // Trust auth is fine here: Postgres is bound to 127.0.0.1 only,
        // never exposed to the LAN (same reasoning docker-compose.yml
        // already documents for its own `postgres` service) — the
        // password in the connection string exists only to satisfy
        // Prisma's URL format, not for real access control.
        File.WriteAllText(pwFile, "embedded");
        try
        {
            var exit = await RunToolAsync(
                Path.Combine(ServerPaths.PostgresBinDir, "initdb.exe"),
                $"-D \"{ServerPaths.PgDataDir}\" -U tellerklar -A trust -E UTF8 --pwfile=\"{pwFile}\"",
                ServerPaths.PostgresBinDir,
                env: null,
                "initdb",
                ct);
            if (exit != 0) throw new InvalidOperationException($"initdb failed: {DescribeExitCode(exit)} — see {ServerPaths.ServerLogDir}");
        }
        finally
        {
            File.Delete(pwFile);
        }
    }

    private enum PostgresStatus
    {
        /// <summary>pg_ctl status confirmed a live postmaster for OUR OWN data directory.</summary>
        Running,

        /// <summary>
        /// No live postmaster for this data directory. If postmaster.pid is
        /// left over from an unclean shutdown (Task Manager kill, forced
        /// Windows restart), pg_ctl's own startup logic — not us — decides
        /// it's stale and cleans it up; we never delete postmaster.pid
        /// ourselves.
        /// </summary>
        NotRunning,

        /// <summary>
        /// The data directory itself couldn't be read (missing/corrupted/
        /// permissions) — distinct from NotRunning so callers don't treat a
        /// broken data directory as a plain "not started yet."
        /// </summary>
        DataDirInaccessible,
    }

    /// <summary>
    /// pg_ctl status is Postgres's own authoritative answer to "is a
    /// postmaster running for this data directory" — it reads
    /// postmaster.pid and verifies the recorded PID is genuinely alive
    /// using the platform's own liveness primitives, which is far more
    /// reliable than reimplementing that check by hand: Windows recycles
    /// PIDs fast enough that a bare "does a process with this PID exist"
    /// test is a real false-positive risk. This also answers "does the
    /// running instance actually belong to TellerKlar" for free, since it
    /// inspects OUR data directory specifically — unlike a raw TCP connect
    /// to the port, which would report "running" for ANY process that
    /// happens to be listening there, ours or not.
    /// </summary>
    private async Task<PostgresStatus> GetPostgresStatusAsync(CancellationToken ct)
    {
        var exitCode = await RunToolAsync(
            Path.Combine(ServerPaths.PostgresBinDir, "pg_ctl.exe"),
            $"status -D \"{ServerPaths.PgDataDir}\"",
            ServerPaths.PostgresBinDir,
            env: null,
            "pg_ctl-status",
            ct);
        // Documented pg_ctl exit codes: 0 = running, 3 = not running (data
        // dir readable), 4 = data directory not accessible.
        return exitCode switch
        {
            0 => PostgresStatus.Running,
            3 => PostgresStatus.NotRunning,
            _ => PostgresStatus.DataDirInaccessible,
        };
    }

    private async Task VerifyPostgresVersionCompatibleAsync(string versionFilePath, CancellationToken ct)
    {
        var dataDirMajor = (await File.ReadAllTextAsync(versionFilePath, ct)).Trim();
        var bundledMajor = await GetBundledPostgresMajorVersionAsync(ct);
        LogStartup($"postgres version check: data dir={dataDirMajor}, bundled={bundledMajor}");
        if (dataDirMajor == bundledMajor) return;

        throw new InvalidOperationException(
            $"This update includes a newer PostgreSQL version (major {bundledMajor}) than the one your existing " +
            $"database was created with (major {dataDirMajor}).\n\n" +
            "Your restaurant data has NOT been touched or deleted. Automatic upgrades between major PostgreSQL " +
            "versions aren't supported yet — please contact support, or reinstall the previous TellerKlar " +
            "version to keep using your existing data until an upgrade path is available.");
    }

    private async Task<string> GetBundledPostgresMajorVersionAsync(CancellationToken ct)
    {
        var (exitCode, stdout, _) = await RunToolCapturedAsync(
            Path.Combine(ServerPaths.PostgresBinDir, "pg_ctl.exe"),
            "-V",
            ServerPaths.PostgresBinDir,
            env: null,
            "pg_ctl-version",
            ct);
        // Expected format: "pg_ctl (PostgreSQL) 16.15" -> "16".
        var match = Regex.Match(stdout, @"(\d+)(?:\.\d+)*");
        if (exitCode != 0 || !match.Success)
        {
            throw new InvalidOperationException("Could not determine the bundled PostgreSQL version (pg_ctl -V failed).");
        }
        return match.Groups[1].Value;
    }

    private async Task StartPostgresAsync(CancellationToken ct)
    {
        var status = await GetPostgresStatusAsync(ct);
        LogStartup($"existing postgres process detection: {status}");
        if (status == PostgresStatus.Running)
        {
            // Genuinely TellerKlar's own Postgres (confirmed against our
            // data directory, not just "something answers on the port")
            // from a prior launch that wasn't stopped cleanly. Reuse it
            // instead of starting a second instance.
            return;
        }

        var logPath = Path.Combine(ServerPaths.ServerLogDir, "postgres.log");
        var opts = $"-p {ServerPaths.PostgresPort} -c listen_addresses=127.0.0.1";
        var startArgs = $"start -D \"{ServerPaths.PgDataDir}\" -l \"{logPath}\" -w -t 30 -o \"{opts}\"";
        LogStartup($"starting postgres: pg_ctl {startArgs}");
        // RunDetachedToolAsync, not RunToolAsync: pg_ctl spawns postgres.exe
        // (a long-running detached child) — see that method's comment for
        // why redirecting output here hangs forever instead of returning
        // once pg_ctl's own -w/-t 30 wait completes.
        var exit = await RunDetachedToolAsync(
            Path.Combine(ServerPaths.PostgresBinDir, "pg_ctl.exe"),
            startArgs,
            ServerPaths.PostgresBinDir,
            ct);
        LogStartup($"pg_ctl start exit code: {exit}");
        if (exit != 0)
        {
            throw new InvalidOperationException($"pg_ctl start failed: {DescribeExitCode(exit)}\n\n{DiagnosePostgresFailure(logPath)}");
        }
    }

    // Windows loader failures kill a process before it can log anything, so
    // an empty postgres.log plus one of these exit codes is the signature of
    // a missing/blocked DLL rather than a database problem.
    private static string DescribeExitCode(int exit) => unchecked((uint)exit) switch
    {
        0xC0000135 => $"exit code {exit} (a required DLL was not found — the Visual C++ runtime is missing or blocked)",
        0xC000007B => $"exit code {exit} (a DLL could not be loaded — 32/64-bit mismatch or corrupted runtime)",
        0xC0000142 => $"exit code {exit} (a DLL failed to initialize)",
        0xC0000409 or 0xC0000005 => $"exit code {exit} (the program crashed on startup)",
        _ => $"exit code {exit}",
    };

    /// <summary>
    /// Best-effort classification of the most common real pg_ctl start
    /// failures from postgres.log's own tail, so the error at least points
    /// somewhere useful instead of a bare "did not start." The raw tail is
    /// always included too — these patterns are not guaranteed to cover
    /// every real cause, and the full log stays available at logPath
    /// regardless (never hidden behind just this summary).
    /// </summary>
    private static string DiagnosePostgresFailure(string logPath)
    {
        string tail;
        try
        {
            var lines = File.Exists(logPath) ? File.ReadAllLines(logPath) : Array.Empty<string>();
            tail = string.Join(Environment.NewLine, lines.TakeLast(15));
        }
        catch
        {
            tail = "(could not read postgres.log)";
        }

        string headline = tail switch
        {
            _ when tail.Contains("Address already in use", StringComparison.OrdinalIgnoreCase)
                || tail.Contains("bind(", StringComparison.OrdinalIgnoreCase) =>
                $"Port {ServerPaths.PostgresPort} is already in use by another program on this PC.",
            _ when tail.Contains("Permission denied", StringComparison.OrdinalIgnoreCase)
                || tail.Contains("Access is denied", StringComparison.OrdinalIgnoreCase) =>
                "TellerKlar doesn't have permission to access its local database files.",
            _ when tail.Contains("database files are incompatible", StringComparison.OrdinalIgnoreCase) =>
                "The local database files are incompatible with this PostgreSQL version.",
            _ when tail.Length == 0 =>
                "PostgreSQL did not start, and produced no log output — this may be an interrupted or corrupted database.",
            _ => "PostgreSQL did not start.",
        };

        return tail.Length == 0
            ? $"{headline}\n\nSee {logPath} for details."
            : $"{headline}\n\nSee {logPath} for the full technical log. Last lines:\n{tail}";
    }

    private async Task EnsureDatabaseCreatedAsync(CancellationToken ct)
    {
        // Idempotent: createdb fails harmlessly if "tellerklar" already
        // exists (checked by exit code / stderr rather than treated as fatal).
        // Scoped timeout (not just the overall StartAsync budget): a hang
        // here previously burned the entire 15-minute outer budget with no
        // way to tell which step was actually stuck — see WithTimeoutAsync.
        var (exitCode, _, stderr) = await WithTimeoutAsync(ct, TimeSpan.FromSeconds(30), "createdb", innerCt =>
            RunToolCapturedAsync(
                Path.Combine(ServerPaths.PostgresBinDir, "createdb.exe"),
                "-U tellerklar -h 127.0.0.1 -p " + ServerPaths.PostgresPort + " tellerklar",
                ServerPaths.PostgresBinDir,
                env: null,
                "createdb",
                innerCt));
        if (exitCode != 0 && !stderr.Contains("already exists", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"Could not create the database: {stderr}");
        }
    }

    // --- First-run secrets / config ----------------------------------------

    private void WriteBackendEnv()
    {
        var jwtSecret = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)); // 64 hex chars, well over the 32-char minimum main.ts enforces
        var lines = new[]
        {
            $"JWT_SECRET={jwtSecret}",
            $"DATABASE_URL=postgresql://tellerklar:embedded@127.0.0.1:{ServerPaths.PostgresPort}/tellerklar",
            $"PORT={ServerPaths.BackendPort}",
            $"CORS_ORIGIN=http://localhost:{ServerPaths.WebPort}",
            $"COOKIE_SECURE=false",
            $"UPLOADS_DIR={ServerPaths.UploadsDir}",
            $"NODE_ENV=production",
            // First-run setup token: the backend writes it here (and to its log) while no owner exists.
            $"SETUP_TOKEN_FILE={Path.Combine(ServerPaths.DataDir, "setup-token.txt")}",
        };
        File.WriteAllLines(ServerPaths.BackendEnvPath, lines, Encoding.UTF8);
    }

    private Dictionary<string, string> ReadBackendEnv()
    {
        var env = new Dictionary<string, string>();
        foreach (var line in File.ReadAllLines(ServerPaths.BackendEnvPath))
        {
            var idx = line.IndexOf('=');
            if (idx <= 0) continue;
            env[line[..idx]] = line[(idx + 1)..];
        }
        return env;
    }

    // --- Backend ------------------------------------------------------------

    /// <summary>
    /// True when every migration folder this build ships is already recorded as applied in _prisma_migrations. Asked
    /// with psql (a native tool that answers in well under a second) instead of starting the Prisma CLI. Any doubt -
    /// psql missing or failing, no table yet (first run), a pending or rolled-back migration - returns false, and the
    /// real `prisma migrate deploy` runs exactly as before.
    /// </summary>
    private async Task<bool> AllMigrationsAppliedAsync(CancellationToken ct)
    {
        try
        {
            var migrationsDir = Path.Combine(ServerPaths.BackendWorkingDir, "prisma", "migrations");
            var psql = Path.Combine(ServerPaths.PostgresBinDir, "psql.exe");
            if (!Directory.Exists(migrationsDir) || !File.Exists(psql)) return false;
            var shipped = Directory.GetDirectories(migrationsDir)
                .Where(d => File.Exists(Path.Combine(d, "migration.sql")))
                .Select(Path.GetFileName)
                .ToList();
            if (shipped.Count == 0) return false;

            var (exit, stdout, _) = await WithTimeoutAsync(ct, TimeSpan.FromSeconds(20), "migration check", innerCt =>
                RunToolCapturedAsync(
                    psql,
                    $"-h 127.0.0.1 -p {ServerPaths.PostgresPort} -U tellerklar -d tellerklar -X -A -t -c " +
                    "\"select migration_name from _prisma_migrations where finished_at is not null and rolled_back_at is null\"",
                    ServerPaths.PostgresBinDir,
                    env: null,
                    "migration-check",
                    innerCt));
            if (exit != 0) return false;
            var applied = new HashSet<string>(
                stdout.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 0), StringComparer.Ordinal);
            var pending = shipped.Where(m => !applied.Contains(m!)).ToList();
            if (pending.Count > 0) LogStartup($"migrations pending: {pending.Count} (first: {pending[0]})");
            return pending.Count == 0;
        }
        catch (Exception ex)
        {
            LogStartup($"migration check failed, running migrate deploy: {ex.Message}");
            return false;
        }
    }

    // Node's on-disk compile cache (Node 22.1+): the second and later starts reuse the compiled bytecode of every
    // module instead of parsing thousands of JS files again. Keyed by file content, so an update just adds entries.
    private static void AddNodeCompileCache(Dictionary<string, string> env)
    {
        try
        {
            var dir = Path.Combine(ServerPaths.DataDir, "node-compile-cache");
            Directory.CreateDirectory(dir);
            env["NODE_COMPILE_CACHE"] = dir;
        }
        catch
        {
            // optional speed-up only
        }
    }

    private async Task RunMigrationsAsync(CancellationToken ct)
    {
        var env = ReadBackendEnv();
        AddNodeCompileCache(env);
        var prismaCli = Path.Combine(ServerPaths.BackendWorkingDir, ServerPaths.BackendPrismaCliRelativePath);
        var exit = await WithTimeoutAsync(ct, TimeSpan.FromMinutes(2), "prisma migrate deploy", innerCt =>
            RunToolAsync(
                ServerPaths.NodeExePath,
                $"\"{prismaCli}\" migrate deploy",
                ServerPaths.BackendWorkingDir,
                env,
                "migrate",
                innerCt));
        if (exit != 0)
        {
            throw new InvalidOperationException($"Database migration failed (exit {exit}) — see {ServerPaths.ServerLogDir}");
        }
    }

    private void StartBackend()
    {
        var env = ReadBackendEnv();
        AddNodeCompileCache(env);
        var mainJs = Path.Combine(ServerPaths.BackendWorkingDir, ServerPaths.BackendMainJsRelativePath);
        _backend = StartLongRunning(ServerPaths.NodeExePath, $"\"{mainJs}\"", ServerPaths.BackendWorkingDir, env, "backend");
    }

    private void StartWeb()
    {
        var env = new Dictionary<string, string>
        {
            ["PORT"] = ServerPaths.WebPort.ToString(),
            // 0.0.0.0, not localhost: other LAN devices' browsers need to
            // reach this port directly — that's the whole point.
            ["HOSTNAME"] = "0.0.0.0",
        };
        AddNodeCompileCache(env);
        _web = StartLongRunning(ServerPaths.NodeExePath, $"\"{ServerPaths.WebServerScriptRelativePath}\"", ServerPaths.WebDir, env, "web");
    }

    private Process StartLongRunning(string exe, string args, string workingDir, Dictionary<string, string> env, string logName)
    {
        var psi = BuildStartInfo(exe, args, workingDir, env);
        var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };

        var logPath = Path.Combine(ServerPaths.ServerLogDir, $"{logName}.log");
        StreamWriter logWriter;
        try
        {
            logWriter = new StreamWriter(File.Open(logPath, FileMode.Create, FileAccess.Write, FileShare.Read)) { AutoFlush = true };
        }
        catch (IOException ex)
        {
            // Program.cs's single-instance mutex should make this
            // unreachable in normal operation — a second launch never gets
            // far enough to call StartAsync at all. This is a defense-in-
            // depth diagnostic for whatever else could still hold the
            // handle (antivirus/backup software scanning the log, a prior
            // instance still inside its own StopAsync shutdown window) so
            // the failure reads as actionable instead of a bare Win32
            // "being used by another process" with no context.
            throw new InvalidOperationException(
                $"Could not open {logPath} — it's in use by another process. If TellerKlar is " +
                "already running, check the system tray (it minimizes there instead of exiting) " +
                $"before reopening it.\n\n({ex.Message})", ex);
        }
        proc.OutputDataReceived += (_, e) => { if (e.Data is not null) logWriter.WriteLine(e.Data); };
        proc.ErrorDataReceived += (_, e) => { if (e.Data is not null) logWriter.WriteLine(e.Data); };
        proc.Exited += (_, _) =>
        {
            logWriter.Dispose();
            if (!_stopping)
            {
                Faulted?.Invoke($"The {logName} process stopped unexpectedly. See {logPath} for details.");
            }
        };

        proc.Start();
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();
        return proc;
    }

    private void StopProcess(ref Process? proc, string name)
    {
        if (proc is null) return;
        try
        {
            if (!proc.HasExited)
            {
                proc.Kill(entireProcessTree: true);
                proc.WaitForExit(5000);
            }
        }
        catch
        {
            // best-effort shutdown
        }
        finally
        {
            proc.Dispose();
            proc = null;
        }
    }

    // --- Process/health helpers ---------------------------------------------

    // Bounds an individual step to its own timeout instead of relying on
    // the overall StartAsync budget — a hang here previously burned the
    // entire outer timeout (minutes) with the only symptom being "backend
    // never became healthy" and no way to tell which specific step never
    // finished. Distinguishes an inner timeout (this helper's own
    // CancelAfter firing) from the caller's own cancellation, so the
    // resulting error message is actually attributable.
    private static async Task<T> WithTimeoutAsync<T>(
        CancellationToken ct, TimeSpan timeout, string label, Func<CancellationToken, Task<T>> action)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        try
        {
            return await action(cts.Token);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException($"{label} did not complete within {timeout.TotalSeconds:0}s.");
        }
    }

    private static ProcessStartInfo BuildStartInfo(string exe, string args, string workingDir, Dictionary<string, string>? env)
    {
        var psi = new ProcessStartInfo
        {
            FileName = exe,
            Arguments = args,
            WorkingDirectory = workingDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        if (env is not null)
        {
            foreach (var (key, value) in env) psi.EnvironmentVariables[key] = value;
        }
        return psi;
    }

    // Redirecting stdout/stderr without draining both concurrently risks a
    // deadlock the moment either OS pipe buffer fills (a few KB is enough)
    // — the child blocks writing, we're blocked waiting for it to exit.
    // Both streams are always read out in full before WaitForExitAsync.
    private static async Task<(int ExitCode, string Stdout, string Stderr)> RunToolCapturedAsync(
        string exe, string args, string workingDir, Dictionary<string, string>? env, string logName, CancellationToken ct)
    {
        var psi = BuildStartInfo(exe, args, workingDir, env);
        using var proc = Process.Start(psi)!;
        var stdoutTask = proc.StandardOutput.ReadToEndAsync(ct);
        var stderrTask = proc.StandardError.ReadToEndAsync(ct);
        await Task.WhenAll(stdoutTask, stderrTask);
        await proc.WaitForExitAsync(ct);

        var logPath = Path.Combine(ServerPaths.ServerLogDir, $"{logName}.log");
        try
        {
            File.WriteAllText(logPath, stdoutTask.Result + Environment.NewLine + stderrTask.Result);
        }
        catch
        {
            // logging is best-effort
        }
        return (proc.ExitCode, stdoutTask.Result, stderrTask.Result);
    }

    private static async Task<int> RunToolAsync(string exe, string args, string workingDir, Dictionary<string, string>? env, string logName, CancellationToken ct)
    {
        var (exitCode, _, _) = await RunToolCapturedAsync(exe, args, workingDir, env, logName, ct);
        return exitCode;
    }

    // For a command that spawns a genuinely long-running DETACHED child
    // (specifically pg_ctl start, whose whole job is to launch postgres.exe
    // and then exit once it's confirmed ready) — NOT redirected, unlike
    // RunToolCapturedAsync/RunToolAsync above. Redirected stdout/stderr
    // pipe handles are inherited by default into any child THAT child
    // process spawns; postgres.exe never closes them (it's a server, not a
    // one-shot tool), so ReadToEndAsync on that pipe blocks forever even
    // after pg_ctl.exe itself has long since exited — confirmed on real
    // CI: pg_ctl start (with its own -w -t 30 timeout) returned instantly,
    // but the C# call reading its output hung for the full 15-minute
    // outer budget waiting for EOF that postgres.exe's still-open handle
    // was never going to produce. No log content is lost by not
    // redirecting here — pg_ctl start's own -l flag already writes
    // postgres's real diagnostic output to postgres.log directly.
    private static async Task<int> RunDetachedToolAsync(string exe, string args, string workingDir, CancellationToken ct)
    {
        var psi = new ProcessStartInfo
        {
            FileName = exe,
            Arguments = args,
            WorkingDirectory = workingDir,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        using var proc = Process.Start(psi)!;
        await proc.WaitForExitAsync(ct);
        return proc.ExitCode;
    }

    /// <summary>
    /// Waits for the process's health URL. Ends at once, with the end of that process's own log, if the process exits
    /// (a crash at boot used to be reported only after the whole wait, as a bare "did not become healthy", with the
    /// real reason left in backend.log). While it is alive but slow, the status line says how long it has been.
    /// </summary>
    private async Task WaitForHttpHealthAsync(string url, TimeSpan timeout, Process? proc, string logName, CancellationToken ct)
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        var started = DateTime.UtcNow;
        var deadline = started + timeout;
        Exception? lastError = null;
        var logPath = Path.Combine(ServerPaths.ServerLogDir, $"{logName}.log");
        while (DateTime.UtcNow < deadline)
        {
            ct.ThrowIfCancellationRequested();
            if (proc is not null && HasExited(proc))
            {
                var code = SafeExitCode(proc);
                LogStartup($"{logName} exited during start-up (exit {code})");
                throw new InvalidOperationException(
                    $"The {logName} stopped while starting (exit code {code}).\n\n{LogTail(logPath, 20)}\n\nFull log: {logPath}");
            }
            try
            {
                using var response = await client.GetAsync(url, ct);
                if (response.IsSuccessStatusCode) return;
                lastError = new HttpRequestException($"HTTP {(int)response.StatusCode}");
            }
            catch (Exception ex) when (ex is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                lastError = ex;
            }
            var waited = (int)(DateTime.UtcNow - started).TotalSeconds;
            if (waited >= 15 && waited % 5 < 1)
            {
                Report($"Starting the {logName}… ({waited}s - the first start after installing or updating takes longer)");
            }
            await Task.Delay(500, ct);
        }
        LogStartup($"{logName} health check timed out after {timeout.TotalSeconds:0}s: {lastError?.Message}");
        throw new TimeoutException(
            $"{url} did not become healthy within {timeout.TotalMinutes:0} minutes ({lastError?.Message ?? "no answer"}).\n\n{LogTail(logPath, 20)}\n\nFull log: {logPath}",
            lastError);
    }

    private static bool HasExited(Process p)
    {
        try { return p.HasExited; } catch { return false; }
    }

    private static string SafeExitCode(Process p)
    {
        try { return DescribeExitCode(p.ExitCode); } catch { return "unknown"; }
    }

    /// <summary>Last lines of a log that may still be open for writing by the process.</summary>
    private static string LogTail(string path, int lines)
    {
        try
        {
            if (!File.Exists(path)) return "(no log was written)";
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var reader = new StreamReader(fs);
            var all = reader.ReadToEnd().Split('\n').Select(l => l.TrimEnd('\r')).Where(l => l.Length > 0).ToArray();
            if (all.Length == 0) return "(the log is empty)";
            return "Last lines of the log:\n" + string.Join("\n", all.TakeLast(lines));
        }
        catch (Exception ex)
        {
            return $"(could not read {Path.GetFileName(path)}: {ex.Message})";
        }
    }

    private void Report(string message) => StatusChanged?.Invoke(message);

    /// <summary>
    /// Structured, append-only startup log distinct from supervisor-error.log
    /// (that one only captures a fatal exception; this one captures the
    /// step-by-step lifecycle so a non-fatal but confusing run — e.g.
    /// "reused an existing Postgres instance" — is still diagnosable
    /// afterward). Never pass secrets here — DATABASE_URL/JWT_SECRET must
    /// never appear in this file.
    /// </summary>
    private static void LogStartup(string message)
    {
        try
        {
            File.AppendAllText(
                Path.Combine(ServerPaths.ServerLogDir, "startup.log"),
                $"{DateTime.UtcNow:O} {message}{Environment.NewLine}");
        }
        catch
        {
            // best-effort, same as supervisor-error.log
        }
    }

    public void Dispose()
    {
        StopProcess(ref _web, "web");
        StopProcess(ref _backend, "backend");
    }
}
