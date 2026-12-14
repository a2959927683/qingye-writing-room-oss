# Run with a fresh 64-bit Windows PowerShell 5.1 or PowerShell 7 process.
[CmdletBinding()]
param(
  [ValidatePattern('^\d{1,4}\.\d{1,4}\.\d{1,4}\.\d{1,4}$')][string]$Version = '0.1.2.1',
  [switch]$BuildPair,
  [string]$LegacyBaseline,
  [switch]$BundleGit,
  [switch]$Offline
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not [Environment]::Is64BitProcess -or [Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'Windows x64 required.' }
$src = (Resolve-Path "$PSScriptRoot\..\..").Path
$root = Split-Path $src -Parent
$productVersion = (Get-Content -Raw -Encoding UTF8 -LiteralPath "$src\package.json" | ConvertFrom-Json).version
if ($productVersion -cnotmatch '^\d{1,4}\.\d{1,4}\.\d{1,4}$') { throw 'Expected a three-part product version.' }
$downloads = Join-Path $root downloads
$work = Join-Path $root work
$out = Join-Path $root delivery
foreach ($path in @($downloads, $work, $out)) { [IO.Directory]::CreateDirectory($path) | Out-Null }
$lock = Get-Content -Encoding UTF8 -Raw -LiteralPath "$PSScriptRoot\sources.lock.json" | ConvertFrom-Json
$build = Join-Path $work ('b-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
$app = Join-Path $build app
[IO.Directory]::CreateDirectory($app) | Out-Null
Write-Host "Build directory: $build"
function Invoke-Tool([string]$Program, [string[]]$Arguments) {
  & $Program @Arguments
  if ($LASTEXITCODE) { throw "$Program failed ($LASTEXITCODE)" }
}
function Get-Checked($Item) {
  $file = Join-Path $downloads $Item.f
  if (-not (Test-Path -LiteralPath $file)) {
    if ($Offline) { throw "Missing offline file: $file" }
    if (-not $Item.url.StartsWith('https://')) { throw 'Non-HTTPS download.' }
    Invoke-WebRequest -UseBasicParsing -Uri $Item.url -OutFile $file -TimeoutSec 300 -MaximumRedirection 8
  }
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Item.hash) { throw "Checksum mismatch: $file" }
  if ($Item.bytes -and (Get-Item -LiteralPath $file).Length -ne $Item.bytes) { throw "Length mismatch: $file" }
  Write-Host "Verified SHA256 $($Item.hash) $($Item.f)"
  return $file
}
# Generate the cleanup inventory from the same verified ZIP for both channels. Never put it under app in online mode.
$gitRoot = if ($BundleGit) { "$app\runtime\git" } else { "$build\git-cleanup-inventory" }
foreach ($x in @($lock.node,$lock.nsis,$lock.git)) {
  $zip = Get-Checked $x
  $dst = if ($x.f -eq $lock.git.f) { $gitRoot } else { $build }
  [IO.Directory]::CreateDirectory($dst) | Out-Null
  Invoke-Tool "$env:SystemRoot\System32\tar.exe" @('-xf',$zip,'-C',$dst)
}
$nodeDir = Join-Path $build ([IO.Path]::GetFileNameWithoutExtension($lock.node.f))
$node = Join-Path $nodeDir 'node.exe'
$nsis = Join-Path $build ([IO.Path]::GetFileNameWithoutExtension($lock.nsis.f))
$csc = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$env:TEMP = $env:TMP = $build
$env:PATH = "$nodeDir;$env:SystemRoot\System32;$env:SystemRoot"
$env:npm_config_cache = "$work\npm-cache"
$env:npm_config_userconfig = "$build\empty-user.npmrc"
$env:npm_config_globalconfig = "$build\empty-global.npmrc"
$env:npm_config_registry = 'https://registry.npmjs.org'
$env:npm_config_update_notifier = 'false'
$env:NODE_OPTIONS = $null
$env:NODE_PATH = $null
$env:NODE_ENV = $null
$env:ESBUILD_BINARY_PATH = $null
$env:npm_config_omit = $null
Set-Location -LiteralPath $src
Invoke-Tool $node @("$PSScriptRoot\check-lock.mjs")
Invoke-Tool $node @('--version')
Invoke-Tool "$gitRoot\cmd\git.exe" @('--version')
$npm = @("$nodeDir\node_modules\npm\bin\npm-cli.js",'ci','--ignore-scripts','--no-audit','--no-fund','--include=dev','--prefer-offline')
if ($Offline) { $npm += '--offline' }
Invoke-Tool $node $npm
Invoke-Tool $node @('node_modules\typescript\bin\tsc','-p','tsconfig.json','--noEmit')
Invoke-Tool $node @('node_modules\typescript\bin\tsc','-p','server\tsconfig.json','--noEmit','false','--outDir',$app,'--rewriteRelativeImportExtensions','true')
Invoke-Tool $node @('node_modules\vite\bin\vite.js','build','--logLevel','warn')
$channel = if ($BundleGit) { 'local' } else { 'online' }
Invoke-Tool $node @("$PSScriptRoot\stage.mjs",$build,$nodeDir,$nsis,$channel)
& "$PSScriptRoot\icon.ps1" -Target "$build\qingye.ico"
if (-not $BundleGit) {
  $git = $lock.git
  if ($git.url -cnotmatch '^https://github\.com/git-for-windows/git/releases/download/v[\d.]+windows\.\d+/MinGit-[\d.]+-64-bit\.zip$' -or
      $git.hash -cnotmatch '^[a-f0-9]{64}$') { throw 'Unexpected MinGit lock format' }
  $gitSpec = @"
internal static class GitSpec {
  internal const string Url = "$($git.url)", Sha256 = "$($git.hash)";
  internal const int Bytes = $([int]$git.bytes), Entries = $([int]$git.entries), UnpackedBytes = $([int]$git.unpackedBytes);
}
"@
  [IO.File]::WriteAllText("$build\GitSpec.cs",$gitSpec)
  Invoke-Tool $csc @('/nologo','/optimize+','/target:winexe','/platform:x64','/codepage:65001',
    '/reference:System.dll','/reference:System.Core.dll','/reference:System.IO.Compression.dll',
    "/win32manifest:$PSScriptRoot\app.manifest","/out:$build\GitDownload.exe",
    "$PSScriptRoot\GitDownload.cs","$build\GitSpec.cs")
}
function New-Installer([string]$Release,[string]$Destination) {
  if ($Release.Split('.').Count -ne 4) { throw 'Expected a numeric four-part release.' }
  $versionSrc = '[assembly: System.Reflection.AssemblyInformationalVersion("' + $productVersion + '")]' + [Environment]::NewLine +
    '[assembly: System.Reflection.AssemblyFileVersion("' + $Release + '")]' + [Environment]::NewLine +
    '[assembly: System.Reflection.AssemblyVersion("' + $Release + '")]'
  [IO.File]::WriteAllText("$build\version.cs",$versionSrc)
  [IO.File]::WriteAllText("$app\.qingye-payload",$Release)
  Invoke-Tool $csc @('/nologo','/optimize+','/target:winexe','/platform:x64','/codepage:65001',
    '/reference:System.dll','/reference:System.Drawing.dll','/reference:System.Windows.Forms.dll',
    "/win32manifest:$PSScriptRoot\app.manifest","/win32icon:$build\qingye.ico","/out:$app\Qingye.exe",
    "$PSScriptRoot\Launcher.cs","$build\version.cs")
  $defines = @('/V2','/INPUTCHARSET','UTF8',"/DVERSION=$Release","/DAPP_VERSION=$productVersion","/DOUTPUT=$Destination",
    "/DICONFILE=$build\qingye.ico","/DPAYLOAD=$app","/DCLEANUP=$build\remove-files.nsh")
  if (-not $BundleGit) {
    if (Test-Path -LiteralPath "$app\runtime\git") { throw 'Online package would include Git' }
    $defines += "/DONLINE_HELPER=$build\GitDownload.exe"
  }
  Invoke-Tool "$nsis\makensis.exe" ($defines + "$PSScriptRoot\Setup.nsi")
  $sha = (Get-FileHash -LiteralPath $Destination -Algorithm SHA256).Hash.ToLowerInvariant()
  [IO.File]::WriteAllText("$Destination.sha256","$sha  $(Split-Path $Destination -Leaf)" + [Environment]::NewLine)
  Write-Host "$Release SHA256 $sha $Destination"
}
if ($LegacyBaseline) {
  if ($BuildPair) { throw 'Choose -LegacyBaseline or -BuildPair, not both.' }
  $legacySha = '8370ca495250035346743ff9a3c9ced9a6fcb46eb78dc99c94b15526b6178c43'
  if ((Get-FileHash -LiteralPath $LegacyBaseline -Algorithm SHA256).Hash -ne $legacySha) { throw 'Not the verified 0.1.0.2 baseline.' }
  $baseline = Join-Path $work 'Qingye-Baseline.exe'
  if ((Resolve-Path -LiteralPath $LegacyBaseline).Path -ne $baseline) {
    Copy-Item -LiteralPath $LegacyBaseline -Destination $baseline -Force
  }
  [IO.File]::WriteAllText("$baseline.sha256","$legacySha  Qingye-Baseline.exe" + [Environment]::NewLine)
  Write-Host "Verified real 0.1.0.2 baseline SHA256 $legacySha"
} elseif ($BuildPair) {
  if ([version]$Version -le [version]'0.1.0.2') { throw 'BuildPair needs a release newer than 0.1.0.2' }
  New-Installer '0.1.0.2' "$work\Qingye-Baseline.exe"
}
$suffix = if ($BundleGit) { '-local' } else { '' }
New-Installer $Version "$out\Qingye-Setup-$Version-x64$suffix.exe"
Copy-Item -LiteralPath "$PSScriptRoot\Usage-zh.txt" -Destination "$out\Usage-zh.txt" -Force
Copy-Item -LiteralPath "$app\notices\SOURCES.md" -Destination "$out\SOURCES.md" -Force
Copy-Item -LiteralPath "$app\notices\packages.json" -Destination "$out\packages.json" -Force
