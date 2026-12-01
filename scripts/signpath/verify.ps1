param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('application', 'uninstaller', 'installer')]
  [string]$Stage
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Verification is restricted to an ephemeral GitHub-hosted runner.'
}
$stageDirectory = Join-Path $env:MKEDITOR_SIGNPATH_DIR $Stage
$session = Get-Content -LiteralPath (Join-Path $env:MKEDITOR_SIGNPATH_DIR 'session.json') -Raw | ConvertFrom-Json
$policy = $session.policy
if ($policy -notin @('test-signing', 'release-signing') -or $policy -ne $env:MKEDITOR_SIGNPATH_POLICY) {
  throw 'The signing policy does not match the packaging session.'
}
if ($policy -eq 'release-signing' -and $env:GITHUB_REF -ne 'refs/heads/main') {
  throw 'Release verification is restricted to main.'
}
$request = Get-Content -LiteralPath (Join-Path $stageDirectory 'request.json') -Raw | ConvertFrom-Json
if ($request.stage -ne $Stage -or [IO.Path]::GetFileName($request.fileName) -ne $request.fileName) {
  throw 'Unexpected signing request.'
}
$signedFile = Join-Path (Join-Path $stageDirectory 'signed') $request.fileName
$signature = Get-AuthenticodeSignature -LiteralPath $signedFile
if (-not $signature.SignerCertificate) { throw 'The returned file has no signing certificate.' }
$certificate = $signature.SignerCertificate
$fingerprint = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($certificate.RawData))
$applicationReport = Join-Path $env:MKEDITOR_SIGNPATH_DIR 'application/verified.json'
if ($Stage -ne 'application') {
  $application = Get-Content -LiteralPath $applicationReport -Raw | ConvertFrom-Json
  if ($application.fingerprint -ne $fingerprint -or $application.policy -ne $policy) { throw 'The signer or policy changed between packaging stages.' }
}

# Only test-signing may add temporary trust on the disposable runner.
# Release signatures must verify without modifying the certificate store.
$store = $null
$added = $false
try {
  if ($signature.Status -ne 'Valid' -and $policy -eq 'test-signing') {
    if ($certificate.Subject -ne $certificate.Issuer) {
      throw 'The test certificate is not self-signed; configure its test CA explicitly.'
    }
    $store = [Security.Cryptography.X509Certificates.X509Store]::new('Root', 'CurrentUser')
    $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    if ($store.Certificates.Find('FindByThumbprint', $certificate.Thumbprint, $false).Count -eq 0) {
      $store.Add($certificate)
      $added = $true
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $signedFile
  }
  if ($signature.Status -ne 'Valid') { throw "Authenticode verification failed: $($signature.Status)." }
  if (-not $signature.TimeStamperCertificate) { throw 'The signature has no timestamp.' }
  $report = @{
    policy = $policy
    stage = $Stage
    fileName = $request.fileName
    sha256 = (Get-FileHash -LiteralPath $signedFile -Algorithm SHA256).Hash.ToLowerInvariant()
    fingerprint = $fingerprint
    subject = $certificate.Subject
    timestamp = $true
  }
  $temporary = Join-Path $stageDirectory 'verified.json.tmp'
  $report | ConvertTo-Json | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
  Move-Item -LiteralPath $temporary -Destination (Join-Path $stageDirectory 'verified.json')
} finally {
  if ($store) {
    if ($added) { $store.Remove($certificate) }
    $store.Close()
  }
}
