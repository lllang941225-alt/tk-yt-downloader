$ErrorActionPreference = "Continue"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root
$Bin = Join-Path $Root "bin"
if (-not (Test-Path $Bin)) { New-Item -ItemType Directory -Path $Bin | Out-Null }
$YtDlp = Join-Path $Bin "yt-dlp.exe"
$Ffmpeg = Join-Path $Bin "ffmpeg.exe"
$Deno = Join-Path $Bin "deno.exe"

function Download-File($Url, $Out) {
    Write-Host "Downloading: $Url"
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $Out -UseBasicParsing
}

# First run: fetch the free open-source engine (yt-dlp + ffmpeg + deno)
if (-not (Test-Path $YtDlp)) {
    Download-File "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" $YtDlp
}
if (-not (Test-Path $Ffmpeg)) {
    $zip = Join-Path $Bin "ffmpeg.zip"
    Download-File "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip" $zip
    Expand-Archive -Path $zip -DestinationPath $Bin -Force
    $found = Get-ChildItem -Path $Bin -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
    if ($found) { Copy-Item $found.FullName $Ffmpeg -Force }
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
}
if (-not (Test-Path $Deno)) {
    $zip = Join-Path $Bin "deno.zip"
    Download-File "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip" $zip
    Expand-Archive -Path $zip -DestinationPath $Bin -Force
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
}

# Read config.txt (key=value)
$cfg = @{}
Get-Content (Join-Path $Root "config.txt") | ForEach-Object {
    if ($_ -match "^\s*([^#=]+)=(.*)$") { $cfg[$matches[1].Trim()] = $matches[2].Trim() }
}
$OutDir = $cfg["output_dir"]; if (-not $OutDir) { $OutDir = "E:\VideoDownloaded" }
$MaxH = $cfg["max_height"]; if (-not $MaxH) { $MaxH = "1080" }
$Proxy = $cfg["proxy"]
$Cookies = $cfg["cookies_browser"]

if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir | Out-Null }

$rawLinks = Get-Content (Join-Path $Root "links.txt") -Raw
$links = @([regex]::Matches($rawLinks, 'https?://[^\s\x22\x27<>\u3002\uFF0C\uFF1B\u3001\uFF09\u3011]+') | ForEach-Object { $_.Value.TrimEnd('.', ',', ')', ']', '}', ';') } | Select-Object -Unique)
if ($links.Count -eq 0) {
    Write-Host "links.txt is empty. Paste video URLs into links.txt, one per line, then run again."
    pause
    exit
}

$dlArgs = @(
    "--ffmpeg-location", $Bin,
    "-f", "bv*[height<=$MaxH][ext=mp4]+ba[ext=m4a]/b[height<=$MaxH][ext=mp4]/bv*[height<=$MaxH]+ba/b",
    "--merge-output-format", "mp4",
    "-o", (Join-Path $OutDir "%(uploader)s - %(title).80B [%(id)s].%(ext)s"),
    "--embed-thumbnail",
    "--concurrent-fragments", "4",
    "--retries", "10",
    "--fragment-retries", "10",
    "--ignore-errors",
    "--download-archive", (Join-Path $Root "archive.txt"),
    "--no-mtime"
)
if (Test-Path $Deno) { $dlArgs += @("--js-runtimes", "deno:$Deno") }
if ($Proxy) { $dlArgs += @("--proxy", $Proxy) }
if ($Cookies) { $dlArgs += @("--cookies-from-browser", $Cookies) }
$dlArgs += $links

Write-Host "Downloading $($links.Count) link(s) to $OutDir ..."
& $YtDlp @dlArgs
Write-Host ""
Write-Host "Done. Files are in $OutDir"
pause
