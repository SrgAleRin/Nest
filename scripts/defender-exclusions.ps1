#Requires -Version 5.1
<#
.SYNOPSIS
    Add (or remove) Windows Defender exclusions for Nest and everything it writes.

.DESCRIPTION
    Nest ships as a per-user NSIS installer (see apps/desktop/electron-builder.yml:
    perMachine: false), so it usually lands under %LOCALAPPDATA%\Programs\Nest, but
    the installer lets the user pick any directory (often somewhere in %USERPROFILE%).

    This script:
      * locates the install directory via the Uninstall registry keys, with fallbacks;
      * excludes the app directory (Nest.exe, resources, unpacked node-pty / @parcel/watcher);
      * excludes the userData directory (%APPDATA%\Nest - nest.db, profiles, extensions)
        and %LOCALAPPDATA%\Nest;
      * excludes the Nest.exe process;
      * optionally excludes extra paths you pass in -ExtraPaths (e.g. a worktrees root).

    Excluding these keeps Defender from scanning the PTY watchers, SQLite WAL files and
    the many small node-pty I/O operations, which is the usual source of slow terminals.

.PARAMETER ExtraPaths
    Additional folders to exclude, e.g. a custom worktrees root.

.PARAMETER Remove
    Remove the exclusions instead of adding them.

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\defender-exclusions.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\defender-exclusions.ps1 -ExtraPaths 'D:\worktrees'

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File scripts\defender-exclusions.ps1 -Remove
#>
[CmdletBinding()]
param(
    [string[]] $ExtraPaths = @(),
    [switch] $Remove
)

$ErrorActionPreference = 'Stop'

# --- Require elevation ------------------------------------------------------
# Add-MpPreference fails without administrator rights; relaunch elevated.
$isAdmin = ([Security.Principal.WindowsPrincipal] `
        [Security.Principal.WindowsIdentity]::GetCurrent()
).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if (-not $isAdmin) {
    Write-Host 'Nest Defender exclusions need administrator rights - relaunching elevated...' -ForegroundColor Yellow
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    if ($Remove) { $argList += '-Remove' }
    if ($ExtraPaths.Count -gt 0) {
        $argList += '-ExtraPaths'
        $argList += ($ExtraPaths | ForEach-Object { "`"$_`"" })
    }
    Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs
    return
}

if (-not (Get-Command Add-MpPreference -ErrorAction SilentlyContinue)) {
    throw 'Windows Defender cmdlets were not found. This script needs Microsoft Defender Antivirus.'
}

# --- Locate the Nest install directory --------------------------------------
function Get-NestInstallDirs {
    $results = New-Object System.Collections.Generic.List[string]

    $uninstallRoots = @(
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($root in $uninstallRoots) {
        Get-ItemProperty $root -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -eq 'Nest' } |
            ForEach-Object {
                $loc = $_.InstallLocation
                # electron-builder often leaves InstallLocation empty; derive it from
                # DisplayIcon ("<dir>\Nest.exe,0") or UninstallString ("<dir>\Uninstall Nest.exe").
                if (-not $loc -and $_.DisplayIcon) {
                    $loc = Split-Path -Parent (($_.DisplayIcon -split ',')[0].Trim('"'))
                }
                if (-not $loc -and $_.UninstallString) {
                    $uninstallExe = ($_.UninstallString -replace '^\s*"([^"]+)".*$', '$1').Trim('"')
                    $loc = Split-Path -Parent $uninstallExe
                }
                if ($loc) { $results.Add($loc.TrimEnd('\')) }
            }
    }

    # Fallbacks in case the registry entry is missing.
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Nest')
        (Join-Path $env:ProgramFiles 'Nest')
        (Join-Path ${env:ProgramFiles(x86)} 'Nest')
        (Join-Path $env:USERPROFILE 'Nest')
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { $results.Add($c) }
    }

    $results | Where-Object { $_ } | Sort-Object -Unique
}

$installDirs = @(Get-NestInstallDirs)
if ($installDirs.Count -eq 0) {
    Write-Host 'Could not find a Nest installation. Pass the install folder in -ExtraPaths.' -ForegroundColor Yellow
}

# --- Build the exclusion lists ---------------------------------------------
$pathExclusions = New-Object System.Collections.Generic.List[string]
$installDirs | ForEach-Object { $pathExclusions.Add($_) }

# userData: %APPDATA%\Nest holds nest.db, profiles, extensions and hooks.
$dataDirs = @(
    (Join-Path $env:APPDATA 'Nest')
)
$dataDirs | ForEach-Object { $pathExclusions.Add($_) }

$ExtraPaths | Where-Object { $_ } | ForEach-Object {
    $pathExclusions.Add(($_ -replace '/', '\').TrimEnd('\'))
}

$pathExclusions = $pathExclusions | Sort-Object -Unique
$processExclusions = @('Nest.exe')

# --- Apply -----------------------------------------------------------------
$pref = Get-MpPreference
$currentPaths = @($pref.ExclusionPath)
$currentProcs = @($pref.ExclusionProcess)

if ($Remove) {
    Write-Host 'Removing Nest Defender exclusions...' -ForegroundColor Cyan
    foreach ($p in $pathExclusions) {
        if ($currentPaths -contains $p) {
            Remove-MpPreference -ExclusionPath $p -ErrorAction SilentlyContinue
            Write-Host "  removed folder: $p"
        }
    }
    foreach ($proc in $processExclusions) {
        if ($currentProcs -contains $proc) {
            Remove-MpPreference -ExclusionProcess $proc -ErrorAction SilentlyContinue
            Write-Host "  removed process: $proc"
        }
    }
}
else {
    Write-Host 'Adding Nest Defender exclusions...' -ForegroundColor Cyan
    foreach ($p in $pathExclusions) {
        if ($currentPaths -contains $p) {
            Write-Host "  already excluded: $p" -ForegroundColor DarkGray
        }
        else {
            Add-MpPreference -ExclusionPath $p
            Write-Host "  added folder: $p" -ForegroundColor Green
        }
    }
    foreach ($proc in $processExclusions) {
        if ($currentProcs -contains $proc) {
            Write-Host "  already excluded: $proc (process)" -ForegroundColor DarkGray
        }
        else {
            Add-MpPreference -ExclusionProcess $proc
            Write-Host "  added process: $proc" -ForegroundColor Green
        }
    }
}

# --- Summary ---------------------------------------------------------------
Write-Host ''
Write-Host 'Current Defender exclusions relevant to Nest:' -ForegroundColor Cyan
$after = Get-MpPreference
$after.ExclusionPath | Where-Object {
    $_ -match 'Nest' -or ($pathExclusions -contains $_)
} | ForEach-Object { Write-Host "  [folder]  $_" }
$after.ExclusionProcess | Where-Object { $_ -eq 'Nest.exe' } | ForEach-Object { Write-Host "  [process] $_" }
Write-Host ''
Write-Host 'Done.' -ForegroundColor Green
