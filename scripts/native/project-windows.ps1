# Windows PowerShell 5.1. Only UI Automation patterns on the verified instance.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version Latest
$product = 'Synthesizer V Studio 2 Pro'
$blankTitles = $product, "$product - Untitled", ($product + ' - ' + [Regex]::Unescape('\u672a\u547d\u540d'))
$operations = 'inspect', 'open', 'new', 'save', 'saveAs', 'close'

function Read-ProjectRequest([string]$Raw) {
    if ($Raw -notmatch '^\s*\{') { throw 'object' }
    $inputObject = ConvertFrom-Json -InputObject $Raw
    $request = @{ pid = $null; expectedTitle = $null; filePath = $null }
    foreach ($property in $inputObject.PSObject.Properties) {
        $value = $property.Value
        switch -CaseSensitive ($property.Name) {
            'pid' {
                if (($value -isnot [int] -and $value -isnot [long]) -or
                    $value -lt 1 -or $value -gt [int]::MaxValue) { throw 'pid' }
            }
            'operation' { if ($value -isnot [string] -or !($operations.Contains($value))) { throw 'operation' } }
            'expectedTitle' {
                if ($value -isnot [string] -or [string]::IsNullOrWhiteSpace($value) -or
                    $value.Contains([char]0)) { throw 'title' }
            }
            'filePath' {
                # Validate lexically before any local metadata checks.
                if ($value -isnot [string] -or $value -cnotmatch '^[A-Za-z]:[\\/]' -or
                    $value -notmatch '[^\\/]\.svp\z') { throw 'path' }
                $value = $value.Replace('/', '\')
                foreach ($part in $value.Substring(3).Split('\')) {
                    if (!$part -or $part.Length -gt 255 -or !$part.Equals($part.Trim()) -or
                        $part.EndsWith('.') -or $part -match '[\p{Cc}<>:"/\\|?*]' -or
                        $part -match '^(CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3]) *(\.|$)') {
                        throw 'component'
                    }
                }
            }
            default { throw 'unknown property' }
        }
        $request[$property.Name] = $value
    }
    if (!$request.operation -or ($request.operation -cne 'inspect' -and
        (!$request.pid -or !$request.expectedTitle)) -or
        (($request.operation -cin 'open','saveAs') -ne [bool]$request.filePath)) { throw 'request' }
    return $request
}

function Get-DriveKind($Root) {
    return [IO.DriveInfo]::new($Root).DriveType.ToString()
}

function Get-EntryAttributes($Path) {
    return [IO.File]::GetAttributes($Path)
}

function Get-EntryStamp($Path, $Directory) {
    if ($Directory) { return [IO.DirectoryInfo]::new($Path).CreationTimeUtc.Ticks }
    $file = [IO.FileInfo]::new($Path)
    return $file.CreationTimeUtc.Ticks, $file.LastWriteTimeUtc.Ticks, $file.Length
}

function Get-EntryMetadata($Path) {
    # Only an absent leaf can authorize Save As. Access errors and missing
    # directories must propagate. Never follow links or open a file stream.
    try { $attributes = Get-EntryAttributes $Path }
    catch [IO.FileNotFoundException] { return $null }
    if ($null -eq $attributes -or
        ($attributes -band ([IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Device))) {
        throw 'unsafe entry'
    }
    $directory = $attributes.HasFlag([IO.FileAttributes]::Directory)
    return @{ Directory = $directory; Stamp = Get-EntryStamp $Path $directory }
}

function Get-PathStamp($Request) {
    $script:failure = 'PROJECT_TARGET_MISMATCH'
    $path = $Request.filePath
    $root = $path.Substring(0, 3)
    if ((Get-DriveKind $root) -notin 'Fixed','Removable','Ram') { throw 'drive' }
    # Walk from the drive root so a junction cannot redirect a later stat.
    $parent = $root
    $stamps = foreach ($component in $path.Substring(3).Split('\')) {
        $entry = Get-EntryMetadata $parent
        if (!$entry -or !$entry.Directory) { throw 'parent' }
        $entry.Stamp
        $parent = $parent.TrimEnd('\') + '\' + $component
    }
    $leaf = Get-EntryMetadata $path
    if ($Request.operation -ceq 'saveAs') {
        if ($null -ne $leaf) { throw 'occupied' }
    } else {
        if (!$leaf -or $leaf.Directory) { throw 'source' }
        $stamps = @($stamps) + $leaf.Stamp
    }
    return $stamps -join ':'
}

function Get-ProjectProcesses($TargetId) {
    if ($TargetId) { return [Diagnostics.Process]::GetProcessById($TargetId) }
    return [Diagnostics.Process]::GetProcessesByName('synthv-studio')
}

function Find-Controls($Parent, $Kind, $Scope = 'Children') {
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::$Kind)
    $Parent.FindAll([Windows.Automation.TreeScope]::$Scope, $filter)
}

function Get-Pattern($Element, $Kind) {
    $pattern = $null
    $identifier = switch ($Kind) {
        'invoke' { [Windows.Automation.InvokePattern]::Pattern }
        'value' { [Windows.Automation.ValuePattern]::Pattern }
        'window' { [Windows.Automation.WindowPattern]::Pattern }
    }
    if ($Element.TryGetCurrentPattern($identifier, [ref]$pattern)) { return $pattern }
}

function Get-ProjectRoots($TargetId) {
    $condition = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetId)
    [Windows.Automation.AutomationElement]::RootElement.FindAll(
        [Windows.Automation.TreeScope]::Children, $condition)
}

function Get-ProjectUI($App, $Handle) {
    $window = $null
    $dialogs = @()
    foreach ($root in @(Get-ProjectRoots $App.Id)) {
        $info = $root.Current
        if ($info.IsOffscreen) { continue }
        if ($info.ProcessId -ne $App.Id) { throw 'wrong process' }
        if ($info.NativeWindowHandle -eq $Handle.ToInt64()) {
            if ($window) { throw 'duplicate main' }
            $window = $root
        } elseif ($info.ClassName -ceq '#32770' -and $info.NativeWindowHandle) {
            $dialogs += $root
        } else { throw 'ambiguous top-level window' }
    }
    if (!$window) { throw 'missing main' }
    $pattern = Get-Pattern $window window
    if (!$pattern -or $pattern.Current.IsModal) { throw 'main window' }
    # UIA can expose a common dialog as a separate root or under its owner.
    # Include nested prompts so no underlying dialog is used through a prompt.
    foreach ($parent in (@($window) + $dialogs)) {
        $dialogs += @(Find-Controls $parent Window Descendants | Where-Object { !$_.Current.IsOffscreen })
    }
    return @{ Window = $window; Dialogs = $dialogs
        Blocked = $pattern.Current.WindowInteractionState.ToString() -eq 'BlockedByModalWindow' }
}

function Get-ProjectState($TargetId, $ExpectedTitle, $Handle) {
    $script:failure = 'PROJECT_DRIVER_UNAVAILABLE'
    if ($TargetId) { $script:failure = 'PROJECT_TARGET_MISMATCH' }
    $apps = @(Get-ProjectProcesses $TargetId)
    if (!$apps.Count) { throw 'missing' }
    $script:failure = 'PROJECT_TARGET_MISMATCH'
    if ($apps.Count -ne 1) { throw 'ambiguous' }
    $app = $apps[0]
    if (($TargetId -and $app.Id -ne $TargetId) -or $app.ProcessName -ine 'synthv-studio' -or
        !$product.Equals($app.MainModule.FileVersionInfo.ProductName) -or
        $app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'identity' }
    if (!$Handle) { $Handle = $app.MainWindowHandle }
    $ui = Get-ProjectUI $app $Handle
    $info = $ui.Window.Current
    $title = $app.MainWindowTitle
    # A separate native modal can temporarily be reported as the process main
    # window. Keep the originally pinned editor HWND and verify both titles.
    if ($app.MainWindowHandle -ne $Handle) {
        if (!$script:triggered -or $info.IsEnabled -or $ui.Dialogs.Count -ne 1) { throw 'main changed' }
        $popup = $ui.Dialogs[0].Current
        if ($popup.ProcessId -ne $app.Id -or $popup.ClassName -cne '#32770' -or
            $popup.NativeWindowHandle -ne $app.MainWindowHandle.ToInt64() -or
            !$title.Equals($popup.Name)) { throw 'main changed' }
        $title = $info.Name
    }
    if ((!$title.Equals($product) -and !$title.StartsWith("$product - ", [StringComparison]::Ordinal)) -or
        ($ExpectedTitle -and !$title.Equals($ExpectedTitle))) { throw 'title' }
    if ($info.ProcessId -ne $app.Id -or $info.IsOffscreen -or !$title.Equals($info.Name) -or
        $info.NativeWindowHandle -ne $Handle.ToInt64()) { throw 'window' }
    $dirty = $null
    if ($title.EndsWith('*')) { $dirty = $true }
    elseif ($blankTitles.Contains($title) -or $title -match '\.svp\z') { $dirty = $false }
    $ui.Modal = ($ui.Blocked -or !$info.IsEnabled -or $ui.Dialogs.Count -gt 0)
    $ui.Title = $title
    $ui.Dirty = $dirty
    $ui.Id = $app.Id
    $ui.Handle = $Handle
    return $ui
}

function Test-Control($Element, $Owner) {
    $info = $Element.Current
    return ($info.ProcessId -eq $Owner -and $info.IsControlElement -and
        !$info.IsOffscreen -and $info.IsEnabled -and !$info.IsPassword)
}

function Test-ProjectOperation($State, $Operation) {
    if ($Operation -cin 'open','new','close') { return ($State.Dirty -eq $false) }
    if ($Operation -ceq 'save') { return ($State.Title -match '\.svp\*?\z') }
    return $true
}

function Assert-Editor($State, $Request, [bool]$Enabled) {
    $script:failure = 'PROJECT_TARGET_MISMATCH'
    $main = $State.Window.Current
    if ($main.ProcessId -ne $Request.pid -or $main.NativeWindowHandle -ne $State.Handle.ToInt64() -or
        $main.IsOffscreen -or $main.IsEnabled -ne $Enabled -or !$Request.expectedTitle.Equals($main.Name) -or
        !(Test-ProjectOperation $State $Request.operation)) { throw 'editor changed' }
}

function Get-ProjectCommands($State) {
    # Only direct File menu commands. Never expand menus to probe capabilities.
    $commands = @{}
    if ($State.Modal) { return $commands }
    $bars = @(Find-Controls $State.Window MenuBar)
    if ($bars.Count -ne 1 -or !(Test-Control $bars[0] $State.Id)) { return $commands }
    $files = @(Find-Controls $bars[0] MenuItem | Where-Object {
        $_.Current.Name -cmatch '^(File|\u6587\u4ef6)(\(&F\))?\z'
    })
    if ($files.Count -ne 1 -or !(Test-Control $files[0] $State.Id)) { return $commands }
    $items = @(Find-Controls $files[0] MenuItem)
    foreach ($menu in @(Find-Controls $files[0] Menu)) {
        if (Test-Control $menu $State.Id) { $items += @(Find-Controls $menu MenuItem) }
    }
    $labels = @{
        open = 'Open( Project)?|\u6253\u5f00(\u5de5\u7a0b)?'
        new = 'New( Project)?|\u65b0\u5efa(\u5de5\u7a0b)?'
        save = 'Save( Project)?|\u4fdd\u5b58(\u5de5\u7a0b)?'
        saveAs = 'Save( Project)? As|\u53e6\u5b58\u4e3a'
        close = 'Close( Project)?|\u5173\u95ed(\u5de5\u7a0b)?'
    }
    foreach ($key in $labels.Keys) {
        if (!(Test-ProjectOperation $State $key)) { continue }
        $pattern = '^(' + $labels[$key] + ')(\(&[A-Z]\))?(\.\.\.|\u2026)?\z'
        $choices = @($items | Where-Object { $_.Current.Name -cmatch $pattern })
        if ($choices.Count -ne 1 -or !(Test-Control $choices[0] $State.Id)) { continue }
        $invoke = Get-Pattern $choices[0] invoke
        if ($invoke) { $commands[$key] = $invoke }
    }
    return $commands
}

function Get-FileDialog($State, $Operation, $DialogHandle) {
    $script:failure = 'PROJECT_DIALOG_PENDING'
    # Require one modal dialog in the verified process and a disabled main window.
    if ($State.Dialogs.Count -ne 1 -or $State.Window.Current.IsEnabled) { throw 'dialog' }
    $dialog = $State.Dialogs[0]
    $info = $dialog.Current
    $name = '^(Open|Open Project|\u6253\u5f00)\z'
    $action = '^(Open|\u6253\u5f00)(\(&O\))?\z'
    if ($Operation -eq 'saveAs') {
        $name = '^(Save As|Save Project As|\u53e6\u5b58\u4e3a)\z'
        $action = '^(Save|\u4fdd\u5b58)(\(&S\))?\z'
    }
    if (!(Test-Control $dialog $State.Id) -or $info.ClassName -cne '#32770' -or
        !$info.NativeWindowHandle -or ($DialogHandle -and $DialogHandle -ne $info.NativeWindowHandle) -or
        $info.Name -cnotmatch $name -or !(Get-Pattern $dialog window).Current.IsModal) { throw 'unexpected dialog' }
    # Standard common dialog cmb13 (1148) contains the filename edit. IDOK is 1.
    $boxes = @(Find-Controls $dialog ComboBox Descendants | Where-Object { $_.Current.AutomationId -eq '1148' })
    $buttons = @(Find-Controls $dialog Button Descendants | Where-Object { $_.Current.AutomationId -eq '1' })
    if ($boxes.Count -ne 1 -or $buttons.Count -ne 1 -or !(Test-Control $boxes[0] $State.Id) -or
        !(Test-Control $buttons[0] $State.Id) -or $buttons[0].Current.Name -cnotmatch $action) { throw 'controls' }
    $edits = @(Find-Controls $boxes[0] Edit Descendants)
    if ($edits.Count -ne 1 -or !(Test-Control $edits[0] $State.Id)) { throw 'edit' }
    $value = Get-Pattern $edits[0] value
    $button = Get-Pattern $buttons[0] invoke
    if (!$value -or $value.Current.IsReadOnly -or !$button) { throw 'patterns' }
    return @{ Value = $value; Button = $button; Handle = $info.NativeWindowHandle
        Window = $dialog; Name = $info.Name; Submit = $buttons[0]; Action = $action }
}

function Test-Outcome($Request, $State) {
    if ($State.Title.Equals($Request.expectedTitle)) { return $false }
    switch ($Request.operation) {
        { $_ -eq 'new' -or $_ -eq 'close' } {
            return ($State.Dirty -eq $false -and $blankTitles.Contains($State.Title))
        }
        'save' { return ($State.Dirty -eq $false -and $Request.expectedTitle.Equals($State.Title + '*')) }
        default { return $State.Title.Equals($product + ' - ' + $Request.filePath.Split('\')[-1]) }
    }
}

function Get-Result($State, $Commands) {
    $caps = @('inspect')
    foreach ($operation in $operations) {
        if ($Commands.ContainsKey($operation)) { $caps += $operation }
    }
    return @{ ok = $true; triggered = $script:triggered; pid = $State.Id; title = $State.Title
        dirty = $State.Dirty; modal = $State.Modal; capabilities = $caps }
}

function Invoke-ProjectRequest($Request) {
    $state = Get-ProjectState $Request.pid $Request.expectedTitle
    $commands = Get-ProjectCommands $state
    $op = $Request.operation
    if ($op -ceq 'inspect') { return Get-Result $state $commands }
    if ($state.Modal) { $script:failure = 'PROJECT_DIALOG_PENDING'; throw 'modal' }
    if (!(Test-ProjectOperation $state $op)) { throw 'project state' }
    if (!$commands.ContainsKey($op)) { $script:failure = 'PROJECT_DRIVER_UNAVAILABLE'; throw 'command' }
    $needsPath = ($op -ceq 'open' -or $op -ceq 'saveAs')
    if ($needsPath) { $stamp = Get-PathStamp $Request }
    $state = Get-ProjectState $Request.pid $Request.expectedTitle $state.Handle
    if ($state.Modal) { $script:failure = 'PROJECT_DIALOG_PENDING'; throw 'modal' }
    # Resolve again in case the provider rebuilt the menu during preflight.
    $commands = Get-ProjectCommands $state
    if (!$commands.ContainsKey($op)) { throw 'command changed' }
    Assert-Editor $state $Request $true

    # A provider can throw after dispatch. Never retry an uncertain action.
    $script:failure = 'PROJECT_ACTION_FAILED'
    $script:triggered = $true
    $commands[$op].Invoke()
    $submitted = $null
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Milliseconds 100
        $state = Get-ProjectState $Request.pid $null $state.Handle
        if ($state.Modal) {
            $script:failure = 'PROJECT_DIALOG_PENDING'
            if ($submitted -and $state.Dialogs.Count -eq 1 -and
                $state.Dialogs[0].Current.NativeWindowHandle -eq $submitted) {
                # The asynchronous submit may still be closing the original dialog.
                continue
            }
            if (!$needsPath) { throw 'pending' }
            if (!$state.Title.Equals($Request.expectedTitle) -or !(Test-ProjectOperation $state $op)) {
                $script:failure = 'PROJECT_TARGET_MISMATCH'
                throw 'changed'
            }
            $dialog = Get-FileDialog $state $op
            $dialog.Value.SetValue($Request.filePath)
            $state = Get-ProjectState $Request.pid $Request.expectedTitle $state.Handle
            $dialog = Get-FileDialog $state $op $dialog.Handle
            if (!$Request.filePath.Equals($dialog.Value.Current.Value)) { throw 'readback' }
            if ($stamp -cne (Get-PathStamp $Request)) { throw 'path changed' }
            Assert-Editor $state $Request $false
            $script:failure = 'PROJECT_DIALOG_PENDING'
            if (!(Test-Control $dialog.Window $Request.pid) -or !(Test-Control $dialog.Submit $Request.pid) -or
                $dialog.Window.Current.NativeWindowHandle -ne $dialog.Handle -or
                !$dialog.Name.Equals($dialog.Window.Current.Name) -or $dialog.Submit.Current.AutomationId -ne '1' -or
                $dialog.Submit.Current.Name -cnotmatch $dialog.Action -or
                !$Request.filePath.Equals($dialog.Value.Current.Value)) { throw 'dialog changed' }
            $needsPath = $false
            $submitted = $dialog.Handle
            $script:failure = 'PROJECT_ACTION_FAILED'
            $dialog.Button.Invoke()
        } elseif (!$needsPath -and (Test-Outcome $Request $state)) {
            return Get-Result $state (Get-ProjectCommands $state)
        }
    }
    if (!$state.Modal) { $script:failure = 'PROJECT_ACTION_FAILED' }
    throw 'unconfirmed'
}

$script:triggered = $false
$script:failure = 'INVALID_ARGUMENT'
$utf8 = [Text.UTF8Encoding]::new($false, $true)
try {
    $reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8, $false)
    $request = Read-ProjectRequest $reader.ReadToEnd()
    $script:failure = 'PROJECT_DRIVER_UNAVAILABLE'
    Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
    $response = Invoke-ProjectRequest $request
} catch {
    $response = @{ ok = $false; code = $script:failure; triggered = $script:triggered }
}
[Console]::OutputEncoding = $utf8
[Console]::WriteLine((ConvertTo-Json -InputObject $response -Compress))
