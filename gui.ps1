Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Bin = Join-Path $Root "bin"
$YtDlp = Join-Path $Bin "yt-dlp.exe"
$Ffmpeg = Join-Path $Bin "ffmpeg.exe"
$Deno = Join-Path $Bin "deno.exe"
$ConfigPath = Join-Path $Root "config.txt"
$VersionPath = Join-Path $Root "version.txt"
$LocalVersion = "0.0.0"
if (Test-Path $VersionPath) {
    $v = (Get-Content $VersionPath -Raw).Trim().TrimStart("v", "V")
    if ($v) { $LocalVersion = $v }
}
$UpdateRepo = "lllang941225-alt/tk-yt-downloader"

function Download-File($Url, $Out) {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Url -OutFile $Out -UseBasicParsing
}

function Ensure-Engine($StatusLabel) {
    if (-not (Test-Path $Bin)) { New-Item -ItemType Directory -Path $Bin | Out-Null }
    if (-not (Test-Path $YtDlp)) {
        $StatusLabel.Text = "首次运行：正在下载 yt-dlp 内核..."
        [System.Windows.Forms.Application]::DoEvents()
        Download-File "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" $YtDlp
    }
    if (-not (Test-Path $Ffmpeg)) {
        $StatusLabel.Text = "首次运行：正在下载 ffmpeg（约 80MB）..."
        [System.Windows.Forms.Application]::DoEvents()
        $zip = Join-Path $Bin "ffmpeg.zip"
        Download-File "https://github.com/yt-dlp/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip" $zip
        Expand-Archive -Path $zip -DestinationPath $Bin -Force
        $found = Get-ChildItem -Path $Bin -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
        if ($found) { Copy-Item $found.FullName $Ffmpeg -Force }
        Remove-Item $zip -Force -ErrorAction SilentlyContinue
    }
    if (-not (Test-Path $Deno)) {
        $StatusLabel.Text = "首次运行：正在下载 deno（YouTube 解析用）..."
        [System.Windows.Forms.Application]::DoEvents()
        $zip = Join-Path $Bin "deno.zip"
        Download-File "https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip" $zip
        Expand-Archive -Path $zip -DestinationPath $Bin -Force
        Remove-Item $zip -Force -ErrorAction SilentlyContinue
    }
    $StatusLabel.Text = "就绪"
}

function Load-Config {
    $cfg = @{}
    if (Test-Path $ConfigPath) {
        Get-Content $ConfigPath | ForEach-Object {
            if ($_ -match "^\s*([^#=]+)=(.*)$") { $cfg[$matches[1].Trim()] = $matches[2].Trim() }
        }
    }
    return $cfg
}

function Save-Config($cfg) {
    $lines = @(
        "# Output folder for downloaded videos",
        "output_dir=$($cfg['output_dir'])",
        "",
        "# Max resolution height: 720 / 1080 / 1440 / 2160 / 9999",
        "max_height=$($cfg['max_height'])",
        "",
        "# Proxy: leave empty if v2rayN TUN mode is ON.",
        "# If TUN is OFF, set: proxy=socks5://127.0.0.1:10808",
        "proxy=$($cfg['proxy'])",
        "",
        "# Cookies from browser: leave empty for public videos.",
        "# For login-only videos set one of: chrome / edge / firefox",
        "cookies_browser=$($cfg['cookies_browser'])",
        "",
        "# Check for software updates on startup: 1 = on, 0 = off",
        "auto_update=$($cfg['auto_update'])"
    )
    Set-Content -Path $ConfigPath -Value $lines -Encoding UTF8
}

function Extract-Urls($Text) {
    $found = [regex]::Matches($Text, 'https?://[^\s\x22\x27<>\u3002\uFF0C\uFF1B\u3001\uFF09\u3011]+') | ForEach-Object { $_.Value.TrimEnd('.', ',', ')', ']', '}', ';') }
    return @($found | Select-Object -Unique)
}

