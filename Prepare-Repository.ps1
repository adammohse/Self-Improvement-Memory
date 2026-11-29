param([string]$Source='O:\Pi-Infrastructure\packages\pi-sim-passive',[string]$Destination=(Join-Path $HOME 'Self-Improvement-Memory-release'))
$ErrorActionPreference='Stop'
$Pins=@{
'archive.mjs'='60DD9657B63DB42DCED93BEC5C682A0871A7635ADFA62F15BC11A050277F7CF5'
'index.ts'='7A48B2BABA63F9F692E44B185253E74B26F00498B295128B18CDB232C40C21DF'
'package.json'='BB85581F3FCA2B52F0D99140C372297AF68CF4A2F7A6DC131B4FB2BE7BF0EFEB'
'skills/self-improvement/SKILL.md'='76FA23FDA3BB125D33186E7291FC548675F75566E5E36B080584C0A4B98CF7C6'
 'test.mjs'='C97B9394C15420747A7472E0EAE0F95E2F34470C09CF4D2AD954737EB0E9E962'
}
foreach($k in $Pins.Keys){if((Get-FileHash -LiteralPath (Join-Path $Source $k)).Hash -ne $Pins[$k]){throw "Source mismatch: $k"}}
if(Test-Path -LiteralPath $Destination){throw 'Destination exists; choose a new path'}
$old=[IO.File]::ReadAllText((Join-Path $Source 'index.ts'))
$start=$old.IndexOf("import {execFile}")
$end=$old.IndexOf('export default function(pi:ExtensionAPI)')
if($start -lt 0 -or $end -le $start){throw 'Unexpected extension layout'}
$replacement=@'
import {homedir} from 'node:os';
import {join,isAbsolute,resolve} from 'node:path';
import {mkdir,lstat,realpath} from 'node:fs/promises';
import {digest,observation,writer,search} from './archive.mjs';
const configured=process.env.SIM_ARCHIVE_ROOT;
const base=configured ?? join(homedir(),'.pi-sim');
const root=join(base,'passive-v2');
const legacy=join(base,'sessions');
let identity:{dev:number,ino:number}|null=null;
async function verify(_force=false){
 if(!isAbsolute(base))throw Error('ARCHIVE_PATH_INVALID');
 if(!configured)await mkdir(base,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
 const s=await lstat(base);
 const normalize=(p:string)=>process.platform==='win32'?p.toLowerCase():p;
 if(!s.isDirectory()||s.isSymbolicLink()||normalize(await realpath(base))!==normalize(resolve(base)))throw Error('UNSAFE_PATH');
 if(identity&&(identity.dev!==s.dev||identity.ino!==s.ino))throw Error('ROOT_CHANGED');
 identity={dev:s.dev,ino:s.ino};
}
'@
$new=$old.Substring(0,$start)+$replacement+"`n"+$old.Substring($end)
if($new -match 'Pi-Infrastructure|powershell\.exe|Volume\{|Adnmo|llama-server'){throw 'Machine-specific content remains'}
if((Read-Host 'Enter PREPARE-SIM-GITHUB') -cne 'PREPARE-SIM-GITHUB'){throw 'Not authorized'}
New-Item -ItemType Directory -Path $Destination | Out-Null
foreach($k in @('archive.mjs','test.mjs','skills/self-improvement/SKILL.md')){
 $dest=Join-Path $Destination $k
 New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest)|Out-Null
 Copy-Item -LiteralPath (Join-Path $Source $k) -Destination $dest
 if((Get-FileHash -LiteralPath $dest).Hash -ne $Pins[$k]){throw "Copy mismatch: $k"}
}
[IO.File]::WriteAllText((Join-Path $Destination 'index.ts'),$new,[Text.UTF8Encoding]::new($false))
foreach($k in @('README.md','LICENSE','CHANGELOG.md','.gitignore','package.json','.github/workflows/test.yml')){
 $dest=Join-Path $Destination $k
 New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest)|Out-Null
 Copy-Item -LiteralPath (Join-Path $PSScriptRoot $k) -Destination $dest
}
& node --test (Join-Path $Destination 'test.mjs')
if($LASTEXITCODE -ne 0){throw 'Fixture tests failed; do not publish'}
foreach($k in $Pins.Keys){if((Get-FileHash -LiteralPath (Join-Path $Source $k)).Hash -ne $Pins[$k]){throw "Original changed: $k"}}
Write-Host "Release files prepared: $Destination"
Write-Host 'Original files verified unchanged. No journals copied. No registration changed. No Git push performed.'
Write-Host 'Archive fixture tests: PASS. Portable native extension acceptance: PENDING.'
