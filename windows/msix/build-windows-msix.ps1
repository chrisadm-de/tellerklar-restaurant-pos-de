#Requires -Version 7.0
<#
.SYNOPSIS
  Builds, packages, and (optionally) locally installs the TellerKlar
  Windows MSIX client. Windows-only — requires the .NET 8 SDK plus the
  Windows 10/11 SDK (for makeappx.exe/signtool.exe, normally on PATH from a
  "Developer PowerShell for VS" prompt, or installable standalone). Not
  runnable on Linux/macOS; the reference build/validation run for this
  script is the GitHub Actions `windows-msix.yml` workflow (windows-latest
  runner), not this repo's own Linux dev environment.

.DESCRIPTION
  Uses the classic, widely-documented "Desktop Bridge" packaging flow for a
  plain WinForms app rather than MSBuild's single-project-MSIX tooling:
    1. `dotnet publish` the WinForms launcher (self-contained win-x64
       folder publish — not single-file, see Launcher.csproj for why).
    2. Stage the published output + Assets/ + AppxManifest.xml into one
       folder (the exact shape Windows expects inside an .msix).
    3. `makeappx pack` that folder into TellerKlar.msix.
    4. Optionally sign it with a throwaway self-signed test cert
       (-SelfSignedTest) and/or install it locally (-InstallLocally) for a
       real install/launch round-trip.

.PARAMETER Configuration
  Release (default) or Debug.

.PARAMETER SelfSignedTest
  Generates (or reuses) a throwaway self-signed code-signing certificate
  under $env:LOCALAPPDATA\TellerKlar\dev-cert, signs the package with it,
  and trusts it into CurrentUser\TrustedPeople so `Add-AppxPackage`
  succeeds locally. FOR LOCAL/CI TEST INSTALLS ONLY — never use this cert
  for a real Store or sideload distribution; Partner Center issues the
  real signing identity at submission time (see windows/msix/README.md).

.PARAMETER InstallLocally
  After a successful -SelfSignedTest build, runs Add-AppxPackage to
  actually install the package on the current machine (used by CI to get a
  real install/launch PASS signal, not just "it compiled").

.PARAMETER IncludeEmbeddedServer
  Also runs stage-server-assets.ps1 (pnpm install/build, portable Node.js,
  portable Postgres) and folds its output into the package under
  Launcher\server\ — needed for the "this PC is the server too" mode (see
  ServerSupervisor.cs). Off by default: it's slow (full pnpm install +
  ~80MB of downloads) and the plain thin-client build doesn't need it.

.EXAMPLE
  ./build-windows-msix.ps1 -SelfSignedTest -InstallLocally
  ./build-windows-msix.ps1 -SelfSignedTest -InstallLocally -IncludeEmbeddedServer
#>
param(
    [ValidateSet('Release', 'Debug')]
    [string]$Configuration = 'Release',

    [ValidateSet('x64')]
    [string]$Platform = 'x64',

    [switch]$SelfSignedTest,

    [switch]$InstallLocally,

    [switch]$IncludeEmbeddedServer
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path   # windows/msix
$launcherProj = Join-Path $root 'Launcher/Launcher.csproj'
$manifestSrc = Join-Path $root 'AppxManifest.xml'
$assetsSrc = Join-Path $root 'Assets'
$publishDir = Join-Path $root 'out/publish'
$stageDir = Join-Path $root 'out/stage'
$msixOut = Join-Path $root 'out/TellerKlar.msix'

Write-Host "== TellerKlar Windows MSIX build ==" -ForegroundColor Cyan
Write-Host "Configuration=$Configuration Platform=$Platform" -ForegroundColor Cyan

foreach ($tool in 'dotnet', 'makeappx') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "$tool not found on PATH. Install the .NET 8 SDK and the Windows " +
              "10/11 SDK (makeappx.exe ships with it — run from a 'Developer " +
              "PowerShell for VS' prompt if it's not directly on PATH)."
    }
}

# --- 1. Publish the WinForms launcher --------------------------------------
Remove-Item -Recurse -Force $publishDir, $stageDir, $msixOut -ErrorAction SilentlyContinue
& dotnet publish $launcherProj -c $Configuration -r "win-$Platform" -o $publishDir
if ($LASTEXITCODE -ne 0) { throw "dotnet publish failed with exit code $LASTEXITCODE" }