# ---------- Online update ----------
# Update source: GitHub Releases of $UpdateRepo. Only script files are
# replaced; config.txt, links.txt, links_gui.txt, archive.txt and the
# downloaded engine in bin\ are never touched.
$script:updateJob = $null
$script:updateManual = $false

function Compare-VersionStr($A, $B) {
    try {
        $va = [version]$A; $vb = [version]$B
        if ($va -gt $vb) { return 1 }
        if ($va -lt $vb) { return -1 }
        return 0
    } catch {
        return [string]::Compare($A, $B)
    }
}

function Apply-Update($AssetName, $AssetUrl, $AssetSize, $ShaUrl, $NewVersion) {
    if ($script:proc -and -not $script:proc.HasExited) {
        [System.Windows.Forms.MessageBox]::Show("正在下载视频，等下载完成或先停止，再更新软件。", "提示") | Out-Null
        return
    }
    $tmpZip = Join-Path $env:TEMP "tk-yt-downloader-update.zip"
    $tmpDir = Join-Path $env:TEMP "tk-yt-downloader-update"
    try {
        $lblStatus.Text = "正在下载新版本 v$NewVersion ..."
        [System.Windows.Forms.Application]::DoEvents()
        Download-File $AssetUrl $tmpZip
        if ($AssetSize -gt 0 -and (Get-Item $tmpZip).Length -ne $AssetSize) {
            throw "下载文件大小对不上，可能没下完整"
        }
        if ($ShaUrl) {
            $shaText = (Invoke-WebRequest -Uri $ShaUrl -UseBasicParsing -Headers @{ "User-Agent" = "tk-yt-downloader" }).Content
            $expected = ([regex]::Match($shaText, "[0-9a-fA-F]{64}")).Value.ToLower()
            $actual = (Get-FileHash -Path $tmpZip -Algorithm SHA256).Hash.ToLower()
            if ($expected -and $actual -ne $expected) { throw "文件校验（SHA256）没通过，已取消更新" }
        }
        if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force }
        Expand-Archive -Path $tmpZip -DestinationPath $tmpDir -Force
        $guiFound = Get-ChildItem -Path $tmpDir -Recurse -Filter "gui.ps1" | Select-Object -First 1
        if (-not $guiFound) { throw "更新包里没找到 gui.ps1" }
        $pkgRoot = $guiFound.Directory.FullName
        $pkgVersionFile = Join-Path $pkgRoot "version.txt"
        if (Test-Path $pkgVersionFile) {
            $pkgVersion = (Get-Content $pkgVersionFile -Raw).Trim().TrimStart("v", "V")
            if ($pkgVersion -ne $NewVersion) { throw "更新包版本对不上（包内 $pkgVersion，发布 $NewVersion）" }
        }
        # Whitelist: replace program files only. User files (config.txt,
        # links.txt, archive.txt) and bin\ engine stay untouched.
        foreach ($name in @("gui.ps1", "engine.ps1", "START-GUI.bat", "START.bat", "UPDATE.bat", "README.txt", "version.txt")) {
            $src = Join-Path $pkgRoot $name
            if (Test-Path $src) { Copy-Item $src (Join-Path $Root $name) -Force }
        }
        $lblStatus.Text = "已更新到 v$NewVersion"
        $answer = [System.Windows.Forms.MessageBox]::Show("已更新到 v$NewVersion。你的设置、链接、下载记录和引擎都保留着。`n现在重新打开软件吗？", "更新完成", "YesNo")
        if ($answer -eq "Yes") {
            Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Root\gui.ps1`""
            $form.Close()
        }
    } catch {
        $lblStatus.Text = "就绪"
        [System.Windows.Forms.MessageBox]::Show("更新失败：$($_.Exception.Message)`n软件还能照常用，网络好了再点「检查更新」试试。", "更新") | Out-Null
    } finally {
        Remove-Item $tmpZip -Force -ErrorAction SilentlyContinue
        Remove-Item $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Start-UpdateCheck($Manual) {
    if ($script:updateJob) { return }
    $script:updateManual = $Manual
    if ($Manual) {
        $btnCheckUpdate.Enabled = $false
        $lblStatus.Text = "正在检查更新..."
    }
    # Background job so a slow/no network never freezes the window.
    $script:updateJob = Start-Job -ScriptBlock {
        param($Repo)
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            $rel = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers @{ "User-Agent" = "tk-yt-downloader" } -TimeoutSec 10
            "OK $($rel.tag_name)"
            foreach ($a in $rel.assets) { "ASSET $($a.name)|$($a.browser_download_url)|$($a.size)" }
        } catch {
            "ERR $($_.Exception.Message)"
        }
    } -ArgumentList $UpdateRepo
    $updateTimer.Start()
}

$updateTimer = New-Object System.Windows.Forms.Timer
$updateTimer.Interval = 500
$updateTimer.Add_Tick({
    if (-not $script:updateJob) { $updateTimer.Stop(); return }
    if ($script:updateJob.State -eq "Running") { return }
    $updateTimer.Stop()
    $lines = @(Receive-Job $script:updateJob -ErrorAction SilentlyContinue)
    Remove-Job $script:updateJob -Force -ErrorAction SilentlyContinue
    $script:updateJob = $null
    $btnCheckUpdate.Enabled = $true
    $manual = $script:updateManual
    $script:updateManual = $false
    if ($manual) { $lblStatus.Text = "就绪" }
    # Silent (startup) check: any failure just does nothing.
    if ($lines.Count -eq 0 -or $lines[0] -notmatch "^OK\s+v?(.+)$") {
        if ($manual) {
            [System.Windows.Forms.MessageBox]::Show("检查更新失败，可能是网络连不上 GitHub（开 TUN 再试）。软件照常用没问题。", "检查更新") | Out-Null
        }
        return
    }
    $newVersion = $matches[1].Trim()
    if ((Compare-VersionStr $newVersion $LocalVersion) -le 0) {
        if ($manual) {
            [System.Windows.Forms.MessageBox]::Show("已经是最新版本 v$LocalVersion。", "检查更新") | Out-Null
        }
        return
    }
    $zipName = $null; $zipUrl = $null; $zipSize = 0; $shaUrl = $null
    foreach ($line in $lines) {
        if ($line -match "^ASSET\s+(.+)\|(.+)\|(\d+)$") {
            $aName = $matches[1]; $aUrl = $matches[2]; $aSize = [long]$matches[3]
            if ($aName -match "^tk-yt-downloader-v.*\.zip$") {
                $zipName = $aName; $zipUrl = $aUrl; $zipSize = $aSize
            } elseif ($aName -match "\.zip\.sha256$") {
                $shaUrl = $aUrl
            }
        }
    }
    if (-not $zipUrl) {
        if ($manual) {
            [System.Windows.Forms.MessageBox]::Show("发现新版本 v$newVersion，但发布包没找到，先手动去 GitHub 下载。", "检查更新") | Out-Null
        }
        return
    }
    $answer = [System.Windows.Forms.MessageBox]::Show("发现新版本 v$newVersion（当前 v$LocalVersion），现在更新吗？`n你的设置、链接、已下载记录和引擎都会保留。", "软件更新", "YesNo")
    if ($answer -eq "Yes") { Apply-Update $zipName $zipUrl $zipSize $shaUrl $newVersion }
})

# ---------- Window ----------
$form = New-Object System.Windows.Forms.Form
$form.Text = "TK + YouTube 视频下载器 v$LocalVersion"
$form.Size = New-Object System.Drawing.Size(780, 680)
$form.StartPosition = "CenterScreen"
$form.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 10)
$form.MinimumSize = New-Object System.Drawing.Size(640, 520)

