# Windows PowerShell 5.1 and PowerShell 7. Keep preferences local to this block.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    function Get-BridgeFile([string]$Url, [string]$Path) {
        & "$env:SystemRoot\System32\curl.exe" -qfsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 --max-time 300 --output $Path $Url
        if ($LASTEXITCODE -ne 0) { throw "Download failed: $Url" }
    }
    function Expand-BridgeArchive([string]$Archive, [string]$Destination) {
        [void][IO.Directory]::CreateDirectory($Destination)
        & "$env:SystemRoot\System32\tar.exe" -xf $Archive -C $Destination
        if ($LASTEXITCODE -ne 0) { throw "Extraction failed: $Archive" }
    }

    $cpu = $env:PROCESSOR_ARCHITEW6432
    if (!$cpu) { $cpu = $env:PROCESSOR_ARCHITECTURE }
    $arch = switch ($cpu) {
        'ARM64' { 'arm64' }
        'AMD64' { 'x64' }
        default { throw "Unsupported CPU: $cpu" }
    }

    $repo = 'ExplodingUFO/synthv-agent-bridge'
    $releases = "https://github.com/$repo/releases"
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('synthv-install-' + [guid]::NewGuid())
    [void][IO.Directory]::CreateDirectory($temp)
    try {
        Get-BridgeFile "$releases/latest/download/SHA256SUMS.txt" "$temp\sums"
        $pattern = "^([a-f0-9]{64})\s+synthv-agent-bridge-([0-9]+\.[0-9]+\.[0-9]+)-windows-$arch\.zip$"
        $items = @(Select-String -LiteralPath "$temp\sums" -Pattern $pattern -CaseSensitive)
        if ($items.Count -ne 1) { throw "Expected one Windows $arch package." }
        $fields = $items[0].Matches[0].Groups
        $checksum = $fields[1].Value
        $version = $fields[2].Value
        $file = "synthv-agent-bridge-$version-windows-$arch.zip"
        Write-Host "Installing SynthV Agent Bridge $version (Windows $arch)"
        Get-BridgeFile "$releases/download/v$version/$file" "$temp\$file"
        if ((Get-FileHash -LiteralPath "$temp\$file" -Algorithm SHA256).Hash -ne $checksum) {
            throw "SHA-256 mismatch for $file"
        }
        Expand-BridgeArchive "$temp\$file" "$temp\package"
        Get-BridgeFile "https://codeload.github.com/$repo/tar.gz/refs/heads/main" "$temp\source.tar.gz"
        Expand-BridgeArchive "$temp\source.tar.gz" "$temp\source"
        $source = "$temp\source\synthv-agent-bridge-main"
        $app = "$temp\package\synthv-agent-bridge"
        & "$app\runtime\node.exe" "$source\scripts\install-online.mjs" $app $version $checksum
        if ($LASTEXITCODE -ne 0) { throw 'Setup failed.' }
    } finally {
        Remove-Item -LiteralPath $temp -Recurse -Force
    }
}
