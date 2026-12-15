$ErrorActionPreference = "Stop"

Set-Location -Path $PSScriptRoot

# check java 17+ availability across PATH and standard Windows install folders
function Get-JavaMajor($exe) {
    try {
        $versionOut = & cmd /c "`"$exe`" -version 2>&1" | Out-String
        if ($versionOut -match 'version "1\.(\d+)') { return [int]$Matches[1] }
        if ($versionOut -match 'version "(\d+)') { return [int]$Matches[1] }
    } catch {}
    return 0
}

$javaCandidates = @()
if ($env:JAVA_HOME) { $javaCandidates += (Join-Path $env:JAVA_HOME "bin\java.exe") }
$javaCmd = Get-Command java -ErrorAction SilentlyContinue
if ($javaCmd) { $javaCandidates += $javaCmd.Source }
foreach ($root in @("C:\Program Files\Eclipse Adoptium", "C:\Program Files\Java", "C:\Program Files\Microsoft", "C:\Program Files\Zulu")) {
    if (Test-Path $root) {
        Get-ChildItem $root -Directory -ErrorAction SilentlyContinue | ForEach-Object {
            $bin = Join-Path $_.FullName "bin\java.exe"
            if (Test-Path $bin) { $javaCandidates += $bin }
        }
    }
}

$javaExe = $null
$major = 0
foreach ($cand in $javaCandidates) {
    $m = Get-JavaMajor $cand
    if ($m -ge 17) {
        $javaExe = $cand
        $major = $m
        break
    }
}

if (-not $javaExe) {
    Write-Host "Java 17+ not found. Install Java 21 JRE with:" -ForegroundColor Red
    Write-Host "  winget install EclipseAdoptium.Temurin.21.JRE" -ForegroundColor Yellow
    exit 1
}
Write-Host "Using Java $major ($javaExe)" -ForegroundColor Cyan

$jarPath = Join-Path $PSScriptRoot "Lavalink.jar"
if (-not (Test-Path $jarPath)) {
    Write-Host "Downloading latest Lavalink v4 release..." -ForegroundColor Cyan
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/lavalink-devs/Lavalink/releases/latest" -Headers @{ "User-Agent" = "AeroBot" }
    $asset = $release.assets | Where-Object { $_.name -eq "Lavalink.jar" } | Select-Object -First 1
    if (-not $asset) {
        throw "Could not find Lavalink.jar in latest GitHub release."
    }
    Invoke-WebRequest -Uri $asset.browser_download_url -OutFile $jarPath
    Write-Host "Downloaded Lavalink.jar ($($release.tag_name))." -ForegroundColor Green
}

Write-Host "Starting local Lavalink v4 (127.0.0.1:2333, max 512MB RAM)..." -ForegroundColor Green
& $javaExe -Xms128M -Xmx512M -jar $jarPath