$lblLinks = New-Object System.Windows.Forms.Label
$lblLinks.Text = "视频链接（一行一条，TK / YouTube / 主页 / 播放列表都行）"
$lblLinks.Location = New-Object System.Drawing.Point(14, 10)
$lblLinks.AutoSize = $true
$form.Controls.Add($lblLinks)

$txtLinks = New-Object System.Windows.Forms.TextBox
$txtLinks.Multiline = $true
$txtLinks.ScrollBars = "Vertical"
$txtLinks.Location = New-Object System.Drawing.Point(14, 36)
$txtLinks.Size = New-Object System.Drawing.Size(732, 104)
$txtLinks.Anchor = "Top,Left,Right"
$form.Controls.Add($txtLinks)

$lblOut = New-Object System.Windows.Forms.Label
$lblOut.Text = "输出目录"
$lblOut.Location = New-Object System.Drawing.Point(14, 152)
$lblOut.AutoSize = $true
$form.Controls.Add($lblOut)

$txtOut = New-Object System.Windows.Forms.TextBox
$txtOut.Location = New-Object System.Drawing.Point(92, 148)
$txtOut.Size = New-Object System.Drawing.Size(560, 26)
$txtOut.Anchor = "Top,Left,Right"
$form.Controls.Add($txtOut)

