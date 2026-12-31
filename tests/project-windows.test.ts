import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

const driver = "scripts/native/project-windows.ps1";
const shell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const flags = ["-NoProfile", "-NonInteractive"];
const probe = spawnSync(shell, [...flags, "-Command", "exit 0"]);
const skip =
  (probe.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
    ? "PowerShell unavailable"
    : false;

test("Windows project driver uses UIA only and remains ASCII for PowerShell 5.1", () => {
  const source = readFileSync(driver, "utf8");
  assert.doesNotMatch(source, /[^\x00-\x7f]/u);
  assert.doesNotMatch(
    source,
    /SendKeys|SendInput|SendMessage|PostMessage|Clipboard|SetFocus|SetForegroundWindow|mouse_event|Invoke-Expression|Start-Process|Stop-Process|\.Kill\(|Test-Path|Get-Content|\[IO\.File\](?!::GetAttributes\()|FileStream|\.Open(Read|Write)?\(/iu,
  );
});

// Dot-source with deliberately invalid input. All host and provider boundaries
// are replaced before any valid request, including on a Windows workstation.
function simulate(body: string) {
  const result = spawnSync(
    shell,
    [
      ...flags,
      "-Command",
      `. ./${driver}\n${body}\n[Console]::WriteLine('true')`,
    ],
    { input: "{", encoding: "utf8", windowsHide: true, timeout: 15000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const lines = result.stdout.trim().split(/\r?\n/u);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line) as unknown),
    [{ ok: false, code: "INVALID_ARGUMENT", triggered: false }, true],
  );
}

test(
  "project requests require exact operation, guards and local path shape",
  { skip },
  () => {
    simulate(String.raw`
foreach ($raw in '{','[]','null','{"operation":"Open"}','{"operation":"inspect","pid":"4"}',
    '{"operation":"inspect","pid":1.2}', '{"operation":"inspect","pid":0}',
    '{"operation":"inspect","pid":2147483648}', '{"operation":"inspect","force":true}',
    '{"operation":"save","expectedTitle":"X"}','{"operation":"close","pid":4}',
    '{"operation":"new","pid":4,"expectedTitle":" "}', '{"operation":"open","pid":4,"expectedTitle":"X"}',
    '{"operation":"saveAs","pid":4,"expectedTitle":"X","filePath":"C:/dir/../a.svp"}',
    '{"operation":"open","pid":4,"expectedTitle":"X","filePath":"//host/share/a.svp"}',
    '{"operation":"open","pid":4,"expectedTitle":"X","filePath":"C:/NUL.svp"}',
    '{"operation":"open","pid":4,"expectedTitle":"X","filePath":"C:/a.txt"}') {
    try { $null = Read-ProjectRequest $raw } catch { continue }
    throw "unexpected acceptance: $raw"
}
$valid = Read-ProjectRequest '{"operation":"saveAs","pid":4,"expectedTitle":"X","filePath":"C:/[x].svp"}'
if ($valid.filePath -cne 'C:\[x].svp') { throw 'normalization' }
`);
  },
);

const fixture = String.raw`
function Start-Sleep {}
function Get-DriveKind($Root) {
    if ($Root -cne 'C:\') { throw 'root' }
    if ($script:scenario -eq 'network') { return 'Network' }
    return 'Fixed'
}
function Get-EntryStamp($Path, $Directory) {
    if ($Directory) {
        if ($script:writes -and $script:scenario -eq 'parent-change' -and $Path -ceq 'C:\music') { return 12 }
        return 11
    }
    if ($script:writes -and $script:scenario -eq 'modified') { return 12,14,15 }
    return 12,13,15
}
function Get-EntryAttributes($Path) {
    $late = $script:writes -gt 0
    if ($Path -ceq 'C:\') { return [IO.FileAttributes]::Directory }
    if ($Path -ceq 'C:\music') {
        $script:parents++
        if ($late) {
            switch ($script:scenario) {
                'missing-parent' { throw [IO.DirectoryNotFoundException]::new() }
                'parent-file' { return [IO.FileAttributes]::Normal }
                'parent-link' { return [IO.FileAttributes]::ReparsePoint -bor [IO.FileAttributes]::Directory }
            }
        }
        return [IO.FileAttributes]::Directory
    }
    if ($Path -cne 'C:\music\[next].svp') { throw 'unexpected path' }
    $script:leaves++
    if ($script:scenario -eq 'occupied') { return [IO.FileAttributes]::Normal }
    if ($late) {
        switch ($script:scenario) {
            'appeared' { return [IO.FileAttributes]::Normal }
            'disappeared' { throw [IO.FileNotFoundException]::new() }
            'directory' { return [IO.FileAttributes]::Directory }
            'link' { return [IO.FileAttributes]::ReparsePoint }
            'denied' { throw [UnauthorizedAccessException]::new() }
            'late-dirty' { Set-Title "$product - Old.svp*" }
            'late-button' { $script:dialogs[0].Children.Button[0].Current.Name = 'Replace' }
            'late-path' { $script:dialogs[0].Children.ComboBox[0].Children.Edit[0].Patterns.value.Current.Value = 'other' }
        }
    }
    if ($script:op -eq 'open') { return [IO.FileAttributes]::Normal }
    throw [IO.FileNotFoundException]::new()
}
function Get-ProjectProcesses($TargetId) {
    if ($TargetId -ne $script:requestedId) { throw 'wrong pid filter' }
    $script:reads++
    if ($script:reads -eq 2 -and $script:scenario -eq 'race') { Set-Title "$product - Other.svp" }
    if ($script:reads -eq 2 -and $script:scenario -eq 'rebuild') {
        $script:main.Children.MenuBar = @()
    }
    if ($script:reads -eq 6 -and $script:scenario -eq 'delayed') {
        $script:dialogs = @()
        $script:main.Current.IsEnabled = $true
        Set-Title "$product - [next].svp"
    }
    return $script:apps
}
function Get-ProjectRoots($TargetId) {
    if ($TargetId -ne 4) { throw 'wrong root filter' }
    if ($script:scenario -like 'top-*') {
        return $script:dialogs + @($script:main)
    }
    $script:main.Children.Window = $script:dialogs
    return $script:main
}
function Find-Controls($Parent, $Kind, $Scope) {
    if ($Parent.Children.ContainsKey($Kind)) { return $Parent.Children[$Kind] }
}
function Get-Pattern($Element, $Kind) { return $Element.Patterns[$Kind] }
function Control($name, $id = '') {
    return @{ Current = @{ ProcessId = 4; NativeWindowHandle = 7; Name = $name; AutomationId = $id; ClassName = ''
        IsOffscreen = $false; IsEnabled = $true; IsPassword = $false; IsControlElement = $true }
        Children = @{}; Patterns = @{} }
}
function Set-Title($name) {
    $script:app.MainWindowTitle = $name
    $script:main.Current.Name = $name
}
function Show-Dialog {
    $dialog = Control 'Open'
    $dialog.Current.ClassName = '#32770'
    $dialog.Current.NativeWindowHandle = 8
    $dialog.Patterns.window = @{ Current = @{ IsModal = $true } }
    $box = Control 'File name' '1148'
    $edit = Control 'File name'
    $button = Control 'Open' '1'
    if ($script:op -eq 'saveAs') {
        $dialog.Current.Name = 'Save As'
        $button.Current.Name = 'Save'
    }
    $field = [pscustomobject]@{ Current = @{ Value = ''; IsReadOnly = $false } }
    $field | Add-Member ScriptMethod SetValue {
        param($path)
        $script:writes++
        if ($script:scenario -ne 'readback') { $this.Current.Value = $path }
        if ($script:scenario -eq 'replace') { $script:dialogs[0].Current.NativeWindowHandle++ }
        if ($script:scenario -eq 'top-dirty') { Set-Title "$product - Old.svp*" }
        if ($script:scenario -eq 'top-title') { Set-Title "$product - Other.svp" }
        if ($script:scenario -eq 'top-replaced') { $script:dialogs[0].Current.ProcessId = 5 }
    }
    $submit = [pscustomobject]@{}
    $submit | Add-Member ScriptMethod Invoke {
        $script:submits++
        if ($script:parents -ne 2 -or $script:leaves -ne 2) { throw 'missing stat' }
        if ($script:scenario -eq 'delayed') { return }
        if ($script:scenario -eq 'overwrite') {
            $script:dialogs[0].Current.Name = 'Confirm Save As'
            return
        }
        $script:dialogs = @()
        $script:main.Current.IsEnabled = $true
        $script:app.MainWindowHandle = [IntPtr]7
        if ($script:scenario -eq 'wrong-file') { Set-Title "$product - Wrong.svp"; return }
        Set-Title "$product - [next].svp"
    }
    $edit.Patterns.value = $field
    $button.Patterns.invoke = $submit
    $box.Children.Edit = @($edit)
    $dialog.Children.ComboBox = @($box)
    $dialog.Children.Button = @($button)
    $script:main.Current.IsEnabled = $false
    $script:dialogs = @($dialog)
    switch ($script:scenario) {
        'top-foreign' { $dialog.Current.ProcessId = 5 }
        'top-active' {
            $script:app.MainWindowHandle = [IntPtr]8
            $script:app.MainWindowTitle = $dialog.Current.Name
        }
        'top-other' { $script:app.MainWindowHandle = [IntPtr]9 }
        'top-wrong' { $dialog.Current.Name = 'Confirm Save As' }
        'top-nonmodal' { $dialog.Patterns.window.Current.IsModal = $false }
        'top-enabled' { $script:main.Current.IsEnabled = $true }
        'top-duplicate' { $script:dialogs += $dialog }
        'top-nested' { $dialog.Children.Window = @((Control 'Replace?')) }
        'top-class' { $dialog.Current.ClassName = 'Other' }
        'foreign' { $edit.Current.ProcessId = 5 }
        'prompt' { $dialog.Current.Name = 'Save changes?' }
        'duplicate-edit' { $box.Children.Edit += $edit }
        'duplicate-dialog' { $script:dialogs += $dialog }
        'wrong-button' { $button.Current.Name = 'Replace' }
        'readonly' { $field.Current.IsReadOnly = $true }
    }
}
function Run-Case($operation, $scenario, $expected, $calls = 0, $writes = 0, $submits = 0) {
    $script:op = $operation
    $script:scenario = $scenario
    $script:requestedId = 4
    $script:reads = $script:calls = $script:writes = $script:submits = 0
    $script:parents = $script:leaves = 0
    $script:triggered = $false
    $script:dialogs = @()
    $script:app = @{ Id = 4; ProcessName = 'synthv-studio'; MainWindowHandle = [IntPtr]7
        MainModule = @{ FileVersionInfo = @{ ProductName = $product } } }
    $script:apps = @($script:app)
    $script:main = Control ''
    $script:main.Patterns.window = @{ Current = @{ IsModal = $false; WindowInteractionState = 'ReadyForUserInteraction' } }
    Set-Title "$product - Old.svp"
    if ($operation -in 'inspect','save','saveAs' -or $scenario -eq 'dirty') { Set-Title "$product - Old.svp*" }
    if ($scenario -eq 'unknown') { Set-Title "$product - Unknown" }
    if ($scenario -eq 'blank') { Set-Title "$product - Untitled" }
    $bar = Control 'Main'
    $file = Control 'File'
    $script:main.Children.MenuBar = @($bar)
    $bar.Children.MenuItem = @($file)
    $file.Children.MenuItem = @()
    foreach ($label in 'Open...', 'New Project', 'Save', 'Save As...', 'Close', 'Open Recent') {
        $item = Control $label
        $invoke = [pscustomobject]@{ Label = $label }
        $invoke | Add-Member ScriptMethod Invoke {
            $script:calls++
            if ($script:scenario -eq 'uncertain') { throw 'provider' }
            if ($script:scenario -eq 'unchanged') { return }
            if ($script:scenario -eq 'discard') { Show-Dialog; return }
            if ($script:scenario -eq 'blank-result') { Set-Title $script:blankResult; return }
            switch ($this.Label) {
                'Save' { Set-Title "$product - Old.svp" }
                'Close' { Set-Title $product }
                'New Project' { Set-Title "$product - Untitled" }
                default { Show-Dialog }
            }
        }
        $item.Patterns.invoke = $invoke
        $file.Children.MenuItem += $item
    }
    $req = @{ operation = $operation; pid = 4; expectedTitle = $script:app.MainWindowTitle }
    if ($operation -in 'open','saveAs') { $req.filePath = 'C:\music\[next].svp' }
    switch ($scenario) {
        'unique' { $script:requestedId = $null; $req = @{ operation = 'inspect' } }
        'multiple' { $script:requestedId = $null; $req.Remove('pid'); $script:apps += $script:app }
        'product' { $script:app.MainModule.FileVersionInfo.ProductName += ' Other' }
        'pid' { $script:app.Id = 5 }
        'case' { $req.expectedTitle = $req.expectedTitle.ToLowerInvariant() }
        'modal' { Show-Dialog }
        'disabled' { $file.Children.MenuItem[0].Current.IsEnabled = $false }
        'duplicate' { $file.Children.MenuItem += $file.Children.MenuItem[0] }
        'foreign-menu' { $file.Children.MenuItem[0].Current.ProcessId = 5 }
    }
    $req = Read-ProjectRequest (ConvertTo-Json -InputObject $req -Compress)
    try {
        $result = Invoke-ProjectRequest $req
        $code = 'ok'
    } catch {
        if ($expected -eq 'ok') { throw }
        $code = $script:failure
    }
    if ($code -ne $expected -or $script:calls -ne $calls -or $script:writes -ne $writes -or
        $script:submits -ne $submits -or $script:triggered -ne ($calls -gt 0)) {
        throw "$operation $scenario got $code calls=$script:calls writes=$script:writes submits=$script:submits"
    }
    if ($code -eq 'ok') {
        if (!$result.ok -or $result.triggered -ne $script:triggered -or $result.pid -ne 4 -or
            $result.title -cne $script:app.MainWindowTitle) { throw 'result' }
        if ($scenario -eq 'modal') {
            if (!$result.modal -or ($result.capabilities -join ',') -ne 'inspect') { throw 'modal' }
        } elseif ($operation -eq 'inspect') {
            if (($result.capabilities -join ',') -cne 'inspect,save,saveAs') { throw 'dirty capabilities' }
        } elseif ($operation -in 'new','close') {
            if (($result.capabilities -join ',') -cne 'inspect,open,new,saveAs,close') { throw 'unnamed capabilities' }
        } elseif ($result.modal -or ($result.capabilities -join ',') -cne 'inspect,open,new,save,saveAs,close') {
            throw 'capabilities'
        }
        if ($operation -eq 'inspect' -and $result.dirty -ne $true) { throw 'dirty' }
        if ($operation -in 'open','save','saveAs' -and $result.dirty -ne $false) { throw 'clean' }
        if ($operation -in 'close','new' -and $result.dirty -ne $false) { throw 'blank' }
    }
}
`;

test(
  "project inspection, exact guards, dispatch and readbacks use simulated UIA",
  { skip },
  () => {
    simulate(
      fixture +
        String.raw`
Run-Case inspect unique ok
Run-Case inspect modal ok
Run-Case inspect multiple PROJECT_TARGET_MISMATCH
foreach ($bad in 'product','pid','case','race','rebuild') { Run-Case save $bad PROJECT_TARGET_MISMATCH }
foreach ($bad in 'disabled','duplicate','foreign-menu') { Run-Case open $bad PROJECT_DRIVER_UNAVAILABLE }
Run-Case close modal PROJECT_DIALOG_PENDING
Run-Case close discard PROJECT_DIALOG_PENDING 1
Run-Case save uncertain PROJECT_ACTION_FAILED 1
Run-Case new unchanged PROJECT_ACTION_FAILED 1
foreach ($op in 'new','close','save') { Run-Case $op normal ok 1 }
foreach ($op in 'open','saveAs') { Run-Case $op normal ok 1 1 1 }
foreach ($bad in 'foreign','prompt','duplicate-edit','duplicate-dialog','wrong-button','readonly') {
    Run-Case open $bad PROJECT_DIALOG_PENDING 1
}
Run-Case open readback PROJECT_DIALOG_PENDING 1 1
Run-Case open delayed ok 1 1 1
Run-Case open wrong-file PROJECT_ACTION_FAILED 1 1 1
Run-Case saveAs replace PROJECT_DIALOG_PENDING 1 1
Run-Case saveAs overwrite PROJECT_DIALOG_PENDING 1 1 1
`,
    );
  },
);

test(
  "project switches require a clean target and a unique same-process dialog",
  { skip },
  () => {
    simulate(
      fixture +
        String.raw`
foreach ($op in 'open','new','close') {
    Run-Case $op dirty PROJECT_TARGET_MISMATCH
    Run-Case $op unknown PROJECT_TARGET_MISMATCH
}
Run-Case save unknown PROJECT_TARGET_MISMATCH
foreach ($op in 'open','saveAs') {
    Run-Case $op top-normal ok 1 1 1
    Run-Case $op top-active ok 1 1 1
    foreach ($bad in 'top-foreign','top-class','top-other') {
        Run-Case $op $bad PROJECT_TARGET_MISMATCH 1
    }
    foreach ($bad in 'top-wrong','top-nonmodal','top-enabled','top-duplicate','top-nested') {
        Run-Case $op $bad PROJECT_DIALOG_PENDING 1
    }
    foreach ($bad in 'top-title','top-replaced') {
        Run-Case $op $bad PROJECT_TARGET_MISMATCH 1 1
    }
}
Run-Case open top-dirty PROJECT_TARGET_MISMATCH 1 1
`,
    );
  },
);

test(
  "open and Save As recheck simulated directory and leaf metadata before submit",
  { skip },
  () => {
    simulate(
      fixture +
        String.raw`
foreach ($op in 'open','saveAs') {
    Run-Case $op network PROJECT_TARGET_MISMATCH
    if ($script:parents -or $script:leaves) { throw 'network stat' }
    foreach ($bad in 'missing-parent','parent-file','parent-change','parent-link','directory','link','denied') {
        Run-Case $op $bad PROJECT_TARGET_MISMATCH 1 1
        if ($script:parents -ne 2) { throw 'parent not rechecked' }
    }
}
Run-Case saveAs occupied PROJECT_TARGET_MISMATCH
Run-Case saveAs appeared PROJECT_TARGET_MISMATCH 1 1
Run-Case saveAs late-button PROJECT_DIALOG_PENDING 1 1
Run-Case open late-path PROJECT_DIALOG_PENDING 1 1
Run-Case open late-dirty PROJECT_TARGET_MISMATCH 1 1
Run-Case open disappeared PROJECT_TARGET_MISMATCH 1 1
Run-Case open modified PROJECT_TARGET_MISMATCH 1 1
`,
    );
  },
);

test("only exact clean blank titles confirm New or Close", { skip }, () => {
  simulate(
    fixture +
      String.raw`
$chinese = [Regex]::Unescape('\u672a\u547d\u540d')
foreach ($op in 'new','close') {
    foreach ($blankResult in $product, "$product - Untitled", "$product - $chinese") {
        Run-Case $op blank-result ok 1
    }
    foreach ($blankResult in "$product - Untitled*", "$product - $chinese*", "$product - Untitled 2",
        "$product - untitled", "$product - Untitled.svp", "$product - Other") {
        Run-Case $op blank-result PROJECT_ACTION_FAILED 1
    }
}
Run-Case open blank ok 1 1 1
Run-Case save blank PROJECT_TARGET_MISMATCH
foreach ($suffix in 'Untitled 2','Untitled ','untitled','Other') {
    Set-Title "$product - $suffix"
    if ($null -ne (Get-ProjectState 4 $null).Dirty) { throw 'unrecognized blank' }
}
Set-Title "$product - Untitled*"
if ((Get-ProjectState 4 $null).Dirty -ne $true) { throw 'dirty blank' }
`,
  );
});
