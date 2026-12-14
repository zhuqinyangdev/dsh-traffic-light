param(
    [string]$BaseUrl = 'http://127.0.0.1:3080/api/traffic-light/state',
    [int]$RefreshMs = 1000,
    # DSH 0.3 refuses cookie-less route calls; the host passes the shared token on the command line.
    [string]$Token = ''
)

# Windows notification-area (tray) lamp for DeepSeek Harness sessions.
# Three stacked dots: red (waiting for you / failed), yellow (running), green (finished,
# unread). A dot is only drawn when its count is above zero, so "nothing to do" leaves a
# single dim dot. Runs as its own process, so closing the always-on-top card keeps the icon.

$ErrorActionPreference = 'Stop'

$createdNew = $false
$script:mutex = New-Object System.Threading.Mutex($true, 'Local\dsh-traffic-light-tray', [ref]$createdNew)
if (-not $createdNew) {
    # Another tray lamp already owns the notification area. Wait briefly for a dying one to
    # let go (killed processes leave the mutex abandoned) and otherwise report "busy" so the
    # host can retry instead of believing a lamp exists when it does not.
    try {
        if (-not $script:mutex.WaitOne(8000)) { exit 3 }
    } catch {
        $inner = $_.Exception
        $abandoned = $false
        while ($inner) {
            if ($inner -is [System.Threading.AbandonedMutexException]) { $abandoned = $true; break }
            $inner = $inner.InnerException
        }
        if (-not $abandoned) { exit 3 }
    }
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -Namespace TLTray -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
[DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
[DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);
'@

$script:stateUrl = $BaseUrl.TrimEnd('/')
# Every other endpoint hangs off the state path (`/state/read`, `/state/desktop`, ...).
# Do not "replace /state" here: that yields /api/traffic-light/read, which the host answers
# with 401 and turns every tray action into a silent no-op.
$script:readUrl = "$script:stateUrl/read"
$script:pollUrl = "$script:stateUrl`?who=tray&pid=$PID"
$script:desktopUrl = "$script:stateUrl/desktop"
$script:focusUrl = "$script:stateUrl/focus"
$script:focusAckUrl = "$script:stateUrl/focus/ack"
$script:waitingList = @()
# last /state payload: the context menu reads the switch positions from it
$script:lastData = $null
$script:failures = 0
$script:bootAt = Get-Date
$script:iconSig = ''
$script:stopping = $false

function Invoke-State {
    $req = [System.Net.WebRequest]::Create($script:pollUrl)
    $req.Timeout = 4000
    $req.Proxy = $null
    if ($Token) { $req.Headers['x-traffic-light-token'] = $Token }
    $resp = $req.GetResponse()
    try {
        $stream = $resp.GetResponseStream()
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
        try {
            return (ConvertFrom-Json $reader.ReadToEnd())
        } finally {
            $reader.Dispose()
        }
    } finally {
        $resp.Dispose()
    }
}

function Invoke-Post($url, $payload) {
    $json = $payload | ConvertTo-Json -Compress
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $req = [System.Net.WebRequest]::Create($url)
    $req.Method = 'POST'
    $req.ContentType = 'application/json; charset=utf-8'
    $req.Timeout = 3000
    $req.Proxy = $null
    if ($Token) { $req.Headers['x-traffic-light-token'] = $Token }
    $req.ContentLength = $bytes.Length
    $stream = $req.GetRequestStream()
    try {
        $stream.Write($bytes, 0, $bytes.Length)
    } finally {
        $stream.Dispose()
    }
    $resp = $req.GetResponse()
    $resp.Dispose()
}

# Draw the lamp icon: only the dots whose count is non-zero. One dot fills the icon, so a
# single active state stays readable at 16x16 in the tray.
function New-LampIcon([int]$red, [int]$yellow, [int]$green) {
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)

    $dots = @()
    if ($red -gt 0) { $dots += ,@(248, 81, 73) }
    if ($yellow -gt 0) { $dots += ,@(210, 153, 34) }
    if ($green -gt 0) { $dots += ,@(63, 185, 80) }
    if ($dots.Count -eq 0) { $dots += ,@(110, 118, 129) }

    $n = $dots.Count
    if ($n -eq 1) {
        $radius = 9.5
        $ys = @(16.0)
    } elseif ($n -eq 2) {
        $radius = 6.2
        $ys = @(9.2, 22.8)
    } else {
        $radius = 4.6
        $ys = @(6.8, 16.0, 25.2)
    }

    for ($i = 0; $i -lt $n; $i++) {
        $rgb = $dots[$i]
        $color = [System.Drawing.Color]::FromArgb(255, [int]$rgb[0], [int]$rgb[1], [int]$rgb[2])
        $brush = New-Object System.Drawing.SolidBrush($color)
        $y = [double]$ys[$i]
        $g.FillEllipse($brush, [float](16 - $radius), [float]($y - $radius), [float](2 * $radius), [float](2 * $radius))
        $brush.Dispose()
    }

    $g.Dispose()
    $hicon = $bmp.GetHicon()
    $bmp.Dispose()
    return [System.Drawing.Icon]::FromHandle($hicon)
}

function Open-Card([switch]$Retry) {
    try {
        Invoke-Post $script:desktopUrl @{ action = 'open' } | Out-Null
    } catch {
        # host may be busy restarting
    }
    if ($Retry) { return }
    # Spawning right after a close can lose the single-instance race in the card process,
    # which then exits without a window. Look once more after a moment and try again.
    # The tick handler runs in its own scope, so it must reach the timer through $script: —
    # a function-local $check is $null there ("cannot call a method on a null expression").
    if ($script:cardCheck) {
        try { $script:cardCheck.Stop(); $script:cardCheck.Dispose() } catch { }
        $script:cardCheck = $null
    }
    $script:cardCheck = New-Object System.Windows.Forms.Timer
    $script:cardCheck.Interval = 1700
    $script:cardCheck.add_Tick({
        try { $script:cardCheck.Stop(); $script:cardCheck.Dispose() } catch { }
        $script:cardCheck = $null
        try {
            $data = Invoke-State
            if (-not ($data.desktop -and $data.desktop.running)) {
                Open-Card -Retry
            } else {
                # Still running but possibly blank: ask once more, which bumps the reveal
                # counter the card watches.
                Invoke-Post $script:desktopUrl @{ action = 'open' } | Out-Null
            }
        } catch {
            # state unreachable; nothing more we can do from here
        }
    })
    $script:cardCheck.Start()
}

function Invoke-Focus([string]$sessionId) {
    if (-not $sessionId) { return $false }
    try {
        Invoke-Post $script:focusUrl @{ sessionId = $sessionId } | Out-Null
        return $true
    } catch {
        return $false
    }
}

# Bring the app forward and land on the session that is waiting for the user, so the
# question / approval card that was closed is on screen again.
function Jump-ToWaiting([string]$sessionId) {
    if ($sessionId) { [void](Invoke-Focus $sessionId) }
    Open-Harness
}

function Update-WaitingMenu {
    $sub = $script:miWaiting.DropDownItems
    $sub.Clear()
    if ($script:waitingList.Count -eq 0) {
        $none = $sub.Add('暂无待处理')
        $none.Enabled = $false
        return
    }
    foreach ($item in $script:waitingList) {
        $label = [string]$item.label
        if (-not $label) { $label = [string]$item.id }
        if ($item.reason) { $label = $label + '  ·  ' + [string]$item.reason }
        if ($label.Length -gt 60) { $label = $label.Substring(0, 60) + '…' }
        $mi = $sub.Add($label)
        $mi.Tag = [string]$item.id
        $mi.add_Click({
            param($sender, $eventArgs)
            Jump-ToWaiting ([string]$sender.Tag)
        })
    }
}

function Open-Harness {    try {
        $proc = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue |
            Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } |
            Select-Object -First 1
        if (-not $proc) { return }
        $hwnd = $proc.MainWindowHandle
        if ([TLTray.Win]::IsIconic($hwnd)) {
            [void][TLTray.Win]::ShowWindow($hwnd, 9)
        }
        try {
            $shell = New-Object -ComObject WScript.Shell
            if ($shell.AppActivate($proc.Id)) { return }
        } catch {
            # fall through to the plain Win32 call
        }
        [void][TLTray.Win]::SetForegroundWindow($hwnd)
    } catch {
        # nothing to focus
    }
}