$btnBrowse = New-Object System.Windows.Forms.Button
$btnBrowse.Text = "浏览..."
$btnBrowse.Location = New-Object System.Drawing.Point(662, 147)
$btnBrowse.Size = New-Object System.Drawing.Size(84, 28)
$btnBrowse.Anchor = "Top,Right"
$form.Controls.Add($btnBrowse)

$lblQuality = New-Object System.Windows.Forms.Label
$lblQuality.Text = "清晰度"
$lblQuality.Location = New-Object System.Drawing.Point(14, 190)
$lblQuality.AutoSize = $true
$form.Controls.Add($lblQuality)

$cmbQuality = New-Object System.Windows.Forms.ComboBox
$cmbQuality.DropDownStyle = "DropDownList"
$cmbQuality.Items.AddRange(@("720p", "1080p", "1440p", "2160p", "最高"))
$cmbQuality.Location = New-Object System.Drawing.Point(92, 186)
$cmbQuality.Size = New-Object System.Drawing.Size(100, 26)
$form.Controls.Add($cmbQuality)

$lblFormat = New-Object System.Windows.Forms.Label
$lblFormat.Text = "格式"
$lblFormat.Location = New-Object System.Drawing.Point(212, 190)
$lblFormat.AutoSize = $true
$form.Controls.Add($lblFormat)

$cmbFormat = New-Object System.Windows.Forms.ComboBox
$cmbFormat.DropDownStyle = "DropDownList"
$cmbFormat.Items.AddRange(@("mp4", "mkv"))
$cmbFormat.Location = New-Object System.Drawing.Point(262, 186)
$cmbFormat.Size = New-Object System.Drawing.Size(80, 26)
$form.Controls.Add($cmbFormat)

$lblFrag = New-Object System.Windows.Forms.Label
$lblFrag.Text = "分片并发"
$lblFrag.Location = New-Object System.Drawing.Point(362, 190)
$lblFrag.AutoSize = $true
$form.Controls.Add($lblFrag)

$numFrag = New-Object System.Windows.Forms.NumericUpDown
$numFrag.Minimum = 1
$numFrag.Maximum = 16
$numFrag.Value = 4
$numFrag.Location = New-Object System.Drawing.Point(442, 186)
$numFrag.Size = New-Object System.Drawing.Size(60, 26)
$form.Controls.Add($numFrag)

$lblProxy = New-Object System.Windows.Forms.Label
$lblProxy.Text = "代理（开 TUN 留空）"
$lblProxy.Location = New-Object System.Drawing.Point(14, 228)
$lblProxy.AutoSize = $true
$form.Controls.Add($lblProxy)

$txtProxy = New-Object System.Windows.Forms.TextBox
$txtProxy.Location = New-Object System.Drawing.Point(180, 224)
$txtProxy.Size = New-Object System.Drawing.Size(240, 26)
$form.Controls.Add($txtProxy)

