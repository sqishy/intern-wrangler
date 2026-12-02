# Samples CPU of the app's process tree (electron + its claude/OpenConsole/conhost children) once a second,
# as % of ONE core (100 = one core busy), from TotalProcessorTime deltas. Independent check on app.getAppMetrics().
param([int]$Seconds = 30, [string]$Out = "scratch/cpu-ext.csv", [string]$Label = "run")
$cores = [Environment]::ProcessorCount
function Tree {
  $all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
  $roots = $all | Where-Object { $_.Name -eq 'electron.exe' }
  $ids = @{}; foreach ($r in $roots) { $ids[[int]$r.ProcessId] = $r.Name }
  do { $n = $ids.Count
    foreach ($p in $all) { if ($ids.ContainsKey([int]$p.ParentProcessId) -and -not $ids.ContainsKey([int]$p.ProcessId)) { $ids[[int]$p.ProcessId] = $p.Name } }
  } while ($ids.Count -ne $n)
  return $ids
}
if (-not (Test-Path $Out)) { "label,t,pid,name,cpu_pct_one_core" | Out-File -Encoding utf8 $Out }
$prev = @{}; $t0 = Get-Date
for ($i = 0; $i -le $Seconds; $i++) {
  $ids = Tree; $now = Get-Date
  foreach ($id in $ids.Keys) {
    $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if (-not $p) { continue }
    $cpu = $p.TotalProcessorTime.TotalMilliseconds
    if ($prev.ContainsKey($id)) {
      $dt = ($now - $prev[$id].at).TotalMilliseconds
      $pct = [math]::Round(100 * ($cpu - $prev[$id].cpu) / $dt, 1)
      "$Label,$([math]::Round(($now-$t0).TotalSeconds,1)),$id,$($ids[$id]),$pct" | Out-File -Append -Encoding utf8 $Out
    }
    $prev[$id] = @{ cpu = $cpu; at = $now }
  }
  Start-Sleep -Milliseconds 1000
}
