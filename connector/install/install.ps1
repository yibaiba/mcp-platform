param(
    [Parameter(Mandatory = $true)][string]$Server,
    [switch]$InstallOnly
)
$ErrorActionPreference = 'Stop'
$Server = $Server.TrimEnd('/')
$origin = [Uri]$Server
if (-not $origin.IsAbsoluteUri -or $origin.UserInfo -or $origin.Query -or $origin.Fragment -or $origin.AbsolutePath -ne '/') {
    throw 'Server must be an origin URL.'
}
function Test-LocalOrPrivateHost([Uri]$uri) {
    if ($uri.IsLoopback) { return $true }
    $h = $uri.DnsSafeHost
    if ($h -match '\.local$') { return $true }
    $ip = $null
    if ([System.Net.IPAddress]::TryParse($h, [ref]$ip)) {
        $bytes = $ip.GetAddressBytes()
        if ($bytes.Length -eq 4) {
            if ($bytes[0] -eq 10) { return $true }
            if ($bytes[0] -eq 127) { return $true }
            if ($bytes[0] -eq 192 -and $bytes[1] -eq 168) { return $true }
            if ($bytes[0] -eq 169 -and $bytes[1] -eq 254) { return $true }
            if ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) { return $true }
        } elseif ($bytes.Length -eq 16) {
            if (($bytes[0] -band 0xfe) -eq 0xfc) { return $true }
            if ($bytes[0] -eq 0xfe -and ($bytes[1] -band 0xc0) -eq 0x80) { return $true }
        }
    }
    return $false
}
if ($origin.Scheme -ne 'https' -and -not ($origin.Scheme -eq 'http' -and (Test-LocalOrPrivateHost $origin))) {
    throw 'Public remote platforms require HTTPS; HTTP is allowed only for loopback or private LAN hosts.'
}
if ($env:OS -ne 'Windows_NT') { throw 'This installer requires Windows. macOS and Linux use install.sh.' }
$architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
switch ($architecture) {
    'X64' { $targetArch = 'amd64' }
    'Arm64' { $targetArch = 'arm64' }
    default { throw "Unsupported architecture: $architecture. The connector requires x64 or ARM64." }
}
$filename = "connector-windows-$targetArch.exe"
$installDir = $env:MCP_PLATFORM_CONNECTOR_HOME
if (-not $installDir) {
    $installDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'MCPPlatform\Connector'
}
New-Item -ItemType Directory -Path $installDir -Force | Out-Null
$temporary = Join-Path $installDir ('.install.' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temporary | Out-Null
$destination = Join-Path $installDir 'connector.exe'
try {
    Invoke-WebRequest -UseBasicParsing -Uri "$Server/api/v1/connector/downloads/SHA256SUMS" -OutFile (Join-Path $temporary 'SHA256SUMS')
    Invoke-WebRequest -UseBasicParsing -Uri "$Server/api/v1/connector/downloads/$filename" -OutFile (Join-Path $temporary $filename)
    $pattern = '^[0-9a-fA-F]{64}  ' + [Regex]::Escape($filename) + '$'
    $entries = @(Get-Content (Join-Path $temporary 'SHA256SUMS') | Where-Object { $_ -match $pattern })
    if ($entries.Count -ne 1) { throw 'Missing or duplicate SHA256SUMS entry.' }
    $expected = $entries[0].Substring(0, 64)
    $actual = (Get-FileHash -Algorithm SHA256 -Path (Join-Path $temporary $filename)).Hash
    if ($actual -ne $expected) { throw 'Connector checksum mismatch; nothing was installed.' }
    Move-Item -Path (Join-Path $temporary $filename) -Destination $destination -Force
} finally {
    Remove-Item -LiteralPath $temporary -Recurse -Force
}
Write-Host "Connector installed: $destination"
if ($InstallOnly) { return }
Write-Host "Connecting to $Server. Paste the pairing code when prompted."
& $destination connect --server $Server --config (Join-Path $installDir 'connector.json') --data-dir (Join-Path $installDir 'local')
if ($LASTEXITCODE -ne 0) { throw "Connector exited with status $LASTEXITCODE." }
