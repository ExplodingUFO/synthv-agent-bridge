# Windows PowerShell 5.1. The caller supplies one UTF-8 JSON object on stdin.
# No UI fallback: the user must already have the desired Render Panel open.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest

function Test-LeafName([string]$Name) {
    return ($Name.Length -ge 1 -and $Name.Length -le 255 -and
        $Name -ceq $Name.Trim() -and -not $Name.EndsWith('.') -and
        $Name -notmatch '[\p{Cc}<>:"/\\|?*]' -and
        $Name -notmatch '^(CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3]) *(\.|$)')
}

# Lexical only. Never resolve a provider, access a share, or open a project.
function Get-LocalPath([string]$Path) {
    if ($Path -notmatch '^[A-Za-z]:[\\/]') { return $null }
    $local = $Path.Replace('/', '\')
    if ($local.Length -gt 3 -and $local.EndsWith('\')) {
        $local = $local.Substring(0, $local.Length - 1)
    }
    if ($local.Length -gt 3) {
        foreach ($part in $local.Substring(3).Split('\')) {
            if (-not (Test-LeafName $part)) { return $null }
        }
    }
    return $local
}

function Test-RenderTitle([string]$Title, [string]$FileName) {
    $suffix = ' - ' + $FileName
    return ($Title.StartsWith('Synthesizer V Studio 2 Pro', [StringComparison]::Ordinal) -and
        ($Title.EndsWith($suffix, [StringComparison]::Ordinal) -or
         $Title.EndsWith($suffix + '*', [StringComparison]::Ordinal)))
}

function Get-RenderWindow($Request) {
    $script:failure = 'RENDER_DRIVER_UNAVAILABLE'
    $instances = [Diagnostics.Process]::GetProcessesByName('synthv-studio')
    if ($instances.Length -ne 1) { throw 'process' }
    $app = $instances[0]
    $product = 'Synthesizer V Studio 2 Pro'
    if ($app.MainModule.FileVersionInfo.ProductName -cne $product -or
        $app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'product' }

    $script:failure = 'RENDER_TARGET_MISMATCH'
    $title = $app.MainWindowTitle
    if (-not (Test-RenderTitle $title ([IO.Path]::GetFileName($Request.projectFile)))) { throw 'title' }

    $window = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    if ($window.Current.ProcessId -ne $app.Id -or -not $window.Current.IsEnabled -or
        $window.Current.IsOffscreen -or $window.Current.Name -cne $title) { throw 'window' }

    # Require keyboard focus inside this window, never a modal/owned window.
    $node = [Windows.Automation.AutomationElement]::FocusedElement
    $walker = [Windows.Automation.TreeWalker]::RawViewWalker
    for ($depth = 0; $depth -lt 64 -and $null -ne $node; $depth++) {
        if ($node.Current.ProcessId -ne $app.Id) { break }
        if ([Windows.Automation.Automation]::Compare($node, $window)) { return $window }
        if ($node.Current.ControlType -eq [Windows.Automation.ControlType]::Window) { break }
        $node = $walker.GetParent($node)
    }
    throw 'inactive'
}

function Get-PanelControls($Window) {
    # Filter in UIA before fetching properties from a potentially large project.
    $types = [Windows.Automation.ControlType]::Edit, [Windows.Automation.ControlType]::CheckBox,
        [Windows.Automation.ControlType]::Button, [Windows.Automation.ControlType]::Window
    $conditions = foreach ($type in $types) {
        [Windows.Automation.PropertyCondition]::new(
            [Windows.Automation.AutomationElement]::ControlTypeProperty, $type)
    }
    $filter = [Windows.Automation.OrCondition]::new([Windows.Automation.Condition[]]$conditions)
    $items = $Window.FindAll([Windows.Automation.TreeScope]::Descendants, $filter)
    $ownerId = $Window.Current.ProcessId
    foreach ($item in $items) {
        $info = $item.Current
        if ($info.IsOffscreen -or -not $info.IsControlElement) { continue }
        $kind = $info.ControlType.ProgrammaticName
        if ($kind -eq 'ControlType.Window') { throw 'dialog' }
        if ($kind -notin 'ControlType.Edit', 'ControlType.CheckBox', 'ControlType.Button') { continue }
        if ($info.ProcessId -ne $ownerId -or $info.IsPassword) { throw 'control' }
        [pscustomobject]@{
            Kind = $kind
            Name = $info.Name
            Enabled = $info.IsEnabled
            Element = $item
        }
    }
}

function Get-ControlPattern($Control) {
    if ($Control.Kind -eq 'ControlType.Edit') {
        return $Control.Element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
    }
    return $Control.Element.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
}

function Get-BypassState($Control) {
    $toggle = $null
    if (-not $Control.Element.TryGetCurrentPattern(
        [Windows.Automation.TogglePattern]::Pattern, [ref]$toggle)) { return $null }
    switch ($toggle.Current.ToggleState.ToString()) {
        'On' { return $true }
        'Off' { return $false }
        default { return $null }
    }
}

function Get-RenderPanel($Window, [string]$Folder) {
    $script:failure = 'RENDER_PANEL_UNAVAILABLE'
    $controls = @(Get-PanelControls $Window)
    $translated = [Regex]::Unescape('\u5bfc\u51fa\u4e3a\u6587\u4ef6')
    $buttons = @($controls | Where-Object {
        $_.Kind -eq 'ControlType.Button' -and
            ('Bounce to Files'.Equals($_.Name) -or $translated.Equals($_.Name))
    })
    if ($buttons.Count -ne 1 -or -not $buttons[0].Enabled) { throw 'button' }
    $button = $buttons[0]
    $edits = @()
    $checks = @()
    foreach ($control in $controls) {
        if ($control -eq $button) { break }
        if ($control.Kind -eq 'ControlType.Edit') {
            $edits += $control
            $checks = @()
        } elseif ($control.Kind -eq 'ControlType.CheckBox') {
            $checks += $control
        }
    }
    if ($edits.Count -lt 2) { throw 'edits' }
    $values = @()
    $matchesFolder = @()
    for ($i = 0; $i -lt $edits.Count; $i++) {
        $value = Get-ControlPattern $edits[$i]
        $values += $value
        if ($Folder.Equals((Get-LocalPath $value.Current.Value), [StringComparison]::Ordinal)) {
            $matchesFolder += $i
        }
    }
    if ($matchesFolder.Count -eq 0) {
        $script:failure = 'RENDER_TARGET_MISMATCH'
        throw 'folder'
    }
    if ($matchesFolder.Count -ne 1 -or $matchesFolder[0] -ne ($edits.Count - 2) -or
        -not $edits[-1].Enabled -or $values[-1].Current.IsReadOnly) { throw 'layout' }

    # A directory-like value is never a safe candidate for the filename field.
    if ($values[-1].Current.Value -match '[:\\/]') { throw 'filename' }

    $gain = @($checks | Where-Object { $_.Name -in 'Bypass Gain and Pan', 'Bypass Gain/Pan' })
    $effects = @($checks | Where-Object { $_.Name -eq 'Bypass Effects' })
    # Windows PowerShell 5.1 cannot parse consecutive inline if expressions
    # in a hashtable literal. Preserve unknown states as null.
    $bypassGain = $null
    $bypassEffects = $null
    if ($gain.Count -eq 1) { $bypassGain = Get-BypassState $gain[0] }
    if ($effects.Count -eq 1) { $bypassEffects = Get-BypassState $effects[0] }
    return @{
        Folder = $values[-2]
        Filename = $values[-1]
        Button = Get-ControlPattern $button
        BypassGain = $bypassGain
        BypassEffects = $bypassEffects
    }
}

function Invoke-RenderRequest($Request) {
    $window = Get-RenderWindow $Request
    $panel = Get-RenderPanel $window $Request.folder
    if (-not $window.Equals((Get-RenderWindow $Request))) { throw 'window changed' }
    if ($Request.mode.Equals('render')) {
        $script:failure = 'RENDER_TRIGGER_FAILED'
        $panel.Filename.SetValue($Request.prefix)
        # Editing can rebuild the panel or change which action is enabled.
        $panel = Get-RenderPanel $window $Request.folder
        $script:failure = 'RENDER_TARGET_MISMATCH'
        if (-not $Request.prefix.Equals($panel.Filename.Current.Value, [StringComparison]::Ordinal) -or
            -not $Request.folder.Equals((Get-LocalPath $panel.Folder.Current.Value), [StringComparison]::Ordinal) -or
            -not $window.Equals((Get-RenderWindow $Request))) {
            throw 'readback'
        }
        $script:failure = 'RENDER_TRIGGER_FAILED'
        # A provider can throw after dispatch. Never retry an uncertain bounce.
        $script:triggered = $true
        $panel.Button.Invoke()
    }
    return @{
        ok = $true
        triggered = $script:triggered
        bypassGain = $panel.BypassGain
        bypassEffects = $panel.BypassEffects
    }
}

$script:triggered = $false
$script:failure = 'RENDER_TARGET_MISMATCH'
try {
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false, $true), $false)
    $raw = $reader.ReadToEnd()
    if ($raw -notmatch '^\s*\{') { throw 'object' }
    $request = ConvertFrom-Json -InputObject $raw
    foreach ($key in 'projectFile', 'folder', 'prefix', 'mode') {
        if ($request.$key -isnot [string]) { throw 'input' }
    }
    if ((-not $request.mode.Equals('inspect') -and -not $request.mode.Equals('render')) -or -not (Test-LeafName $request.prefix) -or
        $request.projectFile -notmatch '[^\\/]\.svp\z') { throw 'request' }
    $request.projectFile = Get-LocalPath $request.projectFile
    $request.folder = Get-LocalPath $request.folder
    if (-not $request.projectFile -or -not $request.folder) { throw 'path' }

    $script:failure = 'RENDER_DRIVER_UNAVAILABLE'
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $response = Invoke-RenderRequest $request
} catch {
    # UIA can wrap E_ACCESSDENIED in a method invocation exception.
    $cause = $_.Exception.GetBaseException()
    if (-not $script:triggered -and ($cause -is [UnauthorizedAccessException] -or
        $cause -is [Security.SecurityException] -or $cause.HResult -eq -2147024891)) {
        $script:failure = 'RENDER_DRIVER_UNAVAILABLE'
    }
    $response = @{ ok = $false; code = $script:failure; triggered = $script:triggered }
}
[Console]::WriteLine((ConvertTo-Json -InputObject $response -Compress))
