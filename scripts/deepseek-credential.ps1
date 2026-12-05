param([ValidateSet('set','read','status')][string]$Mode = 'set')
$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $PSScriptRoot
$taskCredentialDirectory = Join-Path $taskRoot '.bridge/credentials'
$taskCredentialPath = Join-Path $taskCredentialDirectory 'deepseek.dpapi'
if ($Mode -eq 'status') {
  @{ configured = (Test-Path -LiteralPath $taskCredentialPath); storage = 'Windows DPAPI CurrentUser' } | ConvertTo-Json -Compress
  exit
}
if ($Mode -eq 'set') {
  Write-Host 'DeepSeek API key: input is hidden and stays on this Windows account.'
  $taskSecret = Read-Host 'API key' -AsSecureString
  if ($taskSecret.Length -lt 12) { throw 'The API key is empty or too short.' }
  New-Item -ItemType Directory -Path $taskCredentialDirectory -Force | Out-Null
  $taskEncrypted = ConvertFrom-SecureString -SecureString $taskSecret
  [System.IO.File]::WriteAllText($taskCredentialPath, $taskEncrypted, [System.Text.UTF8Encoding]::new($false))
  $taskRestored = ConvertTo-SecureString ([System.IO.File]::ReadAllText($taskCredentialPath))
  if ($taskRestored.Length -ne $taskSecret.Length) { throw 'Credential verification failed.' }
  Write-Host 'Saved with Windows DPAPI. The monthly Bridge budget remains USD 5.'
  exit
}
$taskSecure = ConvertTo-SecureString ([System.IO.File]::ReadAllText($taskCredentialPath))
$taskPointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($taskSecure)
try {
  # Only the parent Bridge process consumes this pipe; do not run read interactively.
  [Console]::Out.Write([System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($taskPointer))
} finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($taskPointer) }
