$ErrorActionPreference = 'Stop'
$bundledPython = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe'
$python = if (Test-Path -LiteralPath $bundledPython) { $bundledPython } else { (Get-Command python -CommandType Application).Source }
& $python -B (Join-Path $PSScriptRoot 'release.py') @args
exit $LASTEXITCODE
