import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const driver = path.resolve("scripts/native/render-windows.ps1");
const shell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const flags = ["-NoProfile", "-NonInteractive"];
const probe: NodeJS.ErrnoException | undefined =
  process.platform === "win32"
    ? undefined
    : spawnSync(shell, [...flags, "-Command", "exit 0"]).error;
const skip = probe?.code === "ENOENT" ? "PowerShell unavailable" : false;

function run(args: string[], input: string) {
  const result = spawnSync(shell, [...flags, ...args], {
    input,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as unknown);
}

const mismatch = {
  ok: false,
  code: "RENDER_TARGET_MISMATCH",
  triggered: false,
};

test("Windows helper is ASCII-safe for 5.1 and exposes no UI fallback", () => {
  const source = readFileSync(driver, "utf8");
  assert.doesNotMatch(source, /[^\x00-\x7f]/u);
  assert.doesNotMatch(
    source,
    /SendKeys|SendInput|Clipboard|SetFocus|SetForegroundWindow|mouse_event|\.Toggle\(|Invoke-Expression|Start-Process|ExecutionPolicy/iu,
  );
});

test(
  "Windows helper rejects malformed input before host discovery",
  { skip },
  () => {
    const request = {
      projectFile: "C:\\music\\曲.svp",
      folder: "C:\\out",
      prefix: "..\\other",
      mode: "render",
    };
    assert.deepEqual(run(["-File", driver], JSON.stringify(request)), [
      mismatch,
    ]);
    assert.deepEqual(run(["-File", driver], "{"), [mismatch]);
  },
);

test(
  "Windows PowerShell builds the UIA filter against an in-memory window",
  { skip: process.platform !== "win32" },
  () => {
    const harness = String.raw`
. ./scripts/native/render-windows.ps1
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$window = [pscustomobject]@{ Current = @{ ProcessId = 1 } }
$window | Add-Member ScriptMethod FindAll {
    param($scope, $filter)
    if ($scope -ne [Windows.Automation.TreeScope]::Descendants -or
        $filter -isnot [Windows.Automation.OrCondition]) { throw 'filter' }
    return @{ Current = @{
        IsOffscreen = $false; IsControlElement = $true; ProcessId = 1
        ControlType = [Windows.Automation.ControlType]::Button
        IsPassword = $false; IsEnabled = $true; Name = 'test'
    } }
}
$control = Get-PanelControls $window
if ($control.Kind -ne 'ControlType.Button') { throw 'button' }
[Console]::WriteLine('true')
`;
    assert.deepEqual(run(["-Command", harness], "{}"), [mismatch, true]);
  },
);

// Dot-source with an empty request, then replace every UIA access with an
// in-memory fixture. Even on a workstation with a live project this cannot
// discover the application or dispatch a real bounce.
test(
  "Windows render preflight, readbacks and uncertain dispatch use simulated controls",
  { skip },
  () => {
    const harness = String.raw`
. ./scripts/native/render-windows.ps1
function Get-RenderWindow {
    $script:failure = 'RENDER_TARGET_MISMATCH'
    return $script:active
}
function Get-PanelControls { return $script:controls }
function Get-ControlPattern($Control) { return $Control.Element }
function Get-BypassState($Control) { return $Control.State }

foreach ($bad in '..', 'NUL', 'com1.wav', 'a:b', 'bad*', 'a/b', 'a\b', 'a.', ' a') {
    if (Test-LeafName $bad) { throw 'unsafe prefix' }
}
foreach ($bad in 'out', 'C:out', '\\host\share', 'C:\x\..\out', 'https://example.invalid') {
    if (Get-LocalPath $bad) { throw 'unsafe path' }
}
$title = 'Synthesizer V Studio 2 Pro - [a].svp'
if (-not (Test-RenderTitle $title '[a].svp') -or
    -not (Test-RenderTitle ($title + '*') '[a].svp') -or
    (Test-RenderTitle ($title + '**') '[a].svp') -or
    (Test-RenderTitle $title 'a.svp')) { throw 'title' }

function Edit([string]$value) {
    $pattern = [pscustomobject]@{ Current = @{ Value = $value; IsReadOnly = $false } }
    $pattern | Add-Member ScriptMethod SetValue {
        param($prefix)
        $script:writes++
        if ($script:scenario -eq 'wrong-prefix') { return }
        if ($script:scenario -eq 'changed-path') { $script:folder.Element.Current.Value = 'C:\other' }
        if ($script:scenario -eq 'rebuild') { $script:controls[-1].Enabled = $false }
        if ($script:scenario -eq 'inactive') { $script:active = 'other' }
        $this.Current.Value = $prefix
    }
    return @{ Kind = 'ControlType.Edit'; Element = $pattern; Enabled = $true }
}
function Case([string]$scenario, [string]$expected, [int]$writes, [int]$calls) {
    $script:scenario = $scenario
    $script:writes = $script:calls = 0
    $script:triggered = $false
    $script:active = 'window'
    $script:folder = Edit 'C:/out/'
    $name = Edit 'previous'
    $button = @{ Kind = 'ControlType.Button'; Name = 'Bounce to Files'; Enabled = $true; Element = [pscustomobject]@{} }
    $button.Element | Add-Member ScriptMethod Invoke {
        $script:calls++
        if ($script:scenario -eq 'uncertain') { throw 'dispatch' }
    }
    $gain = @{ Kind = 'ControlType.CheckBox'; Name = 'Bypass Gain and Pan'; State = $false }
    $script:controls = @($script:folder, $name, $gain, $button)
    $req = @{ mode = 'render'; folder = 'C:\out'; prefix = 'take-01' }
    switch ($scenario) {
        'inspect' { $req.mode = 'inspect' }
        'translated' { $button.Name = [Regex]::Unescape('\u5bfc\u51fa\u4e3a\u6587\u4ef6') }
        'disabled' { $button.Enabled = $false }
        'duplicate' { $script:controls += $button }
        'extra' { $script:controls = @($script:folder, $name, $name, $button) }
        'two-paths' { $script:controls = @($script:folder, $script:folder, $name, $button) }
        'wrong-path' { $req.folder = 'C:\out2' }
        'path-as-name' { $name.Element.Current.Value = 'C:\wrong' }
        'read-only' { $name.Element.Current.IsReadOnly = $true }
    }
    try {
        $result = Invoke-RenderRequest $req
        $code = 'ok'
    } catch {
        $code = $script:failure
        if ($expected -eq 'ok') { throw }
    }
    if ($code -ne $expected -or $script:writes -ne $writes -or $script:calls -ne $calls -or
        $script:triggered -ne ($calls -gt 0)) { throw "unexpected outcome: $scenario" }
    if ($code -eq 'ok' -and (-not $result.ok -or $result.triggered -ne $script:triggered -or
        $false -ne $result.bypassGain -or $null -ne $result.bypassEffects)) { throw 'result' }
}
Case inspect ok 0 0
Case translated ok 1 1
Case render ok 1 1
foreach ($layout in 'disabled','duplicate','extra','two-paths','read-only','path-as-name') {
    Case $layout RENDER_PANEL_UNAVAILABLE 0 0
}
Case wrong-path RENDER_TARGET_MISMATCH 0 0
foreach ($change in 'inactive','wrong-prefix','changed-path') {
    Case $change RENDER_TARGET_MISMATCH 1 0
}
Case rebuild RENDER_PANEL_UNAVAILABLE 1 0
Case uncertain RENDER_TRIGGER_FAILED 1 1
[Console]::WriteLine('true')
`;
    assert.deepEqual(run(["-Command", harness], "{}"), [mismatch, true]);
  },
);
