@echo off
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*chat-demo*scripts*serve-dist.mjs*' -or $_.CommandLine -like '*chat-demo*scripts*service-daemon.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"
