param(
    [string]$BaseUrl = 'http://127.0.0.1:3080/api/traffic-light/state',
    [int]$RefreshMs = 1000,
    # How far the glow reaches in from each edge, in physical pixels.
    [int]$Thickness = 140,
    # How many more blinks to show after the user touches the mouse or the keyboard. Counting
    # blinks instead of seconds keeps the rhythm honest: you always see whole pulses, never a
    # pulse cut in half.
    [int]$Flashes = 2,
    [double]$Opacity = 1.0,
    # DSH 0.3 refuses cookie-less route calls; the host passes the shared token on the command line.
    [string]$Token = ''
)

# Screen-edge alert for DeepSeek Harness sessions.
# Four click-through gradient strips (one per screen edge) that breathe:
#   green — a session finished and you have not looked at it yet
#   red   — a session is waiting on you (approval / question / plan / permission) or failed
# The glow stops a moment after any mouse or keyboard activity, so it never becomes noise
# while you are already at the keyboard — but never before it has been visible for MinFlashMs.
# Every new completion (or a jump in the count of waiting sessions) starts it again.

$ErrorActionPreference = 'Stop'

# Startup failures must not vanish into a hidden stdout pipe.
trap {
    try {
        $dir = Join-Path $env:LOCALAPPDATA 'dsh-traffic-light'
        if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        $text = "---- $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') pid=$PID`n" + ($_ | Out-String)
        [System.IO.File]::AppendAllText((Join-Path $dir 'edge-error.log'), $text, [System.Text.Encoding]::UTF8)
    } catch {
        # never let logging mask the original failure
    }
    exit 1
}

