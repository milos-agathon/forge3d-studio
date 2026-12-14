# Refuse FILE_READ_DATA on a fresh copy for the duration of a desktop test.
# Never set permissions on the original asset, directory or any existing file.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$TestCopy
)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($Source))
$path = [IO.Path]::GetFullPath($TestCopy)
if ([IO.Path]::GetFileName($root) -ne 'fixtures' -or
    [IO.Path]::GetDirectoryName($path) -ne $root -or
    [IO.Path]::GetFileName($path) -notmatch '^denied-(picker|palette)-(dem|gltf|hdri|material)\.(tif|glb|hdr|png)$' -or
    ((Get-Item -LiteralPath $root).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Expected a Rev 3 fixture directory and test file name'
}
[IO.File]::Copy($Source, $path, $false)
$original = [IO.File]::GetAccessControl($path)
$test = [IO.File]::GetAccessControl($path)
$original.SetAccessRuleProtection($original.AreAccessRulesProtected, $true)
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rule = [Security.AccessControl.FileSystemAccessRule]::new($user, 'ReadData', 'Deny')
$test.AddAccessRule($rule)
try {
    [IO.File]::SetAccessControl($path, $test)
    $denied = $false
    try { [IO.File]::OpenRead($path).Dispose() }
    catch [UnauthorizedAccessException] { $denied = $true }
    if (!$denied) { throw 'Test copy is still readable' }
    [Console]::WriteLine('READ_DENIED')
    [Console]::Out.Flush()
    [void][Console]::ReadLine()
} finally {
    [IO.File]::SetAccessControl($path, $original)
    if ([IO.File]::GetAccessControl($path).GetSecurityDescriptorSddlForm('Access') -ne $original.GetSecurityDescriptorSddlForm('Access')) {
        throw 'ACL restoration failed'
    }
}
[Console]::WriteLine('RESTORED')