$lblCookies = New-Object System.Windows.Forms.Label
$lblCookies.Text = "Cookies"
$lblCookies.Location = New-Object System.Drawing.Point(440, 228)
$lblCookies.AutoSize = $true
$form.Controls.Add($lblCookies)

$cmbCookies = New-Object System.Windows.Forms.ComboBox
$cmbCookies.DropDownStyle = "DropDownList"
$cmbCookies.Items.AddRange(@("不用", "chrome", "edge", "firefox"))
$cmbCookies.Location = New-Object System.Drawing.Point(512, 224)
$cmbCookies.Size = New-Object System.Drawing.Size(100, 26)
$form.Controls.Add($cmbCookies)

$btnStart = New-Object System.Windows.Forms.Button
$btnStart.Text = "开始下载"
$btnStart.Location = New-Object System.Drawing.Point(14, 264)
$btnStart.Size = New-Object System.Drawing.Size(130, 38)
$btnStart.BackColor = [System.Drawing.Color]::FromArgb(0, 120, 215)
$btnStart.ForeColor = [System.Drawing.Color]::White
$btnStart.FlatStyle = "Flat"
$form.Controls.Add($btnStart)

$btnStop = New-Object System.Windows.Forms.Button
$btnStop.Text = "停止"
$btnStop.Location = New-Object System.Drawing.Point(156, 264)
$btnStop.Size = New-Object System.Drawing.Size(90, 38)
$btnStop.Enabled = $false
$form.Controls.Add($btnStop)

$btnUpdate = New-Object System.Windows.Forms.Button
$btnUpdate.Text = "更新内核"
$btnUpdate.Location = New-Object System.Drawing.Point(258, 264)
$btnUpdate.Size = New-Object System.Drawing.Size(110, 38)
$form.Controls.Add($btnUpdate)

$btnOpen = New-Object System.Windows.Forms.Button
$btnOpen.Text = "打开输出文件夹"
$btnOpen.Location = New-Object System.Drawing.Point(380, 264)
$btnOpen.Size = New-Object System.Drawing.Size(150, 38)
$form.Controls.Add($btnOpen)

$btnCheckUpdate = New-Object System.Windows.Forms.Button
$btnCheckUpdate.Text = "检查更新"
$btnCheckUpdate.Location = New-Object System.Drawing.Point(542, 264)
$btnCheckUpdate.Size = New-Object System.Drawing.Size(110, 38)
$form.Controls.Add($btnCheckUpdate)

$chkAutoUpdate = New-Object System.Windows.Forms.CheckBox
$chkAutoUpdate.Text = "自动检查更新"
$chkAutoUpdate.Location = New-Object System.Drawing.Point(622, 226)
$chkAutoUpdate.Size = New-Object System.Drawing.Size(124, 24)
$chkAutoUpdate.Checked = $true
$form.Controls.Add($chkAutoUpdate)

$txtLog = New-Object System.Windows.Forms.TextBox
$txtLog.Multiline = $true
$txtLog.ReadOnly = $true
$txtLog.ScrollBars = "Vertical"
$txtLog.Location = New-Object System.Drawing.Point(14, 316)
$txtLog.Size = New-Object System.Drawing.Size(732, 276)
$txtLog.Anchor = "Top,Bottom,Left,Right"
$txtLog.Font = New-Object System.Drawing.Font("Consolas", 9)
$form.Controls.Add($txtLog)

$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Text = "就绪"
$lblStatus.Location = New-Object System.Drawing.Point(14, 602)
$lblStatus.Size = New-Object System.Drawing.Size(732, 24)
$lblStatus.Anchor = "Bottom,Left,Right"
$form.Controls.Add($lblStatus)

