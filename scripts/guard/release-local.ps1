#requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^\d+$')][string]$RunId)

$ErrorActionPreference = 'Stop'
$source = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$project = Split-Path -Parent $source
$build = Join-Path $project ('builds\run-' + $RunId + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
New-Item -ItemType Directory -Path $build | Out-Null
Push-Location -LiteralPath $source
try {
    $version = & node.exe scripts/guard/release-local.cjs download $RunId $build
    if ($LASTEXITCODE) { throw 'Build verification failed before signing' }
    & "$PSScriptRoot\sign-local.ps1" -ProjectDir $project -BuildDir $build -AppVersion $version
    & node.exe scripts/guard/release-local.cjs publish $RunId $build
    if ($LASTEXITCODE) { throw 'Local verification or GitHub publication failed; inspect the draft and logs' }
    Write-Output "Published files: $build\signed"
} finally {
    Pop-Location
}
