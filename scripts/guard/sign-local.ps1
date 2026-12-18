#requires -Version 7.0
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$ProjectDir,
    [Parameter(Mandatory)][string]$BuildDir,
    [Parameter(Mandatory)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$AppVersion
)
$ErrorActionPreference = 'Stop'
$tool = Join-Path $BuildDir 'signer\node_modules\@tauri-apps'
# Extract fresh, pinned official Tauri packages. No candidate npm scripts run with the key.
function Get-VerifiedPackage([string]$Name, [string]$Digest) {
    $hash = [Convert]::ToHexString([Convert]::FromBase64String($Digest)).ToLowerInvariant()
    $cache = Join-Path $ProjectDir ('cache\npm\_cacache\content-v2\sha512\' + $hash.Substring(0,2) + '\' + $hash.Substring(2,2) + '\' + $hash.Substring(4))
    $dest = Join-Path $tool $Name
    New-Item -ItemType Directory -Path $dest -Force | Out-Null
    $package = Join-Path $tool "$Name.tgz"
    if (Test-Path -LiteralPath $cache -PathType Leaf) {
        Copy-Item -LiteralPath $cache -Destination $package
    } else {
        Invoke-WebRequest -Uri "https://registry.npmjs.org/@tauri-apps/$Name/-/$Name-2.12.6.tgz" -OutFile $package
    }
    if ((Get-FileHash -LiteralPath $package -Algorithm SHA512).Hash -ne $hash) { throw "Unexpected Tauri package: $Name" }
    & tar.exe -xf $package -C $dest --strip-components=1
    if ($LASTEXITCODE) { throw "Cannot unpack $Name" }
}
Get-VerifiedPackage 'cli' '/cOeQgqq8PBDPODOjjT0YHs4qxKCHcQMWMiBm4rLM3JNr9mZE+PHNKOK4zAkhIUtYMNL/0fweW48VNvzD1AbqA=='
Get-VerifiedPackage 'cli-win32-x64-msvc' 'ion7Chbj21ROxMRpjQ7G8rz5sIOaI7IoBQum1oq5sl1V5zGWyc/oYnCrQhVqO2TxK/lBDWxt648BzLi02SY3Xg=='
$keyDir = Join-Path $ProjectDir 'backups\signing'
$keyFile = Join-Path $keyDir 'guard.key'
$installer = Join-Path $BuildDir "signed\Cockpit-Guard_${AppVersion}_x64-setup.exe"
if (!(Test-Path -LiteralPath $installer -PathType Leaf) -or !(Test-Path -LiteralPath $keyFile -PathType Leaf)) {
    throw 'Missing local key or setup package'
}
$process = [Diagnostics.ProcessStartInfo]::new()
$process.FileName = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$process.UseShellExecute = $false
$process.WorkingDirectory = $BuildDir
$process.RedirectStandardOutput = $true
$process.RedirectStandardError = $true
foreach ($item in @((Join-Path $tool 'cli\tauri.js'), 'signer', 'sign', '--app-version', $AppVersion, $installer)) {
    $process.ArgumentList.Add($item)
}
$process.Environment.Clear()
$process.Environment['SystemRoot'] = $env:SystemRoot
$process.Environment['TEMP'] = $BuildDir
$process.Environment['TMP'] = $BuildDir
$process.Environment['TAURI_SIGNING_PRIVATE_KEY_PATH'] = $keyFile
$pass = ConvertTo-SecureString -String ([IO.File]::ReadAllText((Join-Path $keyDir 'password.dpapi')).Trim())
try {
    $process.Environment['TAURI_SIGNING_PRIVATE_KEY_PASSWORD'] = [Net.NetworkCredential]::new('', $pass).Password
    $child = [Diagnostics.Process]::Start($process)
    $stdout = $child.StandardOutput.ReadToEndAsync()
    $stderr = $child.StandardError.ReadToEndAsync()
    $child.WaitForExit()
    if ($child.ExitCode -ne 0 -or !(Test-Path -LiteralPath "$installer.sig")) { throw 'Local Tauri signature failed' }
} finally {
    $process.Environment.Clear()
    $pass.Dispose()
    if ($child) { $child.Dispose() }
}