[System.Windows.Forms.Application]::EnableVisualStyles()

$script:tray = New-Object System.Windows.Forms.NotifyIcon
$script:tray.Icon = New-LampIcon 0 0 0
$script:tray.Text = '会话红绿灯  正在连接…'
$script:tray.Visible = $true

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miWaiting = $menu.Items.Add('跳到等待中的会话')
$miCard = $menu.Items.Add('显示桌面小窗')
$miEdge = $menu.Items.Add('屏幕边缘提醒')
$miEdge.CheckOnClick = $true
$miGrace = $menu.Items.Add('熄灭前再闪')
$script:graceItems = @{}
foreach ($step in @(1, 2, 3, 5)) {
    $g = $miGrace.DropDownItems.Add(('{0} 下' -f $step))
    $g.Tag = $step
    $g.add_Click({
        param($s, $e)
        try { Invoke-Post $script:desktopUrl @{ action = 'edge-flashes'; flashes = [int]$s.Tag } | Out-Null } catch { }
        foreach ($other in $script:graceItems.Values) { $other.Checked = $false }
        $sender.Checked = $true
    })
    $script:graceItems[[int]$step] = $g
}
$script:miGrace = $miGrace
$miOpen = $menu.Items.Add('打开 Harness')
$miRead = $menu.Items.Add('全部已读')
[void]$menu.Items.Add('-')
$miQuit = $menu.Items.Add('退出托盘灯')
$miQuit.add_Click({
    # Record the dismissal with the host first; otherwise its supervisor would restart the
    # lamp ten minutes later and the menu item would look broken.
    try { Invoke-Post $script:desktopUrl @{ action = 'tray-close' } | Out-Null } catch { }
    Stop-Tray
})
$script:miWaiting = $miWaiting
$script:tray.ContextMenuStrip = $menu

