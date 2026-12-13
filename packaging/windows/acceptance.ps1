#requires -Version 7.2
# Integration test: actual Setup + .lnk + tray executable. No write to the real profile or uninstall key.
[CmdletBinding()] param([switch]$Browser,[switch]$Recovery)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$src = (Resolve-Path "$PSScriptRoot\..\..").Path
$root = Split-Path $src -Parent
$delivery = Join-Path $root delivery
$setup = Join-Path $delivery 'Qingye-Setup.exe'
$baseline = Join-Path $root 'work\Qingye-Baseline.exe'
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
  if ($Expected -eq 43 -and (Split-Path $Exe -Leaf) -eq 'Uninstall.exe') { $flags += "_?=$prog" }
  $p = Start-Process -FilePath $Exe -WorkingDirectory $fixture -ArgumentList $flags -WindowStyle Hidden -Wait -PassThru
  Check ($p.ExitCode -eq $Expected) "$(Split-Path $Exe -Leaf) exit=$($p.ExitCode), expected=$Expected"
  Log "PASS $(Split-Path $Exe -Leaf) /S /QYTEST exit=$($p.ExitCode)"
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
  foreach ($exe in $baseline,$setup) {
    $sum = (Get-FileHash -LiteralPath $exe).Hash
    Check ($sum -eq (([IO.File]::ReadAllText("$exe.sha256") -split '\s+')[0])) 'Installer hash mismatch'
    Log "PASS SHA256 $(Split-Path $exe -Leaf) $sum"
  }
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,47831)
  try { $listener.Start() } catch { throw 'Default port already occupied. No connection made to its owner.' }
  RunInstaller $baseline
  $v1 = Installed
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
    function CheckOld {
      Check ((Installed) -eq $v1 -and (Get-FileHash $entry).Hash -eq $hash1) 'Old application was not restored'
      Check ((Get-FileHash -LiteralPath "$prog\Uninstall.exe").Hash -eq $uninstallHash) 'Uninstaller was not restored'
      Check ((Get-FileHash -LiteralPath $lnk).Hash -eq $menuHash) 'Original shortcut was not preserved'
      Check ([IO.File]::ReadAllText($simulation).Contains("version=$v1")) 'Simulated registration not restored'
      Check (!(Test-Path "$prog\.qy-update\pending") -and $before -eq (Snapshot)) 'Rollback changed data or left a pending marker'
      OpenRoom
      ReadBack
      CloseRoom
    }
    try {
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
  RunInstaller $setup
  $v2 = Installed
  Check ([version]$v2 -gt [version]$v1 -and $hash1 -ne (Get-FileHash $entry).Hash) 'Upgrade did not change application bytes'
  Check ($before -eq (Snapshot)) 'Upgrade changed a data file'
  Log "PASS actual upgrade $v1 -> $v2; executable bytes changed; all data untouched"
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
  RunInstaller "$prog\Uninstall.exe"
  $until = (Get-Date).AddSeconds(50)
  while ((Test-Path $lnk) -and (Get-Date) -lt $until) { Start-Sleep -Milliseconds 200 }
  Check (!(Test-Path $lnk) -and !(Test-Path $entry) -and !(Test-Path "$prog\app\runtime\node.exe")) 'Uninstall left executable or shortcut'
  Check ($last -eq (Snapshot)) 'Uninstall changed a data file'
  Check ([IO.File]::ReadAllText($floor) -eq $v2) 'Uninstall lost the core compatibility guard'
  Check (!(Test-Path "$fixture\must-not-use")) 'Inherited override used'
  Log 'PASS uninstall removed application and shortcut while preserving all manuscript and account files'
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
