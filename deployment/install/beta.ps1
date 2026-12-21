$ErrorActionPreference = 'Stop'
$version = '1.0.0-beta.4'
$base = "https://github.com/real-kijmoshi/quanta/releases/download/$version"
$bin = Join-Path $env:LOCALAPPDATA 'Quanta\bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
$temp = Join-Path $bin ("quanta-" + [guid]::NewGuid() + ".exe")
try {
    $sums = (Invoke-RestMethod "$base/SHA256SUMS") -split "`n"
    $entry = $sums | Where-Object { $_ -match '^[a-f0-9]{64}  quanta\.exe\s*$' }
    if (@($entry).Count -ne 1) { throw 'Missing Windows checksum' }
    Invoke-WebRequest -UseBasicParsing "$base/quanta.exe" -OutFile $temp
    if ((Get-FileHash $temp -Algorithm SHA256).Hash -ne $entry.Substring(0,64)) { throw 'Checksum mismatch' }
    if ((& $temp --version) -ne $version) { throw 'Version mismatch' }
    Move-Item -Force $temp (Join-Path $bin 'quanta.exe')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if (($userPath -split ';') -notcontains $bin) {
        [Environment]::SetEnvironmentVariable('Path', "$bin;$userPath", 'User')
    }
    $env:Path = "$bin;$env:Path"
    Write-Output "Quanta $version installed. Run quanta to start."
} finally {
    if (Test-Path $temp) { Remove-Item -LiteralPath $temp }
}