$menu.add_Opening({
    Update-WaitingMenu
    # Reflect the host's own view: the process may have been restarted or switched off elsewhere.
    $data = $script:lastData
    if ($null -ne $data -and $null -ne $data.desktop -and $null -ne $data.desktop.edge) {
        $script:miEdge.Checked = [bool]$data.desktop.edge.running
        $flashes = 0
        if ($null -ne $data.desktop.edge.flashes) { $flashes = [int]$data.desktop.edge.flashes }
        foreach ($key in $script:graceItems.Keys) {
            $script:graceItems[$key].Checked = ([int]$key -eq $flashes)
        }
        $script:miGrace.Enabled = [bool]$data.desktop.edge.running
    }
})

$miCard.add_Click({ Open-Card })

# Same switch as the overlay panel and the card menu; the host persists the choice.
$script:miEdge = $miEdge
$miEdge.add_Click({
    $action = 'edge-close'
    if ($script:miEdge.Checked) { $action = 'edge' }
    try { Invoke-Post $script:desktopUrl @{ action = $action } | Out-Null } catch { }
})

$miOpen.add_Click({ Open-Harness })

$miRead.add_Click({
    try {
        Invoke-Post $script:readUrl @{ all = $true } | Out-Null
    } catch {
        # ignore
    }
})

# A single click is deferred by one double-click interval so that a double click can run its own
# action instead of doing the single-click action twice.
$script:clickTimer = New-Object System.Windows.Forms.Timer
$script:clickTimer.Interval = 260
$script:clickAction = $null
$script:suppressClicksUntil = [DateTime]::MinValue
$script:clickTimer.add_Tick({
    $script:clickTimer.Stop()
    $action = $script:clickAction
    $script:clickAction = $null
    if ($null -ne $action) {
        try { & $action } catch { }
    }
})

function Start-SingleClick([scriptblock]$action) {
    # right after a double click the second MouseClick still arrives; ignore it
    if ((Get-Date) -lt $script:suppressClicksUntil) { return }
    $script:clickAction = $action
    $script:clickTimer.Stop()
    $script:clickTimer.Start()
}

# Double click: show the always-on-top card (bring it back if it was closed) and raise the app on
# top of whatever you were doing. This is the "I want to look at things now" gesture.
function Show-CardAndApp {
    try {
        $data = Invoke-State
        $desktop = $data.desktop
        if ($desktop -and $desktop.supported -ne $false -and ($desktop.enabled -ne $false)) {
            Open-Card
        }
    } catch {
        # state not reachable; the app is still worth raising
    }
    Open-Harness
}

$script:tray.add_MouseClick({
    param($sender, $eventArgs)
    if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        Start-SingleClick {
            # 1) if the always-on-top card was closed, bring it back
            try {
                $data = Invoke-State
                $desktop = $data.desktop
                if ($desktop -and -not $desktop.running -and $desktop.supported -ne $false) {
                    Open-Card
                }
            } catch {
                # state not reachable; still try to raise the app
            }
            # 2) if something is waiting for the user, land on it so the card shows again
            if ($script:waitingList.Count -gt 0) {
                Jump-ToWaiting ([string]$script:waitingList[0].id)
            } else {
                Open-Harness
            }
        }
    }
})