$exePath = Join-Path $publishDir 'TellerKlar.exe'
if (-not (Test-Path $exePath)) { throw "Publish succeeded but TellerKlar.exe was not found at $exePath" }

# --- 2. Stage the package layout --------------------------------------------
New-Item -ItemType Directory -Force -Path $stageDir | Out-Null
Copy-Item -Path (Join-Path $publishDir '*') -Destination $stageDir -Recurse -Force
Copy-Item -Path $assetsSrc -Destination (Join-Path $stageDir 'Assets') -Recurse -Force
Copy-Item -Path $manifestSrc -Destination (Join-Path $stageDir 'AppxManifest.xml') -Force

# Never ship .pdb debug symbols inside the MSIX package (validate-msix.ps1
# fails the build if any slip through here).
Get-ChildItem -Path $stageDir -Filter '*.pdb' -Recurse -File | Remove-Item -Force

# --- 2.5. Optional: embedded server assets (Postgres + Node + backend + web) --
if ($IncludeEmbeddedServer) {
    Write-Host "== Staging embedded server assets (this is the slow step) ==" -ForegroundColor Cyan
    # Any failure inside stage-server-assets.ps1 throws a terminating error
    # (it also sets $ErrorActionPreference = 'Stop'), which propagates up
    # and halts this script too — no separate exit-code check needed here.
    $stageServerScript = Join-Path $root 'stage-server-assets.ps1'
    & $stageServerScript -StageDir $stageDir
}

# --- 3. Pack ------------------------------------------------------------------
New-Item -ItemType Directory -Force -Path (Split-Path $msixOut) | Out-Null
& makeappx pack /d $stageDir /p $msixOut /o
if ($LASTEXITCODE -ne 0) { throw "makeappx pack failed with exit code $LASTEXITCODE" }
Write-Host "Built package: $msixOut" -ForegroundColor Green

# --- 4. Optional: sign with a throwaway local test certificate -------------
# --- 4b. Microsoft Store upload artifact -----------------------------------
# Partner Center takes a .msixupload: a zip whose root holds the package (and,
# optionally, symbols). It is made from the package BEFORE the dev-only test
# signature below, so nothing signed with a throwaway certificate is ever
# uploaded; the Store signs the package itself. This is the file to upload to a
# submission (see windows/msix/README.md, "Store submission").
[xml]$manifestForUpload = Get-Content $manifestSrc
$uploadVersion = $manifestForUpload.Package.Identity.Version
$uploadStage = Join-Path $root 'out/upload-stage'
Remove-Item -Recurse -Force $uploadStage -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $uploadStage | Out-Null
Copy-Item $msixOut (Join-Path $uploadStage "TellerKlar_${uploadVersion}_${Platform}.msix")
$uploadZip = Join-Path $root "out/TellerKlar_${uploadVersion}_${Platform}.zip"
$uploadOut = Join-Path $root "out/TellerKlar_${uploadVersion}_${Platform}.msixupload"
Remove-Item $uploadZip, $uploadOut -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $uploadStage '*') -DestinationPath $uploadZip
Move-Item $uploadZip $uploadOut
Remove-Item -Recurse -Force $uploadStage
Write-Host "Store upload package: $uploadOut" -ForegroundColor Green

