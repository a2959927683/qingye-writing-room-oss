#requires -Version 7.2
# Integration test: actual Setup + .lnk + tray executable. No write to the real profile or uninstall key.
[CmdletBinding()] param(
  [ValidatePattern('^\d{1,4}\.\d{1,4}\.\d{1,4}\.\d{1,4}$')][string]$Version='0.1.2.2',
  [switch]$Browser,[switch]$Recovery,[switch]$FreshOnly,[switch]$BundleGit
)
if ($Recovery -and $FreshOnly) { throw 'Use two separate runs: -FreshOnly and -Recovery' }
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$src = (Resolve-Path "$PSScriptRoot\..\..").Path
$root = Split-Path $src -Parent
$delivery = Join-Path $root delivery
$productVersion = (Get-Content -Raw -LiteralPath "$src\package.json" | ConvertFrom-Json).version
$suffix = if ($BundleGit) { '-local' } else { '' }
$setup = Join-Path $delivery "Qingye-Setup-$Version-x64$suffix.exe"
$gitPin = (Get-Content -Raw -LiteralPath "$PSScriptRoot\sources.lock.json" | ConvertFrom-Json).git
$baseline = Join-Path $root 'work\Qingye-Baseline.exe'
if ($FreshOnly) { $baseline = $setup }
$fixture = Join-Path $root ("test\青野 测试 "+[Guid]::NewGuid().ToString('N').Substring(0,6))
$prog = "$fixture\Program"
$entry = "$prog\app\Qingye.exe"
$lnk = "$fixture\Menu\青野写作室.lnk"
$data = "$fixture\Profile\data"
$log = "$fixture\test.log"
foreach($p in @($fixture,"$fixture\tmp")){ [IO.Directory]::CreateDirectory($p)|Out-Null }
[IO.File]::WriteAllText("$fixture\.qingye-sandbox","Qingye installation test only")
$env:TEMP = $env:TMP = "$fixture\tmp"
$env:QINGYE_INSTALL_TEST_ROOT = $fixture
$env:QINGYE_TEST_FAULT = $null
$floor = "$fixture\Profile\.last-core-version"
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
$env:NODE_PATH=$null
$env:NODE_OPTIONS=$null
$env:WRITE_AUTH_ENABLED='0' # intentionally ignored by the installed launcher
$env:HOST='0.0.0.0'         # intentionally ignored by the installed launcher
$env:WRITE_DATA_DIR="$fixture\must-not-use"
function Log([string]$Text) {
  $s = ('{0:u} {1}' -f (Get-Date).ToUniversalTime(),$Text)
  Add-Content -LiteralPath $log -Value $s -Encoding utf8
  Write-Host $s
}
function Check([bool]$Condition,[string]$Text) { if (-not $Condition) { throw $Text } }
function RunInstaller([string]$Exe,[int]$Expected=0) {
  if (-not (Test-Path -LiteralPath "$fixture\.qingye-sandbox")) { throw 'Missing isolation marker' }
  $flags = @('/S','/QYTEST')
  # The normal NSIS uninstaller re-execs from TEMP. Use its documented direct mode only for the blocked case to read the exit code from the real process.
  if ($Expected -ne 0 -and (Split-Path $Exe -Leaf) -eq 'Uninstall.exe') { $flags += "_?=$prog" }
  $audit = "$fixture\online-verify.log"
  $seen = if (Test-Path $audit) { [IO.File]::ReadAllLines($audit).Count } else { 0 }
  $p = Start-Process -FilePath $Exe -WorkingDirectory $fixture -ArgumentList $flags -WindowStyle Hidden -Wait -PassThru
  Check ($p.ExitCode -eq $Expected) "$(Split-Path $Exe -Leaf) exit=$($p.ExitCode), expected=$Expected"
  Log "PASS $(Split-Path $Exe -Leaf) /S /QYTEST exit=$($p.ExitCode)"
  if (-not $BundleGit -and $Exe -eq $setup) {
    $records = if (Test-Path $audit) { @([IO.File]::ReadAllLines($audit)) } else { @() }
    $records = @($records | Where-Object { $_ })
    $n = if ($Expected -in 0,71,49,63) { 1 } else { 0 }
    Check ($records.Count -eq ($seen+$n)) 'Unexpected network validation count'
    if ($n) {
      Check ($records[-1] -ceq "HTTPS 200 bytes=$($gitPin.bytes) sha256=$($gitPin.hash)") 'Download proof mismatch'
      Log ("PASS " + $records[-1])
    }
  }
}