# ---------- Load saved settings ----------
$cfg = Load-Config
$txtOut.Text = if ($cfg["output_dir"]) { $cfg["output_dir"] } else { "E:\VideoDownloaded" }
$txtProxy.Text = $cfg["proxy"]
$heightMap = @{ "720" = "720p"; "1080" = "1080p"; "1440" = "1440p"; "2160" = "2160p"; "9999" = "最高" }
$cmbQuality.SelectedItem = if ($heightMap.ContainsKey($cfg["max_height"])) { $heightMap[$cfg["max_height"]] } else { "1080p" }
$cmbFormat.SelectedItem = "mp4"
$cmbCookies.SelectedItem = if ($cfg["cookies_browser"]) { $cfg["cookies_browser"] } else { "不用" }
$chkAutoUpdate.Checked = ($cfg["auto_update"] -ne "0")
$linksFile = Join-Path $Root "links.txt"
if (Test-Path $linksFile) {
    $saved = Extract-Urls (Get-Content $linksFile -Raw)
    if ($saved.Count -gt 0) { $txtLinks.Text = ($saved -join "`r`n") }
}

# ---------- Download engine ----------
$script:proc = $null
$script:stopped = $false
$script:queue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 200
$timer.Add_Tick({
    $line = $null
    while ($script:queue.TryDequeue([ref]$line)) {
        if ($line) {
            $txtLog.AppendText($line + "`r`n")
            if ($line -match "\[download\]\s+([\d\.]+%)") {
                $lblStatus.Text = "下载中 $line"
            }
        }
    }
    if ($script:proc -and $script:proc.HasExited) {
        $timer.Stop()
        $btnStart.Enabled = $true
        $btnStop.Enabled = $false
        if ($script:stopped) {
            $lblStatus.Text = "已停止"
        } else {
            $lblStatus.Text = "完成。文件在 $($txtOut.Text)"
            $txtLog.AppendText("==== 完成 ====`r`n")
        }
        $script:stopped = $false
        $script:proc = $null
    }
})

function Start-YtDlp($Arguments) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $YtDlp
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $script:proc = New-Object System.Diagnostics.Process
    $script:proc.StartInfo = $psi
    $action = { if ($EventArgs.Data) { $Event.MessageData.Enqueue($EventArgs.Data) } }
    Register-ObjectEvent -InputObject $script:proc -EventName OutputDataReceived -Action $action -MessageData $script:queue | Out-Null
    Register-ObjectEvent -InputObject $script:proc -EventName ErrorDataReceived -Action $action -MessageData $script:queue | Out-Null
    $script:proc.Start() | Out-Null
    $script:proc.BeginOutputReadLine()
    $script:proc.BeginErrorReadLine()
    $timer.Start()
}

$btnBrowse.Add_Click({
    $dlg = New-Object System.Windows.Forms.FolderBrowserDialog
    if ($dlg.ShowDialog() -eq "OK") { $txtOut.Text = $dlg.SelectedPath }
})

$btnOpen.Add_Click({
    if (-not (Test-Path $txtOut.Text)) { New-Item -ItemType Directory -Path $txtOut.Text | Out-Null }
    Start-Process explorer.exe $txtOut.Text
})