if ($SelfSignedTest) {
    if (-not (Get-Command signtool -ErrorAction SilentlyContinue)) {
        throw "signtool not found on PATH — required for -SelfSignedTest. Install the Windows 10/11 SDK."
    }
    $certDir = Join-Path $env:LOCALAPPDATA 'TellerKlar\dev-cert'
    New-Item -ItemType Directory -Force -Path $certDir | Out-Null
    $pfxPath = Join-Path $certDir 'tellerklar-dev.pfx'
    $cerPath = Join-Path $certDir 'tellerklar-dev.cer'

    # Windows requires the signing cert's Subject to exactly equal the
    # packaged manifest's Identity/Publisher, or Add-AppxPackage rejects
    # the install even for a self-signed test build — so read it from the
    # manifest we're about to pack rather than hardcoding it here.
    [xml]$manifestForSubject = Get-Content $manifestSrc
    $subject = $manifestForSubject.Package.Identity.Publisher
    if ([string]::IsNullOrWhiteSpace($subject)) { throw "AppxManifest.xml Identity/@Publisher is empty" }

    $existing = Get-ChildItem Cert:\CurrentUser\My |
        Where-Object { $_.Subject -eq $subject -and $_.NotAfter -gt (Get-Date) } |
        Select-Object -First 1

    if (-not $existing) {
        Write-Host "Generating throwaway self-signed test cert ($subject)..." -ForegroundColor Yellow
        $existing = New-SelfSignedCertificate `
            -Type Custom `
            -Subject $subject `
            -KeyUsage DigitalSignature `
            -FriendlyName "TellerKlar dev-only test cert" `
            -CertStoreLocation "Cert:\CurrentUser\My" `
            -TextExtension @("2.5.29.37={text}1.3.6.1.5.5.7.3.3", "2.5.29.19={text}")
        $pwd = ConvertTo-SecureString -String "tellerklar-dev" -Force -AsPlainText
        Export-PfxCertificate -Cert $existing -FilePath $pfxPath -Password $pwd | Out-Null
        Export-Certificate -Cert $existing -FilePath $cerPath | Out-Null
        # Trust it locally so Add-AppxPackage doesn't reject an untrusted
        # signer — this is what makes it a TEST-ONLY cert; never do this on
        # an end-user machine.
        #
        # This is a self-signed cert (its own root, not chained to a real
        # CA), so CurrentUser\TrustedPeople alone is NOT enough — MSIX/AppX
        # deployment validates the chain's root specifically, and rejects
        # with HRESULT 0x800B0109 ("chain terminated in a root certificate
        # which is not trusted") unless the cert is also trusted as a root.
        Import-Certificate -FilePath $cerPath -CertStoreLocation Cert:\CurrentUser\TrustedPeople | Out-Null
        try {
            Import-Certificate -FilePath $cerPath -CertStoreLocation Cert:\LocalMachine\Root -ErrorAction Stop | Out-Null
        } catch {
            Write-Host "WARNING: could not import test cert into LocalMachine\Root ($($_.Exception.Message)) — this store requires admin rights. Add-AppxPackage will likely fail with 0x800B0109 until this succeeds; re-run as Administrator." -ForegroundColor Yellow
        }
    }
    elseif (-not (Test-Path $pfxPath)) {
        throw "Found existing cert '$subject' in the store but no matching .pfx at $pfxPath — delete the cert from Cert:\CurrentUser\My and re-run to regenerate both together."
    }

    $pwd = ConvertTo-SecureString -String "tellerklar-dev" -Force -AsPlainText
    & signtool sign /fd SHA256 /a /f $pfxPath /p "tellerklar-dev" $msixOut
    if ($LASTEXITCODE -ne 0) { throw "signtool sign failed with exit code $LASTEXITCODE" }
    Write-Host "Signed with dev-only test certificate." -ForegroundColor Green
}
else {
    Write-Host "Built UNSIGNED package (no -SelfSignedTest). Store submission " -ForegroundColor Yellow
    Write-Host "signs automatically on upload; sideload installs need a signed" -ForegroundColor Yellow
    Write-Host "package — re-run with -SelfSignedTest for a local install test." -ForegroundColor Yellow
}

# --- 5. Optional: real local install/uninstall round-trip ------------------
if ($InstallLocally) {
    if (-not $SelfSignedTest) {
        throw "-InstallLocally requires -SelfSignedTest (Windows refuses to install an unsigned package)."
    }
    Write-Host "Installing $msixOut via Add-AppxPackage..." -ForegroundColor Cyan
    Add-AppxPackage -Path $msixOut -ErrorAction Stop
    $installed = Get-AppxPackage -Name $manifestForSubject.Package.Identity.Name
    if (-not $installed) { throw "Add-AppxPackage reported success but Get-AppxPackage found nothing." }
    Write-Host "Installed: $($installed.PackageFullName)" -ForegroundColor Green
    Write-Host "Verify manually (Start Menu entry, launch, no UAC prompt), then:" -ForegroundColor Cyan
    Write-Host "  Remove-AppxPackage -Package '$($installed.PackageFullName)'" -ForegroundColor Cyan
}

Write-Host "Done." -ForegroundColor Green
