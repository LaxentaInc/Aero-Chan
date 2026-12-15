$ErrorActionPreference = "Stop"

Set-Location -Path $PSScriptRoot

# check java 17+ availability (lavalink v4 requires java 17+)
$javaCmd = Get-Command java -ErrorAction SilentlyContinue
if (-not $javaCmd) {
    Write-Host "Java is not installed. Install Java 21 JRE with:" -ForegroundColor Red
    Write-Host "  winget install EclipseAdoptium.Temurin.21.JRE" -ForegroundColor Yellow
    exit 1
}

$versionOut = & cmd /c "java -version 2>&1" | Out-String
if ($versionOut -match 'version "1\.(\d+)') {
    $major = [int]$Matches[1]
} elseif ($versionOut -match 'version "(\d+)') {
    $major = [int]$Matches[1]
} else {
    $major = 0
}

if ($major -lt 17) {
    Write-Host "Detected Java $major, but Lavalink v4 requires Java 17 or newer." -ForegroundColor Red
    Write-Host "Install Java 21 JRE cleanly with:" -ForegroundColor Yellow
    Write-Host "  winget install EclipseAdoptium.Temurin.21.JRE" -ForegroundColor Cyan
    exit 1
}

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
& java -Xms128M -Xmx512M -jar $jarPath