$btnStart.Add_Click({
    $links = Extract-Urls $txtLinks.Text
    if ($links.Count -eq 0) {
        [System.Windows.Forms.MessageBox]::Show("先把视频链接贴进上面的框里，一行一条。", "提示") | Out-Null
        return
    }
    try { Ensure-Engine $lblStatus } catch {
        [System.Windows.Forms.MessageBox]::Show("引擎下载失败：$($_.Exception.Message)`n请确认 v2rayN 开着（TUN 模式）能连 GitHub。", "错误") | Out-Null
        return
    }
    $height = switch ($cmbQuality.SelectedItem) {
        "720p" { "720" } "1080p" { "1080" } "1440p" { "1440" } "2160p" { "2160" } default { "9999" }
    }
    $cookies = if ($cmbCookies.SelectedItem -eq "不用") { "" } else { $cmbCookies.SelectedItem }
    Save-Config @{
        output_dir = $txtOut.Text
        max_height = $height
        proxy = $txtProxy.Text.Trim()
        cookies_browser = $cookies
        auto_update = if ($chkAutoUpdate.Checked) { "1" } else { "0" }
    }
    $batchFile = Join-Path $Root "links_gui.txt"
    Set-Content -Path $batchFile -Value $links -Encoding UTF8
    if (-not (Test-Path $txtOut.Text)) { New-Item -ItemType Directory -Path $txtOut.Text | Out-Null }

    $fmt = $cmbFormat.SelectedItem
    $outTemplate = Join-Path $txtOut.Text "%(uploader)s - %(title).80B [%(id)s].%(ext)s"
    $argList = @(
        "--ffmpeg-location", ('"' + $Bin + '"'),
        "-f", ('"' + "bv*[height<=$height][ext=mp4]+ba[ext=m4a]/b[height<=$height][ext=mp4]/bv*[height<=$height]+ba/b" + '"'),
        "--merge-output-format", $fmt,
        "-o", ('"' + $outTemplate + '"'),
        "--embed-thumbnail",
        "--concurrent-fragments", $numFrag.Value,
        "--retries", "10",
        "--fragment-retries", "10",
        "--ignore-errors",
        "--download-archive", ('"' + (Join-Path $Root 'archive.txt') + '"'),
        "--no-mtime",
        "--progress", "--newline"
    )
    if (Test-Path $Deno) { $argList += @("--js-runtimes", ('"' + "deno:$Deno" + '"')) }
    if ($txtProxy.Text.Trim()) { $argList += @("--proxy", $txtProxy.Text.Trim()) }
    if ($cookies) { $argList += @("--cookies-from-browser", $cookies) }
    $argList += @("-a", ('"' + $batchFile + '"'))

    $txtLog.AppendText("==== 开始下载 $($links.Count) 条 ====`r`n")
    $btnStart.Enabled = $false
    $btnStop.Enabled = $true
    $lblStatus.Text = "下载中..."
    Start-YtDlp ($argList -join " ")
})

$btnStop.Add_Click({
    if ($script:proc -and -not $script:proc.HasExited) {
        $script:stopped = $true
        & taskkill.exe /PID $script:proc.Id /T /F | Out-Null
        $txtLog.AppendText("==== 已停止 ====`r`n")
    }
})

$btnUpdate.Add_Click({
    try { Ensure-Engine $lblStatus } catch {
        [System.Windows.Forms.MessageBox]::Show("引擎下载失败：$($_.Exception.Message)", "错误") | Out-Null
        return
    }
    $txtLog.AppendText("==== 更新内核 ====`r`n")
    $btnStart.Enabled = $false
    $btnStop.Enabled = $true
    Start-YtDlp "-U"
})

$btnCheckUpdate.Add_Click({ Start-UpdateCheck $true })

$chkAutoUpdate.Add_CheckedChanged({
    $c = Load-Config
    if (-not $c["output_dir"]) { $c["output_dir"] = $txtOut.Text }
    if (-not $c["max_height"]) { $c["max_height"] = "1080" }
    if ($null -eq $c["proxy"]) { $c["proxy"] = "" }
    if ($null -eq $c["cookies_browser"]) { $c["cookies_browser"] = "" }
    $c["auto_update"] = if ($chkAutoUpdate.Checked) { "1" } else { "0" }
    Save-Config $c
})

$form.Add_Shown({
    if (-not (Test-Path $YtDlp)) {
        $lblStatus.Text = "首次运行将自动下载引擎（约 150MB），点「开始下载」时进行"
    }
    if ($chkAutoUpdate.Checked) { Start-UpdateCheck $false }
})

try {
    [System.Windows.Forms.Application]::Run($form)
} catch {
    [System.Windows.Forms.MessageBox]::Show("启动出错：$($_.Exception.Message)", "错误") | Out-Null
}
