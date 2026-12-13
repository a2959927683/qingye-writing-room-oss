#requires -Version 7.2
[CmdletBinding()]param([Parameter(Mandatory)][string]$Fixture,[Parameter(Mandatory)][string]$Url)
$ErrorActionPreference='Stop'
if($Url -notmatch '^http://127\.0\.0\.1:\d{1,5}/$' -or !(Test-Path -LiteralPath "$Fixture\.qingye-sandbox")){throw 'Invalid test target'}
$chrome="$env:ProgramFiles\Google\Chrome\Application\chrome.exe"
if(!(Test-Path $chrome)) { $chrome=Join-Path ([Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)) 'Microsoft\Edge\Application\msedge.exe' }
if(!(Test-Path $chrome)){ throw 'Use a machine with Chrome or Edge for this optional check' }
$profile="$Fixture\Browser"
if(Test-Path $profile){throw 'Isolated browser profile already exists'}
$flags=@('--headless=new','--disable-sync','--disable-extensions','--disable-background-networking','--disable-component-update','--no-first-run','--no-default-browser-check',
    ('--user-data-dir="' + $profile + '"'),'--dump-dom','--virtual-time-budget=7000','--window-size=1280,900',$Url)
$p=Start-Process -FilePath $chrome -ArgumentList $flags -WindowStyle Hidden -WorkingDirectory $Fixture -PassThru -RedirectStandardOutput "$Fixture\login.html" -RedirectStandardError "$Fixture\browser.log"
if(!$p.WaitForExit(50000)){throw 'Isolated browser did not finish'}
$p.WaitForExit()
$until = (Get-Date).AddSeconds(12)
$dom = ''
do {
  try { $dom = [IO.File]::ReadAllText("$Fixture\login.html") } catch [IO.IOException] {}
  if ($dom.Contains('</html>')) { break }
  Start-Sleep -Milliseconds 150
} while ((Get-Date) -lt $until)
if ($p.ExitCode -ne 0 -or $dom -notmatch 'type="password"' -or $dom -notmatch '<button' -or $dom -notmatch '登录') {throw 'Browser did not render the expected sign-in form'}
