param([ValidateSet('connect','upgrade','status','disconnect','uninstall')][string]$Action = 'connect')
& {
    $ErrorActionPreference = 'Stop'
    $root = $env:SYNTHV_AGENT_HOME
    if (!$root) { $root = Join-Path $env:LOCALAPPDATA 'synthv-agent-bridge' }
    $node = Join-Path $root 'current\runtime\node.exe'
    $manager = Join-Path $root 'current\installer\manage.mjs'
    $installed = Test-Path -LiteralPath $manager -PathType Leaf
    $mode = $Action
    if ($mode -in 'connect','upgrade') {
        if (!$installed -or $mode -eq 'upgrade' -or !(Test-Path -LiteralPath $node -PathType Leaf)) {
            $previous = $env:SYNTHV_AGENT_SKIP_PROJECT
            try {
                $env:SYNTHV_AGENT_SKIP_PROJECT = '1'
                $setup = Invoke-RestMethod 'https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/install.ps1'
                & ([scriptblock]::Create($setup))
            } finally {
                $env:SYNTHV_AGENT_SKIP_PROJECT = $previous
            }
        }
        $mode = 'connect'
    } elseif (!$installed) {
        Write-Host 'No managed installation.'
        return
    }
    # Windows locks a running executable. Uninstall from a temporary copy.
    $temp = $null
    try {
        if ($mode -eq 'uninstall') {
            $temp = Join-Path ([IO.Path]::GetTempPath()) ('bridge-' + [guid]::NewGuid() + '.exe')
            [IO.File]::Copy($node, $temp)
            $node = $temp
        }
        & $node $manager $mode
        if ($LASTEXITCODE -ne 0) { throw "Bridge $mode failed (Node exit code: $LASTEXITCODE)." }
    } finally {
        if ($temp -and (Test-Path -LiteralPath $temp)) { Remove-Item -LiteralPath $temp -Force }
    }
}
