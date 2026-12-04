[CmdletBinding()]
param(
    [string]$Ref = 'origin/main',
    [string]$OutputDirectory,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath((& git -C $PSScriptRoot rev-parse --show-toplevel).Trim())
if ($LASTEXITCODE -ne 0) { throw 'Cannot locate the release repository.' }
& (Join-Path $repo 'deploy/hk/Assert-ReleaseSource.ps1') -Ref $Ref
$commit = (& git -C $repo rev-parse --verify --end-of-options "$Ref^{commit}").Trim()
if ($LASTEXITCODE -ne 0 -or $commit -cnotmatch '^[a-f0-9]{40}$') { throw 'Invalid release commit.' }
$live = Invoke-WebRequest -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 15 -Uri 'https://app.weiban.online/.well-known/weiban-release'
$match = [regex]::Match($live.Content, '(?m)^sourceCommit=([a-f0-9]{40})\r?$')
if (-not $match.Success) { throw 'Cannot identify the active Beijing release.' }
$previous = $match.Groups[1].Value
& git -C $repo merge-base --is-ancestor $previous $commit
if ($LASTEXITCODE -ne 0) { throw 'Beijing advanced past the requested source.' }
$changedMigrations = @(& git -C $repo diff --name-only $previous $commit -- apps/server/drizzle)
if ($LASTEXITCODE -ne 0) { throw 'Cannot compare database migrations.' }
$hasMigrations = $changedMigrations.Count -gt 0
if ($CheckOnly) {
    Write-Output "Verified Beijing source: $previous -> $commit; schema changes: $hasMigrations"
    return
}
if (-not $OutputDirectory) { throw 'Supply an empty output directory outside the repository.' }
$output = [IO.Path]::GetFullPath($OutputDirectory)
if ($output -eq $repo -or $output.StartsWith($repo.TrimEnd('/','\')+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)) {
    throw 'Place release artifacts outside the repository.'
}
if (Test-Path -LiteralPath $output) {
    if (@(Get-ChildItem -Force -LiteralPath $output).Count) { throw 'Release output directory is not empty.' }
} else { [void][IO.Directory]::CreateDirectory($output) }
$temp = [IO.Directory]::CreateTempSubdirectory('weiban-source-').FullName
$nonce = [guid]::NewGuid().ToString('N')
$transport = [ordered]@{}
function Invoke-Checked([string]$program,[string[]]$arguments) {
    & $program @arguments
    if ($LASTEXITCODE -ne 0) { throw "$program failed ($LASTEXITCODE)." }
}
try {
    $tar = Join-Path $temp 'source.tar'
    $source = [IO.Directory]::CreateDirectory((Join-Path $temp 'source')).FullName
    Invoke-Checked git @('-C',$repo,'archive','--format=tar','-o',$tar,$commit)
    Invoke-Checked tar @('-xf',$tar,'-C',$source)
    $manifest = [ordered]@{ version=1; previous=$previous; commit=$commit; migrations=$hasMigrations }
    foreach ($target in 'app','edge') {
        $tag = "weiban-bj-transport/${target}:$commit-$nonce"
        $transport[$target] = $tag
        Invoke-Checked docker @('buildx','build','--load','--platform','linux/amd64','--target',$target,'--label',"org.opencontainers.image.revision=$commit",'-t',$tag,'-f',(Join-Path $source 'deploy/prod/Dockerfile'),$source)
        $image = (& docker image inspect --format '{{.Id}}' $tag).Trim()
        if ($LASTEXITCODE -ne 0 -or $image -cnotmatch '^sha256:[a-f0-9]{64}$') { throw 'Cannot identify the built image.' }
        $manifest[$target] = $image
    }
    # A named export indexes both images. The unique transport tags are never used by Compose.
    $archive = Join-Path $output 'images.tar'
    Invoke-Checked docker @('image','save','-o',$archive,$transport.app,$transport.edge)
    $manifest.archiveSha256 = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    $meta = Join-Path $output 'release.json'
    [IO.File]::WriteAllText($meta,($manifest | ConvertTo-Json),[Text.UTF8Encoding]::new($false))
    Copy-Item -LiteralPath (Join-Path $source 'deploy/beijing/apply-release.py') -Destination $output
    $lines = foreach ($file in 'release.json','apply-release.py') {
        $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $output $file)).Hash.ToLowerInvariant()
        "$digest  $file"
    }
    $checks = Join-Path $output 'SHA256SUMS'
    [IO.File]::WriteAllText($checks,($lines -join "`n")+"`n",[Text.UTF8Encoding]::new($false))
    $lines
    Write-Output ("SHA256SUMS digest: " + (Get-FileHash -LiteralPath $checks -Algorithm SHA256).Hash.ToLowerInvariant())
} finally {
    foreach ($tag in $transport.Values) {
        # A failed build may not have created its temporary tag.
        $PSNativeCommandUseErrorActionPreference = $false
        & docker image rm $tag 2>$null | Out-Null
    }
    $temporaryRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('/','\')
    $actual = [IO.Path]::GetFullPath($temp)
    if ((Split-Path -Parent $actual) -eq $temporaryRoot -and (Split-Path -Leaf $actual) -like 'weiban-source-*') {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