$script:tray.add_MouseDoubleClick({
    param($sender, $eventArgs)
    if ($eventArgs.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
        # cancel the pending single-click action so a double click does not jump somewhere first
        $script:clickTimer.Stop()
        $script:clickAction = $null
        $script:suppressClicksUntil = (Get-Date).AddMilliseconds(400)
        Show-CardAndApp
    }
})

function Stop-Tray {
    if ($script:stopping) { return }
    $script:stopping = $true
    try { $script:timer.Stop() } catch { }
    try {
        $script:tray.Visible = $false
        $script:tray.Dispose()
    } catch { }
    try { [System.Windows.Forms.Application]::Exit() } catch { }
}

$miQuit.add_Click({ Stop-Tray })

$script:timer = New-Object System.Windows.Forms.Timer
$script:timer.Interval = [Math]::Max(500, $RefreshMs)
$script:timer.add_Tick({
    if ($script:stopping) { return }

    try {
        $data = Invoke-State
        $script:failures = 0
        $script:lastData = $data
    } catch {
        # The host is gone (or restarting): three misses in a row and the lamp disappears.
        # During the host's own boot the web server is briefly unreachable; quitting then is
        # how the lamp used to vanish until the next restart, so wait out a grace window.
        $script:failures = $script:failures + 1
        $uptime = ((Get-Date) - $script:bootAt).TotalSeconds
        # Ten misses, and only after 90 s of runtime: a slow poll on a busy host is not a dead
        # host, and quitting on three of them is how the lamp used to vanish mid-session.
        if ($script:failures -ge 10 -and $uptime -gt 90) {
            Stop-Tray
            exit 4
        }
        return
    }

    $summary = $data.summary
    if (-not $summary) { return }
    $waiting = [int]$summary.waiting
    $errorCount = [int]$summary.error
    $anomaly = [int]$summary.anomaly
    $running = [int]$summary.running
    $unread = [int]$summary.unread

    # Sessions blocked on the user, oldest first - what a left click jumps to.
    $list = @()
    foreach ($item in @($data.sessions)) {
        if (-not $item) { continue }
        $w = $item.waiting
        if (-not ($item.state -eq 'waiting' -or $w)) { continue }
        $kind = ''
        if ($w) { $kind = [string]$w.kind }
        $reason = '需要您确认'
        if ($kind -eq 'approval') { $reason = '等待批准' }
        elseif ($kind -eq 'plan') { $reason = '计划待批准' }
        elseif ($kind -eq 'permission') { $reason = '需要授权' }
        $since = 0.0
        if ($w -and $w.since) { $since = [double]$w.since }
        $list += [pscustomobject]@{
            id = [string]$item.id
            label = [string]$item.label
            reason = $reason
            since = $since
        }
    }
    $script:waitingList = @($list | Sort-Object -Property since)

    $sig = '{0}{1}{2}' -f ([int]($waiting + $errorCount + $anomaly -gt 0)), ([int]($running -gt 0)), ([int]($unread -gt 0))
    if ($sig -ne $script:iconSig) {
        $old = $script:tray.Icon
        $script:tray.Icon = New-LampIcon ($waiting + $errorCount + $anomaly) $running $unread
        $script:iconSig = $sig
        if ($old) { try { $old.Dispose() } catch { } }
    }

    $parts = @()
    if ($waiting -gt 0) { $parts += ('待确认 ' + $waiting) }
    if ($errorCount -gt 0) { $parts += ('出错 ' + $errorCount) }
    if ($anomaly -gt 0) { $parts += ('异常 ' + $anomaly) }
    if ($running -gt 0) { $parts += ('运行 ' + $running) }
    if ($unread -gt 0) { $parts += ('完成 ' + $unread) }
    if ($parts.Count -eq 0) {
        $text = '会话红绿灯  全部空闲'
    } else {
        $text = '会话红绿灯  ' + ($parts -join ' · ')
    }
    if ($text.Length -gt 63) { $text = $text.Substring(0, 63) }
    $script:tray.Text = $text
})

$script:timer.Start()
$null = $script:timer
[System.Windows.Forms.Application]::Run()
