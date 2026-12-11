function Initialize-E04LocalEngine([string]$Python, [string]$WheelRoot, [string]$Destination) {
  $wheel = Join-Path $WheelRoot 'c07-candidate/forge3d-1.53.1-cp310-abi3-win_amd64.whl'
  $digest = '0fb1c6277dffa33381e84f2be58897c0a3792b1a5a3c328079bfba2341f9389b'
  if ((Get-FileHash -LiteralPath $wheel).Hash -ne $digest) { throw 'The local C07 wheel digest does not match.' }
  $pythonSha256 = (Get-FileHash -LiteralPath $Python).Hash.ToLowerInvariant()
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($wheel, $Destination)
  @{
    python=$Python; pythonSha256=$pythonSha256; wheel=$wheel; wheelSha256=$digest; wheelRoot=$Destination
  }
}