# Single instance. Exit code 3 means "someone else owns it, retry": a plugin reload kills the
# old process, and the new one must outlive that teardown instead of giving up immediately.
$createdNew = $false
$script:mutex = New-Object System.Threading.Mutex($true, 'Local\dsh-traffic-light-edge', [ref]$createdNew)
if (-not $createdNew) {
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

Add-Type -AssemblyName PresentationFramework
Add-Type -AssemblyName PresentationCore
Add-Type -AssemblyName WindowsBase

Add-Type -Namespace TLEdge -Name Native -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)]
public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
[DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
[DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hwnd);
[DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hwnd, IntPtr dc);
[DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr dc, int index);
[DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll", EntryPoint = "GetWindowLong")] public static extern int GetWindowLong(IntPtr hwnd, int index);
[DllImport("user32.dll", EntryPoint = "SetWindowLong")] public static extern int SetWindowLong(IntPtr hwnd, int index, int value);
[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
[DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int cmd);
'@

$WS_EX_TRANSPARENT = 0x00000020
$WS_EX_TOOLWINDOW = 0x00000080
$WS_EX_LAYERED = 0x00080000
$WS_EX_NOACTIVATE = 0x08000000
$SWP_NOSIZE = 0x0001
$SWP_NOMOVE = 0x0002
$SWP_NOZORDER = 0x0004
$SWP_NOACTIVATE = 0x0010

$script:colors = @{ green = '#3FB950'; red = '#F85149' }
$script:pulse = @{
    green = @{ dim = 0.16; bright = 0.72 }
    red = @{ dim = 0.22; bright = 0.86 }
}

function Get-Scale {
    $dc = [TLEdge.Native]::GetDC([IntPtr]::Zero)
    try {
        $dpi = [TLEdge.Native]::GetDeviceCaps($dc, 88)
    } finally {
        [void][TLEdge.Native]::ReleaseDC([IntPtr]::Zero, $dc)
    }
    if ($dpi -le 0) { return 1.0 }
    return $dpi / 96.0
}

# Milliseconds of the last system-wide mouse or keyboard input, from the same clock as the
# 60 ms UI tick. -1 when Windows refuses to answer (never on a normal desktop).
function Get-InputTick {
    $info = New-Object 'TLEdge.Native+LASTINPUTINFO'
    $info.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf([type]'TLEdge.Native+LASTINPUTINFO')
    if ([TLEdge.Native]::GetLastInputInfo([ref]$info)) { return [int64]$info.dwTime }
    return -1
}

function New-GlowBrush([string]$edge, [string]$hex) {
    $base = [System.Windows.Media.ColorConverter]::ConvertFromString($hex)
    $brush = New-Object System.Windows.Media.LinearGradientBrush
    switch ($edge) {
        'top' { $brush.StartPoint = New-Object System.Windows.Point(0.5, 0); $brush.EndPoint = New-Object System.Windows.Point(0.5, 1) }
        'bottom' { $brush.StartPoint = New-Object System.Windows.Point(0.5, 1); $brush.EndPoint = New-Object System.Windows.Point(0.5, 0) }
        'left' { $brush.StartPoint = New-Object System.Windows.Point(0, 0.5); $brush.EndPoint = New-Object System.Windows.Point(1, 0.5) }
        'right' { $brush.StartPoint = New-Object System.Windows.Point(1, 0.5); $brush.EndPoint = New-Object System.Windows.Point(0, 0.5) }
    }
    $stops = @(
        @{ offset = 0.0; alpha = 0.95 },
        @{ offset = 0.22; alpha = 0.62 },
        @{ offset = 0.55; alpha = 0.22 },
        @{ offset = 1.0; alpha = 0.0 }
    )
    foreach ($stop in $stops) {
        $color = [System.Windows.Media.Color]::FromArgb([byte][Math]::Round($stop.alpha * 255), $base.R, $base.G, $base.B)
        $gradient = New-Object System.Windows.Media.GradientStop
        $gradient.Color = $color
        $gradient.Offset = $stop.offset
        [void]$brush.GradientStops.Add($gradient)
    }
    return $brush
}

function Set-ClickThrough($win) {
    try {
        $helper = New-Object System.Windows.Interop.WindowInteropHelper($win)
        $handle = $helper.Handle
        if ($handle -eq [IntPtr]::Zero) { return }
        $style = [TLEdge.Native]::GetWindowLong($handle, -20)
        $wanted = $style -bor $WS_EX_TRANSPARENT -bor $WS_EX_LAYERED -bor $WS_EX_NOACTIVATE -bor $WS_EX_TOOLWINDOW
        if ($wanted -ne $style) { [void][TLEdge.Native]::SetWindowLong($handle, -20, $wanted) }
    } catch {
        # A window we cannot restyle is still only a visual: it never receives input on purpose.
    }
}

function New-Strip([string]$edge, [double]$x, [double]$y, [double]$w, [double]$h) {
    $win = New-Object System.Windows.Window
    $win.WindowStyle = 'None'
    $win.AllowsTransparency = $true
    $win.Background = [System.Windows.Media.Brushes]::Transparent
    $win.Topmost = $true
    $win.ShowInTaskbar = $false
    $win.ShowActivated = $false
    $win.ResizeMode = 'NoResize'
    $win.WindowStartupLocation = 'Manual'
    $win.Focusable = $false
    $win.IsHitTestVisible = $false
    $win.Left = $x
    $win.Top = $y
    $win.Width = $w
    $win.Height = $h
    $win.Opacity = 0
    $rect = New-Object System.Windows.Shapes.Rectangle
    $rect.Fill = New-GlowBrush $edge $script:colors.green
    $rect.IsHitTestVisible = $false
    $win.Content = $rect
    $win.Add_SourceInitialized({ param($s, $e) Set-ClickThrough $s })
    return @{ window = $win; rect = $rect; edge = $edge }
}

# ---------------------------------------------------------------- build strips

$script:scale = Get-Scale
[void][TLEdge.Native]::SetProcessDPIAware()

$vx = [TLEdge.Native]::GetSystemMetrics(76)
$vy = [TLEdge.Native]::GetSystemMetrics(77)
$vw = [TLEdge.Native]::GetSystemMetrics(78)
$vh = [TLEdge.Native]::GetSystemMetrics(79)
if ($vw -le 0 -or $vh -le 0) { $vw = 1920; $vh = 1080; $vx = 0; $vy = 0 }
$th = [int][Math]::Max(40, [Math]::Min(400, $Thickness))
if ($th * 2 -gt $vh) { $th = [int][Math]::Floor($vh / 2) }
if ($th * 2 -gt $vw) { $th = [int][Math]::Floor($vw / 2) }

$scale = $script:scale
$specs = @(
    @{ edge = 'top'; x = $vx; y = $vy; w = $vw; h = $th },
    @{ edge = 'bottom'; x = $vx; y = ($vy + $vh - $th); w = $vw; h = $th },
    @{ edge = 'left'; x = $vx; y = $vy; w = $th; h = $vh },
    @{ edge = 'right'; x = ($vx + $vw - $th); y = $vy; w = $th; h = $vh }
)

$script:strips = @()
foreach ($spec in $specs) {
    $strip = New-Strip $spec.edge ($spec.x / $scale) ($spec.y / $scale) ($spec.w / $scale) ($spec.h / $scale)
    $script:strips += $strip
}

# ---------------------------------------------------------------- http helpers

$script:stateUrl = $BaseUrl.TrimEnd('/')
$script:pollUrl = "$script:stateUrl`?who=edge&pid=$PID"

function Invoke-State {
    $request = [System.Net.WebRequest]::Create($script:pollUrl)
    $request.Proxy = $null
    $request.Timeout = 4000
    if ($Token) { $request.Headers['x-traffic-light-token'] = $Token }
    $response = $request.GetResponse()
    try {
        $stream = $response.GetResponseStream()
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
        $text = $reader.ReadToEnd()
        $reader.Dispose()
    } finally {
        $response.Dispose()
    }
    return ($text | ConvertFrom-Json)
}

# ---------------------------------------------------------------- flash engine

$script:flashing = $false
$script:flashMode = 'none'
$script:phase = 0.0
$script:dismissIn = $null
$script:flashTimer = $null
$script:inputBase = -1
$script:mode = 'none'
$script:prevRed = 0
$script:prevGreen = 0
$script:primed = $false
$script:bornAt = Get-Date
$script:failures = 0
$script:lastPoll = (Get-Date).AddSeconds(-60)
$script:shown = $false
# Graceful stop: instead of vanishing mid-breath, run the current breath to its darkest point
# and fade out from there.
$script:finishing = $false
$script:finishAt = $null
$script:fadeStart = $null
$script:fadeMs = 420
$script:phaseTotal = 0.0
# Radians per 60 ms tick: one full breath takes 2*pi/0.377 ticks ~= 1.0 s, so "2 more blinks"
# means about two seconds and the rhythm stays brisk enough for an alert.
$script:step = 0.377

function Show-Strips {
    if ($script:shown) { return }
    foreach ($strip in $script:strips) {
        $strip.window.Show()
        Set-ClickThrough $strip.window
    }
    $script:shown = $true
}

function Hide-Strips {
    if (-not $script:shown) { return }
    foreach ($strip in $script:strips) {
        $strip.window.Hide()
        $strip.window.Opacity = 0
    }
    $script:shown = $false
}

function Set-StripsColor([string]$mode) {
    $hex = $script:colors[$mode]
    if (-not $hex) { return }
    foreach ($strip in $script:strips) {
        $strip.rect.Fill = New-GlowBrush $strip.edge $hex
        $strip.window.Visibility = 'Visible'
    }
    # Topmost has to be re-asserted: another topmost window appearing later would cover us.
    foreach ($strip in $script:strips) {
        $strip.window.Topmost = $false
        $strip.window.Topmost = $true
    }
}

function Start-Flash([string]$mode) {
    $script:flashMode = $mode
    $script:flashing = $true
    $script:finishing = $false
    $script:finishAt = $null
    $script:fadeStart = $null
    $script:phase = 0.0
    $script:phaseTotal = 0.0
    $script:dismissIn = $null
    $script:inputBase = Get-InputTick
    $script:flashTimer = [System.Diagnostics.Stopwatch]::StartNew()
    # Smooth while it matters, cheap the rest of the day.
    $script:tick.Interval = [TimeSpan]::FromMilliseconds(60)
    Set-StripsColor $mode
    Show-Strips
}

# Ask the glow to go away — but let the breath that is already on screen finish first.
# blinks = how many peaks to still show before the fade (0 = just finish this breath).
function Set-FinishTarget([int]$blinks) {
    $twoPi = 2 * [Math]::PI
    $p = $script:phaseTotal
    if ($blinks -le 0) {
        # sin(phase) = -1 is the darkest frame of the breath; get there, then fade.
        $trough = 1.5 * [Math]::PI
        $delta = $trough - ($p % $twoPi)
        if ($delta -le 0) { $delta += $twoPi }
        $script:finishAt = $p + $delta
        return
    }
    # sin(phase) = +1 is the brightest frame: count that many peaks from now on.
    $peak = 0.5 * [Math]::PI
    $k = [Math]::Ceiling(($p - $peak) / $twoPi)
    if ($k -lt 0) { $k = 0 }
    $first = $peak + $twoPi * $k
    while ($first -le $p) { $first += $twoPi }
    $last = $first + $twoPi * ($blinks - 1)
    # Stop on the dark frame that follows the last counted peak: the fade starts from there.
    $script:finishAt = $last + [Math]::PI
}

function Request-Stop {
    if (-not $script:flashing) { return }
    if ($script:finishing) { return }
    $script:finishing = $true
    $script:dismissIn = $null
    Set-FinishTarget 0
}

function Begin-Dismiss {
    if ($script:finishing) { return }
    $script:finishing = $true
    Set-FinishTarget ([Math]::Max(1, $Flashes))
}

function Stop-Flash {
    $script:flashing = $false
    $script:dismissIn = $null
    $script:flashTimer = $null
    $script:tick.Interval = [TimeSpan]::FromMilliseconds(400)
    Hide-Strips
}

function Step-Flash {
    if (-not $script:flashing) { return }

    if (-not $script:finishing) {
        # Any input that arrives while glowing triggers the countdown — counted in blinks, so a
        # pulse is never cut in half. Input that happened before we started glowing is the
        # baseline, so an alert never dismisses itself instantly.
        if ($null -eq $script:dismissIn) {
            $tick = Get-InputTick
            if ($tick -ge 0 -and $tick -ne $script:inputBase) {
                $script:dismissIn = $script:flashTimer.ElapsedMilliseconds
                Begin-Dismiss
            }
        }
    }

    $tuning = $script:pulse[$script:flashMode]
    if (-not $tuning) { return }
    $script:phase += $script:step
    $script:phaseTotal += $script:step
    $wave = 0.5 + 0.5 * [Math]::Sin($script:phase)
    $alpha = $tuning.dim + ($tuning.bright - $tuning.dim) * $wave
    if ($Opacity -gt 0) { $alpha = $alpha * [Math]::Min(1.0, $Opacity) }

    if ($script:finishing) {
        if ($null -eq $script:fadeStart -and $script:phaseTotal -ge $script:finishAt) {
            # Darkest frame reached: start the short fade from here, so the light never blinks
            # out at full brightness.
            $script:fadeStart = $script:flashTimer.ElapsedMilliseconds
        }
        if ($null -ne $script:fadeStart) {
            $elapsed = $script:flashTimer.ElapsedMilliseconds - $script:fadeStart
            $left = 1.0 - ($elapsed / $script:fadeMs)
            if ($left -le 0) {
                Stop-Flash
                return
            }
            $alpha = $alpha * $left
        }
    }

    foreach ($strip in $script:strips) {
        if ($strip.window.IsVisible) { $strip.window.Opacity = $alpha }
    }
}

function Update-Alert($data) {
    $summary = $data.summary
    $red = 0
    $green = 0
    if ($summary) {
        $red = [int]$summary.waiting + [int]$summary.error
        $green = [int]$summary.unread
    }

    $mode = 'none'
    if ($red -gt 0) { $mode = 'red' }
    elseif ($green -gt 0) { $mode = 'green' }

    $old = $script:mode
    $trigger = $false
    if ($script:primed) {
        if ($mode -ne 'none') {
            if ($mode -ne $old) {
                $trigger = $true
            } elseif ($mode -eq 'red' -and $red -gt $script:prevRed) {
                $trigger = $true
            } elseif ($mode -eq 'green' -and $green -gt $script:prevGreen) {
                $trigger = $true
            }
        }
    } elseif ($mode -eq 'red') {
        # On the very first poll only a standing "someone is waiting on you" is worth showing:
        # that is a condition, not news. Old completions stay with the card instead of nagging
        # every time the plugin reloads.
        $trigger = $true
    }
    $script:primed = $true
    $script:prevRed = $red
    $script:prevGreen = $green
    $script:mode = $mode

    if ($mode -eq 'none') {
        # The reason is gone (you answered, you clicked the light): let the current breath finish
        # and fade, rather than cutting the light off mid-pulse.
        if ($script:flashing) { Request-Stop }
        return
    }
    if ($trigger) { Start-Flash $mode }
}

# ---------------------------------------------------------------- main loop

$script:exitCode = $null

$tick = New-Object System.Windows.Threading.DispatcherTimer
$tick.Interval = [TimeSpan]::FromMilliseconds(400)
$tick.Add_Tick({
        try {
            $now = [DateTime]::Now
            if (($now - $script:lastPoll).TotalMilliseconds -ge $RefreshMs) {
                $script:lastPoll = $now
                $ok = $false
                try {
                    $data = Invoke-State
                    $script:failures = 0
                    $ok = $true
                    Update-Alert $data
                } catch {
                    $script:failures += 1
                }
                # 45 s of start-up tolerance: the host web server may not be listening yet
                # right after a restart, and that must not be mistaken for "nothing to show".
                if (-not $ok -and $script:failures -ge 10 -and (($now - $script:bornAt).TotalSeconds -gt 90)) {
                    $script:exitCode = 4
                    [System.Windows.Threading.Dispatcher]::CurrentDispatcher.InvokeShutdown()
                    return
                }
            }
            Step-Flash
        } catch {
            # keep the timer alive; the next tick retries
        }
    })
$script:tick = $tick
$tick.Start()

# Warm up the hidden windows once, so the first alert appears without a creation hiccup.
foreach ($strip in $script:strips) {
    $strip.window.Show()
    Set-ClickThrough $strip.window
    $strip.window.Hide()
}

[System.Windows.Threading.Dispatcher]::Run()
if ($null -ne $script:exitCode) { exit $script:exitCode }
