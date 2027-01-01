# Create fresh, named assets only. Run under PowerShell 7 on the Windows authoring machine.
param(
 [Parameter(Mandatory)][ValidatePattern('^[A-Za-z][A-Za-z0-9_]{1,42}$')][string]$Name,
 [ValidatePattern('^[A-Za-z][A-Za-z-]{1,25}$')][string]$Preset='Victor',
 [string]$Photo, [string]$Model, [string]$Workspace=$env:MH_WORKSPACE,
 [string]$Studio, [string]$Editor, [string]$Carrier, [string]$Output, [string]$InstallInto,
 [ValidateSet('Nessa','Hale','Aster','Galen','Iris','Ellis','Maris','Fenn')][string]$Look,
 [switch]$ConvertOnly, [switch]$Locked
)
$ErrorActionPreference='Stop'
if(!$Workspace){throw 'Pass -Workspace pointing to the authoring lab or set MH_WORKSPACE'}
if(!$Editor){$Editor="$HOME/UE_5.9/Engine/Binaries/Win64/UnrealEditor.exe"}
if(!$Studio){$Studio="$Workspace/mh730/Creator/MetaHumanTest.uproject"}
if(!$Carrier){$Carrier="$Workspace/vix/project722"}
if(!$Model){$Model="$Workspace/mh730/face_landmarker.task"}
if(!$Output){$Output="$Workspace/mh730/jobs/$Name"}
$root=[IO.Path]::GetFullPath($Output)
$studioFile=(Resolve-Path -LiteralPath $Studio).Path
if(!$Locked -and (Test-Path -LiteralPath "$Workspace/gpu.cjs")){
 $a=@('-NoProfile','-File',$PSCommandPath,'-Locked')
 foreach($pair in $PSBoundParameters.GetEnumerator()){
  if($pair.Key -eq 'Locked'){continue}
  if($pair.Value -is [switch]){if($pair.Value.IsPresent){$a+="-"+$pair.Key}}
  else{$a+="-"+$pair.Key;$a+=[string]$pair.Value}
 }
 & node "$Workspace/gpu.cjs" pwsh @a
 if($LASTEXITCODE){throw 'Job failed. Read the editor log before retrying.'}
 return
}
if(!(Test-Path -LiteralPath "$Carrier/coolguy.glb")){throw "Missing Godot carrier in $Carrier"}
if($InstallInto -and (!(Test-Path -LiteralPath "$InstallInto/project.godot") -or (Test-Path -LiteralPath "$InstallInto/actors/$Name"))){throw 'Expected a Godot project and a fresh actor destination'}
if($Look -and $Name -in @('Nessa','Hale','Aster','Galen','Iris','Ellis','Maris','Fenn')){throw 'The new actor needs a different name from the eight built-in role names'}
if($Look -and !$InstallInto){$InstallInto="$Workspace/stress730/project"}
if($Look -and (!(Test-Path -LiteralPath "$InstallInto/project.godot") -or (Test-Path -LiteralPath "$InstallInto/actors/$Name"))){throw 'Look needs a compatible staging project with a fresh name'}
if(!$ConvertOnly){
 if((Test-Path -LiteralPath $root) -or (Test-Path -LiteralPath "$(Split-Path $studioFile)/Content/Workshop/$Name.uasset")){throw 'Choose a new name and output folder'}
 if(!(Test-Path -LiteralPath $Editor)){throw 'Missing Unreal Editor'}
 if($Photo){
  & python -B "$PSScriptRoot/reference.py" $Photo $root --model $Model --name $Name --preset $Preset
  if($LASTEXITCODE){throw 'Reference quality or model check failed'}
 }else{
  [IO.Directory]::CreateDirectory($root)|Out-Null
  ConvertTo-Json -InputObject @(@{name=$Name;preset=$Preset}) |Set-Content -LiteralPath "$root/characters.json" -Encoding utf8NoBOM
 }
 $log="$root/editor.log"
 $oldLayer=$env:__COMPAT_LAYER
 $oldJob=$env:MH_JOB
 try{
  $env:MH_JOB=$root
  $env:__COMPAT_LAYER='HIGHDPIAWARE'
  $params=@(('"'+$studioFile+'"'),('-ExecutePythonScript="'+$PSScriptRoot+'/create_ue.py"'),('-abslog="'+$log+'"'),'-unattended','-NoSplash','-NoSound','-NoP4','-NoLiveCoding','-NoCrashDialog')
  $process=Start-Process -FilePath $Editor -ArgumentList $params -WindowStyle Hidden -PassThru
  while(!$process.WaitForExit(3000)){
   if((Test-Path -LiteralPath $log) -and (Select-String -LiteralPath $log -Pattern 'appError called: Fatal error:' -Quiet)){
    $process.Kill();$process.WaitForExit();throw "Fatal editor error in $log"
   }
  }
  if($process.ExitCode -or !(Select-String -LiteralPath $log -Pattern 'MH730 complete' -Quiet)){throw "Editor did not finish. Inspect $log"}
 }finally{$env:MH_JOB=$oldJob;$env:__COMPAT_LAYER=$oldLayer}
}
$dir=Join-Path $root $Name
$receipt=Get-Content -LiteralPath "$dir/receipt.json" -Raw|ConvertFrom-Json
if($receipt.asset -cne "/Game/Workshop/$Name" -or (Get-FileHash -LiteralPath "$dir/head.glb").Hash -ne $receipt.sha256){throw 'Unverified donor'}
& python -B "$PSScriptRoot/heads.py" "$dir/head.glb" $Name "$root/game" --project $Carrier
if($LASTEXITCODE){throw 'GLB validation failed'}
if($InstallInto){
 [IO.Directory]::CreateDirectory("$InstallInto/actors")|Out-Null
 Copy-Item -LiteralPath "$root/game/actors/$Name" -Destination "$InstallInto/actors/$Name" -Recurse
}
if($Look){
 & python -B "$PSScriptRoot/style.py" $Name $Look --job $root --workspace $Workspace --project $InstallInto
 if($LASTEXITCODE){throw "Wardrobe assembly failed. Keep the existing job for diagnosis."}
}
Write-Output "UE asset $($receipt.asset)"
Write-Output "Godot overlay $root/game/actors/$Name/actor.tscn"