function VerifyGit {
  $tree = "$prog\app\runtime\git"
  $rows = [Collections.Generic.List[string]]::new()
  [long]$size = 0
  foreach ($f in Get-ChildItem -LiteralPath $tree -Recurse -Force -File) {
    $rel = [IO.Path]::GetRelativePath($tree,$f.FullName).Replace('\','/')
    $size += $f.Length
    $rows.Add(($rel + [char]9 + $f.Length + [char]9 + (Get-FileHash -LiteralPath $f.FullName).Hash.ToLowerInvariant()))
  }
  $rows.Sort([StringComparer]::Ordinal)
  $sum = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(($rows -join [char]10)))).ToLowerInvariant()
  Check ($rows.Count -eq 332 -and $size -eq $gitPin.unpackedBytes -and $sum -ceq $gitPin.treeSha256) 'Installed Git tree differs from official ZIP'
  Check (!(Test-Path "$prog\app\GitDownload.exe")) 'Installer helper left in app'
  Log "PASS MinGit inventory $($rows.Count) files $size bytes treeSHA256=$sum"
}
function InspectOnline {
  # Stop this exact Setup after it unpacks the app and BEFORE the helper or network is used.
  try {
    $env:QINGYE_TEST_FAULT = 'inspect-payload'
    RunInstaller $setup 73
  } finally { $env:QINGYE_TEST_FAULT = $null }
  $payload = "$prog\.qy-update\incoming"
  Check ((Test-Path "$payload\Qingye.exe") -and !(Test-Path "$payload\runtime\git")) 'Unexpected online payload'
  $paths = [Collections.Generic.List[string]]::new()
  foreach ($f in Get-ChildItem -LiteralPath $payload -File -Force -Recurse) {
    $rel = [IO.Path]::GetRelativePath($payload,$f.FullName).Replace('\','/')
    Check ($rel -notmatch '(^|/)(\.git|\.env(\..*)?|\.npmrc|app\.db.*|id_rsa|__tests__|tests?|fixtures?|\.history|browser-test|system-test|test[._-][^/]+)(/|$)|\.test\.|\.(zip|7z|tgz|ps1|cmd|bat|key|pfx|pem|nsi)$|(^|/)(GitDownload|git|bash|sh)\.exe$|(^|/)(acceptance|harness|browser-check|smoke)[.-]') "Unexpected payload file: $rel"
    if ($f.Extension -eq '.exe') { Check ($rel -in 'Qingye.exe','runtime/node.exe') "Unexpected executable: $rel" }
    if ($f.Extension -in '.js','.mjs','.cjs','.ts','.json','.txt','.md','.html') {
      $body = [IO.File]::ReadAllText($f.FullName)
      Check ($body -cnotmatch '(?:\bsk-(?:proj-)?[A-Za-z0-9_-]{30,}|\bgh[pousr]_[A-Za-z0-9]{34,}|-----BEGIN (?:OPENSSH |RSA |EC )?PRIVATE KEY-----|qingye_local|归航测试)') "Possible credential or test fixture in $rel"
    }
    $paths.Add($rel)
  }
  Check ($paths.Count -gt 200 -and $paths.Contains('runtime/node.exe')) 'Unpacked installer payload is incomplete'
  $paths.Sort([StringComparer]::Ordinal)
  [IO.File]::WriteAllLines("$fixture\payload-paths.txt",$paths)
  Log "PASS pre-network Setup extraction: $($paths.Count) app files; no Git tree/archives, project harness, test fixtures or matched secret patterns"
}
function AssertGitRemoved {
  Check (!(Test-Path "$prog\app\runtime\git\cmd\git.exe")) 'Git remained in installed app'
  if (Test-Path -LiteralPath $prog) {
    $left = @(Get-ChildItem -LiteralPath $prog -Recurse -File -Force | Where-Object { $_.FullName -match '\\runtime\\git\\' })
    Check ($left.Count -eq 0) 'Git remained in an installation staging or retained directory'
  }
  Log 'PASS no MinGit files remain under program, candidate or retained directories'
}
function CheckInterruptedUninstall {
  $tx = "$prog\.qy-update"
  Check (!(Test-Path $tx)) 'Expected a clean staging area before interruption test'
  [IO.Directory]::CreateDirectory("$tx\incoming\runtime\git\cmd") | Out-Null
  [IO.File]::WriteAllText("$tx\owned",'QingyeWritingRoom')
  [IO.File]::WriteAllText("$tx\incoming\unrelated.note",'preserve')
  Copy-Item -LiteralPath "$prog\app\runtime\git\cmd\git.exe" -Destination "$tx\incoming\runtime\git\cmd\git.exe"
  $lease = [IO.File]::Open("$tx\fetch.lock",[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
  try {
    RunInstaller $setup 64
    RunInstaller "$prog\Uninstall.exe" 64
    Check ((Test-Path $entry) -and (Test-Path "$tx\incoming\runtime\git\cmd\git.exe")) 'Active helper was disturbed'
  } finally { $lease.Dispose() }
  Log 'PASS held download lease blocked installation and uninstallation without removing the candidate'
}
function CheckBlockedReinstall {
  $tx = "$prog\.qy-update"
  $note = "$tx\incoming\unrelated.note"
  $proof = "$fixture\residue-message.txt"
  Check ((Test-Path -LiteralPath "$prog\.qingye-owned-v1" -PathType Leaf) -and
    !(Test-Path -LiteralPath "$tx\owned") -and !(Test-Path -LiteralPath "$tx\pending")) 'Expected unowned staging residue, not a recovery or foreign install'
  Check (!(Test-Path -LiteralPath $proof)) 'Unexpected stale residue diagnostic'
  $hash = (Get-FileHash -LiteralPath $note).Hash
  try {
    # Even if this guard regresses, never start a second MinGit download.
    if (!$BundleGit) { $env:QINGYE_TEST_FAULT = 'inspect-payload' }
    RunInstaller $setup 50
  } finally { $env:QINGYE_TEST_FAULT = $null }
  Check ((Get-FileHash -LiteralPath $note).Hash -ceq $hash) 'Blocked retry changed unrecognized content'
  Check (($last -ceq (Snapshot)) -and [IO.File]::ReadAllText($floor) -ceq $v2) 'Blocked retry changed data or version floor'
  foreach ($path in @("$tx\owned","$tx\pending","$prog\app","$prog\Uninstall.exe",$lnk,"$fixture\registration.ini")) {
    Check (!(Test-Path -LiteralPath $path)) 'Blocked retry installed or claimed content'
  }
  # Other failures also return 50. Check the actual message, including both full paths.
  Check (Test-Path -LiteralPath $proof -PathType Leaf) 'Missing staging diagnostic'
  $lines = [IO.File]::ReadAllLines($proof)
  Check ($lines -ccontains $tx -and $lines -ccontains $data) 'Wrong or truncated staging or manuscript path'
  foreach ($part in @('未覆盖','程序和数据目录以外','私人空文件夹','整个移到','保留','同一安装包','不要删除文件','不要移动或删除书稿数据目录')) {
    Check (($lines -join ' ').Contains($part)) "Missing staging recovery instruction: $part"
  }
  Log 'PASS unowned staging blocked reinstall with recovery instructions; unrelated file, profile and version floor intact'
}
function Installed {
  foreach($path in @($entry,$lnk,"$prog\.qingye-test","$prog\.qingye-owned-v1","$prog\Uninstall.exe","$prog\app\dist\index.html","$prog\app\runtime\node.exe","$prog\app\runtime\git\cmd\git.exe","$prog\app\notices\npm-licenses.txt")){
    Check (Test-Path -LiteralPath $path -PathType Leaf) "Missing $path"
  }
  Check (-not (Test-Path "$prog\app\runtime\npm.cmd")) 'No npm should be needed'
  $shell = New-Object -ComObject WScript.Shell
  $link = $shell.CreateShortcut($lnk)
  Check ($link.TargetPath -eq $entry) "Shortcut target mismatch $($link.TargetPath)"
  Check (-not $link.Arguments) 'Shortcut is not the production entry'
  $v = (Get-Item -LiteralPath $entry).VersionInfo.FileVersion
  Check ($v -eq [IO.File]::ReadAllText("$prog\app\.qingye-payload")) 'Mismatch in package version'
  if ($v -eq $Version) {
    Check ((Get-Item -LiteralPath $entry).VersionInfo.ProductVersion -ceq $productVersion) 'Launcher product version mismatch'
    Check ([IO.File]::ReadAllLines("$fixture\registration.ini") -ccontains "version=$productVersion") 'Displayed version mismatch'
    Log "PASS product $productVersion, Windows build $v"
  }
  Log "PASS installed version $v, unmodified Start menu command -> $($link.TargetPath)"
  return $v
}
function OpeningCount {
  if (-not (Test-Path "$fixture\opened.tsv")) { return 0 }
  return [IO.File]::ReadAllLines("$fixture\opened.tsv").Count
}
function OpenRoom {
  Check (Test-Path -LiteralPath "$prog\.qingye-test") 'Refuse to open a production target'
  $count = OpeningCount
  Start-Process -FilePath $lnk -WorkingDirectory "$prog\app" -WindowStyle Hidden
  $until = (Get-Date).AddSeconds(100)
  while ((OpeningCount) -le $count) {
    if(Test-Path "$fixture\launcher-error.txt"){ throw [IO.File]::ReadAllText("$fixture\launcher-error.txt") }
    if((Get-Date) -gt $until){ throw 'Launcher timeout' }
    Start-Sleep -Milliseconds 200
  }
  $cols = [IO.File]::ReadAllLines("$fixture\opened.tsv")[-1].Split([char]9)
  Check ($cols.Length -eq 3 -and $cols[2] -match '^http://127\.0\.0\.1:\d{1,5}/$') 'Invalid local URL'
  $launcher = Get-Process -Id ([int]$cols[0])
  $service = Get-Process -Id ([int]$cols[1])
  Check ($launcher.Path -eq $entry -and $service.Path -eq "$prog\app\runtime\node.exe") 'Wrong runtime path'
  $script:base = $cols[2]
  $script:running = $true
  $script:launcher = $launcher
  $script:service = $service
  $port = ([uri]$base).Port
  $bind = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object Port -eq $port
  Check (@($bind).Count -eq 1 -and $bind.Address.ToString() -eq '127.0.0.1') 'Expected loopback only'
  Log "PASS shortcut launch -> authenticated live instance $base PID $($launcher.Id)/$($service.Id)"
}
function CloseRoom {
  if(-not $running) { return }
  $quit = Start-Process -FilePath $entry -ArgumentList '--quit' -WindowStyle Hidden -PassThru -WorkingDirectory "$prog\app"
  Check ($quit.WaitForExit(40000) -and $quit.ExitCode -eq 0) 'Quit acknowledgement failed'
  Check ($launcher.WaitForExit(30000)) 'Launcher did not close'
  Check ($service.WaitForExit(3000)) 'Local server did not close'
  $script:running = $false
  Check (-not (Test-Path "$data\.lock")) 'Data lock left behind'
  Check (-not (Test-Path "$fixture\launcher-error.txt")) 'Launcher reported an error'
  Log 'PASS graceful shutdown via same tray stop path; Node exited and data lock released'
}
function CallApi([string]$Method,[string]$Path,$Body=$null) {
  $options = @{ Uri=$base+'api/'+$Path; Method=$Method; NoProxy=$true; WebSession=$session; MaximumRedirection=0; TimeoutSec=35 }
  if ($null -ne $Body) {
    $options.ContentType='application/json; charset=utf-8'
    $options.Body=[Text.Encoding]::UTF8.GetBytes(($Body|ConvertTo-Json -Depth 10 -Compress))
  }
  Invoke-RestMethod @options
}
function Snapshot {
  Check (Test-Path -LiteralPath "$data\app.db") 'Database was not created in the isolated data directory'
  $rows = @(Get-ChildItem -File -Recurse -Force -LiteralPath $data | Sort-Object FullName | ForEach-Object {
    $_.FullName.Substring($data.Length)+[char]9+(Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
  })
  Check ($rows.Count -gt 5 -and [bool]($rows -match '\\\.git\\')) 'No Git data to validate'
  $sum = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes(($rows -join [char]10))))
  Log "DATA SHA256 $sum ($($rows.Count) files including database, .git and settings)"
  return $sum
}
function ReadBack {
  $script:session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
  $me = CallApi 'POST' 'auth/login' $credentials
  Check ($me.user.role -eq 'admin') 'Unable to log in again'
  $books = CallApi 'GET' 'books'
  Check ($bookId -in @($books.books.id)) 'Book missing'
  $saved = CallApi 'GET' $chapterPath
  Check ($saved.chapter.status -eq 'done' -and $saved.chapter.text.Trim() -eq $bodyText) 'Completed chapter changed'
  $history = CallApi 'GET' "books/$bookId/archives"
  Check ($archive -in @($history.archives.hash)) 'Archive missing'
  Log "PASS login, original book, chapter text, done status and archive $archive"
}
$running = $false
$listener = $null
try {
  Log "Windows $([Environment]::OSVersion.VersionString); fixture=$fixture"
  Log 'Scope: NSIS /S /QYTEST; isolated shortcut/data; HKCU simulated by private INI, not written; no global PATH tools; actual machine, not offline VM.'
  foreach ($tool in 'node.exe','npm.cmd','git.exe') { Check (-not (Get-Command $tool -ErrorAction SilentlyContinue)) "Leaked developer tool: $tool" }
  foreach ($exe in @($baseline,$setup | Select-Object -Unique)) {
    $sum = (Get-FileHash -LiteralPath $exe).Hash
    Check ($sum -eq (([IO.File]::ReadAllText("$exe.sha256") -split '\s+')[0])) 'Installer hash mismatch'
    Log "PASS SHA256 $(Split-Path $exe -Leaf) $sum"
  }
  $meta = (Get-Item -LiteralPath $setup).VersionInfo
  Check ($meta.ProductVersion -ceq $productVersion -and $meta.FileVersion -ceq $Version) 'Installer product/build mismatch'
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,47831)
  try { $listener.Start() } catch { throw 'Default port already occupied. No connection made to its owner.' }
  if ($FreshOnly -and -not $BundleGit) {
    Check (!(Test-Path "$fixture\Profile") -and !(Test-Path $prog)) 'Fresh run did not start empty'
    InspectOnline
  }
  RunInstaller $baseline
  $v1 = Installed
  if ($FreshOnly) {
    Check ($v1 -eq $Version) 'Fresh installer version mismatch'
    VerifyGit
  }
  $hash1 = (Get-FileHash $entry).Hash
  OpenRoom
  Check (([uri]$base).Port -ne 47831) 'Port conflict was not handled'
  Check (-not $listener.Pending()) 'Unexpected connection to occupied port'
  Log 'PASS occupied port 47831: another port selected; no connection to unrelated listener'
  $oldNode = $service.Id
  $oldUrl = $base
  OpenRoom
  Check ($oldNode -eq $service.Id -and $base -eq $oldUrl) 'Duplicate instance'
  Log 'PASS second click reopens same process and port'
  $session = [Microsoft.PowerShell.Commands.WebRequestSession]::new()
  $rootPage = Invoke-WebRequest -Uri $base -NoProxy
  Check ($rootPage.StatusCode -eq 200 -and $rootPage.Content -match '/assets/') 'Prebuilt web UI missing'
  Check ((CallApi 'GET' 'health').ok) 'Health endpoint failed'
  $first = CallApi 'GET' 'auth/me'
  Check ($first.authEnabled -and !$first.hasAnyUser -and $first.registrationOpen) 'First registration gate'
  $credentials = @{username='qingye_local';password=([Guid]::NewGuid().ToString('N'))}
  $admin = CallApi 'POST' 'auth/register' $credentials
  Check ($admin.user.role -eq 'admin') 'First account is not admin'
  Check (!(CallApi 'GET' 'auth/me').registrationOpen) 'Subsequent registrations should be closed'
  Check (!(CallApi 'GET' 'ai/settings').settings.configured) 'Unexpected model already configured'
  Log 'PASS prebuilt UI, first administrator, registration then closed, no model configured'
  $book = CallApi 'POST' 'books' @{title='归航测试'; synopsis='航船进港'; skipAi=$true}
  $bookId = $book.book.id
  Check ([bool]$bookId) 'No book ID'
  $new = CallApi 'POST' "books/$bookId/chapters" @{title='潮汐';outline='归港';emotion='平静';characters=@()}
  $chapterId = $new.chapter.id
  Check ([bool]$chapterId) 'No chapter ID'
  $chapterPath = "books/$bookId/chapters/$chapterId"
  $current = CallApi 'GET' $chapterPath
  $bodyText = '雾散之后，灯塔向归航的船眨了一次眼。'
  $save = CallApi 'PUT' $chapterPath @{text=$bodyText; baseVersion=$current.chapter.version}
  Check ($save.chapter.text.Trim() -eq $bodyText) 'Chapter save failed'
  $finish = CallApi 'POST' "$chapterPath/finish" @{}
  $archive = $finish.archive
  Check ($finish.chapter.status -eq 'done' -and $archive -match '^[0-9a-f]{40}$') 'No finish archive'
  Log "PASS no-model book, chapter, saved text, finish -> Git $archive"
  RunInstaller $setup 43
  RunInstaller "$prog\Uninstall.exe" 43
  Check (Test-Path -LiteralPath $entry) 'In-use uninstall removed app'
  CloseRoom
  $listener.Stop(); $listener = $null
  OpenRoom
  Check (([uri]$base).Port -eq 47831) 'Normal port not used'
  ReadBack
  CloseRoom
  $before = Snapshot
  if ($Recovery) {
    $uninstallHash = (Get-FileHash -LiteralPath "$prog\Uninstall.exe").Hash
    $menuHash = (Get-FileHash -LiteralPath $lnk).Hash
    $simulation = "$fixture\registration.ini"
    # 0.1.0.2 skipped the registry branch entirely, so provide a synthetic prior version for rollback tests.
    if (!(Test-Path $simulation)) {
      [IO.File]::WriteAllText($simulation, "[installed]" + [Environment]::NewLine + "version=$v1" + [Environment]::NewLine, [Text.Encoding]::ASCII)
    }
    $previousRegistration = [IO.File]::ReadAllText($simulation)
    function CheckOld {
      Check ((Installed) -eq $v1 -and (Get-FileHash $entry).Hash -eq $hash1) 'Old application was not restored'
      Check ((Get-FileHash -LiteralPath "$prog\Uninstall.exe").Hash -eq $uninstallHash) 'Uninstaller was not restored'
      Check ((Get-FileHash -LiteralPath $lnk).Hash -eq $menuHash) 'Original shortcut was not preserved'
      Check ([IO.File]::ReadAllText($simulation) -ceq $previousRegistration) 'Simulated registration not restored'
      Check (!(Test-Path "$prog\.qy-update\pending") -and $before -eq (Snapshot)) 'Rollback changed data or left a pending marker'
      OpenRoom
      ReadBack
      CloseRoom
    }
    try {
      if (!$BundleGit) {
        foreach ($case in @(@('download-offline',60),@('download-bad-hash',62),@('download-unpack',63))) {
          $env:QINGYE_TEST_FAULT = $case[0]
          RunInstaller $setup $case[1]
          Check (!(Test-Path "$prog\.qy-update")) 'Failed download left staging files or a lease'
          CheckOld
          Log "PASS $($case[0]): old program, shortcut, uninstaller, registration, manuscript and Git archive intact"
          $before = Snapshot
        }
      }
      $env:QINGYE_TEST_FAULT = 'interrupt-between-renames'
      RunInstaller $setup 71
      Check (!(Test-Path $entry) -and (Test-Path "$prog\.qy-update\previous\Qingye.exe") -and
        (Test-Path "$prog\.qy-update\incoming\Qingye.exe") -and (Test-Path "$prog\.qy-update\pending")) 'Interruption not at the directory swap'
      Check ($before -eq (Snapshot)) 'Preflight touched data'
      Log 'PASS interrupted after moving old app and before activating new one; both versions preserved; profile unchanged'
      $env:QINGYE_TEST_FAULT = 'stop-after-recovery'
      RunInstaller $setup 72
      CheckOld
      Log 'PASS re-running actual installer recovered original shortcut, uninstaller, version, account, archive and chapter'
      $before = Snapshot
      $env:QINGYE_TEST_FAULT = 'fail-after-registration'
      RunInstaller $setup 49
      CheckOld
      Log 'PASS simulated registration failure AFTER shortcut/uninstaller switch rolled back the application and entry points'
      $before = Snapshot
    } finally { $env:QINGYE_TEST_FAULT = $null }
  }
  if ($FreshOnly) {
    $v2 = $v1
    Log "PASS fresh $v2 installation, manual writing, archive and restart with no previous account or workspace"
  } else {
    RunInstaller $setup
    $v2 = Installed
    Check ($v2 -eq $Version -and [version]$v2 -gt [version]$v1 -and $hash1 -ne (Get-FileHash $entry).Hash) 'Upgrade did not change application bytes'
    Check ($before -eq (Snapshot)) 'Upgrade changed a data file'
    VerifyGit
    Log "PASS actual upgrade $v1 -> $v2; executable bytes changed; all data untouched"
  }
  OpenRoom
  ReadBack
  $epub = "$fixture\归航.epub"
  Invoke-WebRequest -Uri ($base+"api/books/$bookId/export?format=epub") -WebSession $session -NoProxy -OutFile $epub
  $zip = [IO.Compression.ZipFile]::OpenRead($epub)
  try {
    $found = $false
    foreach($e in $zip.Entries) {
      if ($e.FullName -notmatch '\.x?html$|^mimetype$') { continue }
      $reader=[IO.StreamReader]::new($e.Open())
      try { $s=$reader.ReadToEnd() } finally { $reader.Dispose() }
      if ($e.FullName -eq 'mimetype') { Check ($s.Trim() -eq 'application/epub+zip') 'Invalid EPUB type' }
      if ($s.Contains($bodyText)) { $found = $true }
    }
    Check ($found -and $null -ne $zip.GetEntry('META-INF/container.xml') -and $null -ne $zip.GetEntry('mimetype')) 'EPUB content missing'
  } finally { $zip.Dispose() }
  Log "PASS EPUB opened and original Chinese chapter verified; SHA256 $((Get-FileHash $epub).Hash)"
  if ($Browser) { & "$PSScriptRoot\browser-check.ps1" -Fixture $fixture -Url $base; Log 'PASS isolated browser rendered the application' }
  CloseRoom
  $last = Snapshot
  Check ((Test-Path $floor) -and [IO.File]::ReadAllText($floor) -eq $v2) 'New launcher did not persist core version before launch'
  if ($Recovery) {
    $originalFloor = [IO.File]::ReadAllBytes($floor)
    try {
      [IO.File]::WriteAllText($floor, '9999.9999.9999.9999', [Text.Encoding]::ASCII)
      RunInstaller $setup 55
      $deny = Start-Process -FilePath $entry -WindowStyle Hidden -WorkingDirectory "$prog\app" -PassThru -Wait
      Check ($deny.ExitCode -ne 0 -and (Test-Path "$fixture\launcher-error.txt")) 'Older launcher did not reject incompatible version'
      Check ($last -eq (Snapshot)) 'Downgrade rejection changed data'
      Rename-Item -LiteralPath "$fixture\launcher-error.txt" -NewName "downgrade-denied.txt"
      Log "PASS newer-version marker blocked installer (55) and launcher ($($deny.ExitCode)) before DB access"
    } finally { [IO.File]::WriteAllBytes($floor,$originalFloor) }
  }
  if ($FreshOnly) { CheckInterruptedUninstall }
  RunInstaller "$prog\Uninstall.exe"
  $until = (Get-Date).AddSeconds(50)
  while (((Test-Path $lnk) -or (Test-Path "$prog\.qingye.lock")) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
  Check (!(Test-Path "$prog\.qingye.lock")) 'Uninstaller did not release the program lock'
  Check (!(Test-Path $lnk) -and !(Test-Path $entry) -and !(Test-Path "$prog\app\runtime\node.exe")) 'Uninstall left executable or shortcut'
  Check ($last -eq (Snapshot)) 'Uninstall changed a data file'
  Check ([IO.File]::ReadAllText($floor) -eq $v2) 'Uninstall lost the core compatibility guard'
  Check (!(Test-Path "$fixture\must-not-use")) 'Inherited override used'
  AssertGitRemoved
  Log 'PASS uninstall removed application and shortcut while preserving all manuscript and account files'
  if ($FreshOnly) {
    Check ([IO.File]::ReadAllText("$prog\.qy-update\incoming\unrelated.note") -eq 'preserve') 'Unrelated file altered'
    Log 'PASS inactive owned staging cleaned by uninstaller without deleting an unrelated file'
    CheckBlockedReinstall
    Log 'RESULT PASS'
    Copy-Item -LiteralPath $log -Destination "$delivery\Fresh.log" -Force
    Copy-Item -LiteralPath $epub -Destination "$delivery\Fresh.epub" -Force
    return
  }
  if ($Recovery) {
    # Old releases may leave unrelated hashed assets in .retained-*. Preserve them separately in this test only.
    if (Test-Path $prog) {
      Check ((Resolve-Path $prog).Path -eq "$fixture\Program" -and (Test-Path "$fixture\.qingye-sandbox")) 'Not the isolated application directory'
      Rename-Item -LiteralPath $prog -NewName 'Preserved-uninstall-remainders'
    }
    $originalFloor = [IO.File]::ReadAllBytes($floor)
    try {
      [IO.File]::WriteAllText($floor,'9999.9999.9999.9999',[Text.Encoding]::ASCII)
      RunInstaller $setup 55
      Check (!(Test-Path $prog)) 'Downgrade refusal left an unowned program directory'
      Log 'PASS post-uninstall downgrade denied without creating a program directory or orphan lock'
    } finally { [IO.File]::WriteAllBytes($floor,$originalFloor) }
  }
  RunInstaller $setup
  Check ((Installed) -eq $v2) 'Reinstalled release was not the expected version'
  Check ($last -eq (Snapshot)) 'Reinstall changed a data file before launch'
  OpenRoom
  ReadBack
  CloseRoom
  $afterReinstall = Snapshot
  RunInstaller "$prog\Uninstall.exe"
  $until = (Get-Date).AddSeconds(50)
  while ((Test-Path $lnk) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
  Check (!(Test-Path $lnk) -and !(Test-Path $entry) -and $afterReinstall -eq (Snapshot)) 'Reinstall cleanup mismatch'
  AssertGitRemoved
  Log 'PASS reinstall reloaded original account, manuscript and Git archive; final removal preserved data'
  Log 'RESULT PASS'
  Copy-Item -LiteralPath $log -Destination "$delivery\Acceptance.log" -Force
  Copy-Item -LiteralPath $epub -Destination "$delivery\Sample.epub" -Force
} catch {
  Log ("FAIL "+$_.Exception.Message+" [line "+$_.InvocationInfo.ScriptLineNumber+"]")
  throw
} finally {
  if($running) {CloseRoom}
  if($listener){$listener.Stop()}
}
