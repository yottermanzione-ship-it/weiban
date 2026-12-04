# Exercise the public packaging entry on a disposable repository without live services or a registry.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$fixture = [IO.Directory]::CreateTempSubdirectory('weiban-package-check-').FullName
$checkout = Join-Path $fixture 'repo'
$output = Join-Path $fixture 'out'
$originalProfile = $env:USERPROFILE
$tags = @()
try {
    Remove-Item Env:USERPROFILE -ErrorAction SilentlyContinue
    & git init --quiet -b main $checkout
    foreach ($name in 'beijing','hk','prod') {
        [void][IO.Directory]::CreateDirectory((Join-Path $checkout "deploy/$name"))
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../../.gitattributes') -Destination $checkout
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'New-Release.ps1'),(Join-Path $PSScriptRoot 'apply-release.py') -Destination (Join-Path $checkout 'deploy/beijing')
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot '../hk/Assert-ReleaseSource.ps1') -Destination (Join-Path $checkout 'deploy/hk')
    [IO.File]::WriteAllText((Join-Path $checkout 'deploy/prod/Dockerfile'),"FROM scratch AS app`nCOPY fixture /app-id`nFROM scratch AS edge`nCOPY fixture /edge-id`n")
    [IO.File]::WriteAllText((Join-Path $checkout 'fixture'),[guid]::NewGuid().ToString())
    & git -C $checkout add .
    & git -C $checkout -c user.name=CI -c user.email=fixture@localhost commit --quiet -m 'Isolated release package'
    & git -C $checkout remote add origin $checkout
    $deployed = (& git -C $checkout rev-parse HEAD).Trim()
    $schema = [IO.Directory]::CreateDirectory((Join-Path $checkout 'apps/server/drizzle')).FullName
    [IO.File]::WriteAllText((Join-Path $schema '0001_fixture.sql'),'SELECT 1;')
    & git -C $checkout add apps/server/drizzle
    & git -C $checkout -c user.name=CI -c user.email=fixture@localhost commit --quiet -m 'Fixture migration'
    $fixtureCommit = (& git -C $checkout rev-parse HEAD).Trim()
    function Invoke-WebRequest {
        return [pscustomobject]@{
            Headers = @{'Content-Type'='text/plain; charset=utf-8'}
            Content = "sourceCommit=$deployed`n"
        }
    }
    & (Join-Path $checkout 'deploy/beijing/New-Release.ps1') -Ref HEAD -OutputDirectory $output
    $meta = Get-Content -Raw -LiteralPath (Join-Path $output 'release.json') | ConvertFrom-Json
    $archive = Join-Path $output 'images.tar'
    if ($meta.commit -cne $fixtureCommit -or $meta.previous -cne $deployed -or -not $meta.migrations -or
        (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant() -cne $meta.archiveSha256) {
        throw 'Package does not match its source or archive'
    }
    $index = (& tar -xOf $archive index.json | Out-String) | ConvertFrom-Json
    $tags = @($index.manifests | ForEach-Object { $_.annotations.'io.containerd.image.name' -replace '^docker.io/','' } |
        Where-Object { $_ -cmatch "^weiban-bj-transport/(app|edge):$fixtureCommit-[a-f0-9]{32}$" })
    if ($index.manifests.Count -ne 2 -or $tags.Count -ne 2 -or !($tags -cmatch "^weiban-bj-transport/app:$fixtureCommit-[a-f0-9]{32}$") -or
        !($tags -cmatch "^weiban-bj-transport/edge:$fixtureCommit-[a-f0-9]{32}$")) {
        throw 'OCI archive must name both transport images'
    }
    foreach ($tag in $tags) {
        if (& docker image ls --filter "reference=$tag" -q) { throw 'Temporary build tag still exists' }
    }
    & docker load -i $archive
    foreach ($id in $meta.app,$meta.edge) {
        $revision = (& docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' $id).Trim()
        if ($revision -cne $fixtureCommit) { throw 'Incorrect image revision' }
    }
    $expected = (& git -C $checkout rev-parse 'HEAD:deploy/beijing/apply-release.py').Trim()
    $packaged = (& git -C $checkout hash-object --no-filters (Join-Path $output 'apply-release.py')).Trim()
    if ($packaged -cne $expected) {
        throw 'Unexpected installation program'
    }
    Write-Output 'Isolated Beijing package verified.'
} finally {
    if ($originalProfile) { $env:USERPROFILE = $originalProfile }
    foreach ($tag in $tags) {
        # A partial build may have produced only one role.
        & docker image ls --format '{{.Repository}}:{{.Tag}}' --filter "reference=$tag" |
            Where-Object { $_ -ceq $tag } | ForEach-Object { & docker image rm $_ | Out-Null }
    }
    $parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('/','\')
    $actual = [IO.Path]::GetFullPath($fixture)
    if ((Split-Path -Parent $actual) -eq $parent -and (Split-Path -Leaf $actual) -like 'weiban-package-check-*') {
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
