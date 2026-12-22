# Install the Quanta command on Windows (PowerShell 5.1 or newer).
#   irm https://github.com/real-kijmoshi/quanta/releases/latest/download/install.ps1 | iex
# Options (environment variables): QUANTA_VERSION, QUANTA_HOME, QUANTA_REPO, QUANTA_BASE_URL,
# QUANTA_NO_START=1 to install without starting.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repo = if ($env:QUANTA_REPO) { $env:QUANTA_REPO } else { 'real-kijmoshi/quanta' }
$home_ = if ($env:QUANTA_HOME) { $env:QUANTA_HOME } else { Join-Path $env:USERPROFILE '.quanta' }
$version = if ($env:QUANTA_VERSION) { $env:QUANTA_VERSION } else { 'latest' }

function Fail($message) { Write-Host "error: $message" -ForegroundColor Red; throw $message }
function Fetch($address, $path) {
  if ($address -match '^https?://') { Invoke-WebRequest -UseBasicParsing -Uri $address -OutFile $path }
  elseif ($address -match '^file://') { Copy-Item -LiteralPath ([Uri]$address).LocalPath -Destination $path }
  else { Copy-Item -LiteralPath $address -Destination $path }
}

$target = 'x86_64-pc-windows-msvc'
$name = "quanta-$target.zip"
$base = if ($env:QUANTA_BASE_URL) { ($env:QUANTA_BASE_URL).TrimEnd('/') } # testing: a URL or directory holding the release files
        elseif ($version -eq 'latest') { "https://github.com/$repo/releases/latest/download" }
        else { "https://github.com/$repo/releases/download/v$($version.TrimStart('v'))" }

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("quanta-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Write-Host "Downloading Quanta ($version)..."
  Fetch "$base/$name" (Join-Path $tmp $name)
  Fetch "$base/SHA256SUMS.txt" (Join-Path $tmp 'SHA256SUMS.txt')

  $line = Get-Content (Join-Path $tmp 'SHA256SUMS.txt') | Where-Object { $_ -match "[ *]$([regex]::Escape($name))$" } | Select-Object -First 1
  $expected = if ($line) { ($line -split '\s+')[0].ToLower() } else { '' }
  $actual = (Get-FileHash (Join-Path $tmp $name) -Algorithm SHA256).Hash.ToLower()
  if (-not $expected -or $expected -ne $actual) { Fail 'checksum mismatch; refusing to install.' }

  $unpack = Join-Path $tmp 'unpack'
  Expand-Archive -LiteralPath (Join-Path $tmp $name) -DestinationPath $unpack -Force
  $program = Join-Path $unpack 'quanta.exe'
  if (-not (Test-Path -LiteralPath $program)) { Fail 'the download did not contain the quanta program.' }

  $bin = Join-Path $home_ 'bin'
  New-Item -ItemType Directory -Path $bin -Force | Out-Null
  $exe = Join-Path $bin 'quanta.exe'
  $next = "$exe.new"

  # Windows does not let go of the files of a running program, so stop it first and start it
  # again below with the same port, mode and data folder.
  $again = @()
  $runFile = Join-Path $home_ 'run.json'
  if (Test-Path -LiteralPath $runFile) {
    $run = $null
    try { $run = Get-Content -LiteralPath $runFile -Raw | ConvertFrom-Json } catch { }
    if ($run -and $run.pid -and (Get-Process -Id $run.pid -ErrorAction SilentlyContinue)) {
      $env:QUANTA_HOME = $home_
      & $program stop
      if ($LASTEXITCODE -ne 0) { Fail 'Quanta is running and could not be stopped. Stop it, then install again.' }
      if ($run.mode) { $again += "--$($run.mode)" }
      if ($run.port) { $again += @('--port', "$($run.port)") }
      if ($run.data) { $again += @('--data', "$($run.data)") }
    }
  }

  Copy-Item -LiteralPath $program -Destination $next -Force
  if (Test-Path -LiteralPath $exe) {
    # A copy still open in some terminal can be renamed, but not replaced.
    Remove-Item -LiteralPath "$exe.old" -Force -ErrorAction SilentlyContinue
    Move-Item -LiteralPath $exe -Destination "$exe.old" -Force
  }
  Move-Item -LiteralPath $next -Destination $exe -Force
  Remove-Item -LiteralPath "$exe.old" -Force -ErrorAction SilentlyContinue

  # Upgrade from a Node install (0.14 and older): remove only its app folder and launcher shim.
  $upgrade = $false
  $mark = 'Quanta is a single program now' # in the small file left behind below
  foreach ($old in @('app', 'app.new', 'app.old')) {
    $folder = Join-Path $home_ $old
    $launcher = Join-Path $folder 'bin\quanta.mjs'
    if ((Test-Path -LiteralPath $launcher) -and -not (Select-String -LiteralPath $launcher -SimpleMatch $mark -Quiet)) {
      $upgrade = $true
      Remove-Item -LiteralPath $folder -Recurse -Force
    }
  }
  if ($upgrade) {
    # `quanta update` in the old version still checks and starts this file after the install.
    $bridge = Join-Path $home_ 'app\bin'
    New-Item -ItemType Directory -Path $bridge -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $bridge 'quanta.mjs') -Encoding ASCII -Value @'
// Quanta is a single program now. This only passes commands from the old version on to it.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
const program = fileURLToPath(new URL("../../bin/quanta.exe", import.meta.url));
spawn(program, process.argv.slice(2), { stdio: "inherit", windowsHide: true })
  .on("error", error => { console.error(`quanta: ${error.message}`); process.exit(1); })
  .on("exit", code => process.exit(code ?? 1));
'@
  }
  $shim = Join-Path $bin 'quanta.cmd'
  if (Test-Path -LiteralPath $shim) {
    $text = (Get-Content -LiteralPath $shim -Raw)
    if ($text -match 'app\\bin\\quanta\.mjs') { Remove-Item -LiteralPath $shim -Force }
  }

  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = @($userPath -split ';' | Where-Object { $_.Trim() -ne '' })
  $already = @($entries | Where-Object { $_.Trim().TrimEnd('\') -ieq $bin.TrimEnd('\') })
  if ($already.Count -eq 0) {
    $nextPath = if ($entries.Count -gt 0) { ($entries -join ';') + ';' + $bin } else { $bin }
    [Environment]::SetEnvironmentVariable('Path', $nextPath, 'User')
    Write-Host "Added $bin to your PATH. Open a new terminal to use it."
  }

  $programs = [Environment]::GetFolderPath('Programs')
  if (-not $programs) { $programs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs' }
  New-Item -ItemType Directory -Path $programs -Force | Out-Null
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut((Join-Path $programs 'Quanta.lnk'))
  $shortcut.TargetPath = $exe
  $shortcut.Arguments = '--no-ui'
  $shortcut.WorkingDirectory = $home_
  $shortcut.Description = 'Quanta whiteboard'
  $shortcut.Save()

  Write-Host ''
  Write-Host "Installed Quanta $(& $exe --version) to $exe"
  Write-Host "Your boards live in $home_\data and are kept when you update."
  # The old `quanta update` sets both variables and starts the workspace itself, in the mode it had.
  $updater = $upgrade -and $env:QUANTA_VERSION -and $env:QUANTA_HOME
  if ($env:QUANTA_NO_START -ne '1' -and -not $updater) { & $exe --no-ui @again }
  Write-Host 'Start it any time with: quanta'
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
