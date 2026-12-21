Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "d:\AI_Workspace\01_Projekts\chat-demo"
WshShell.Run """C:\Program Files\nodejs\node.exe"" ""d:\AI_Workspace\01_Projekts\chat-demo\scripts\service-daemon.mjs""", 0, False
