' Service Manager - start hidden at Windows logon (installed by autostart-on.bat). No window.
' Waits up to 2 minutes for the F: drive, then runs node server.js. If port 9000 is already in use, node just exits.
Option Explicit
Dim fso, sh, dir, node, i
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = "F:\works\service-manager"
For i = 1 To 24
  If fso.FolderExists(dir) Then Exit For
  WScript.Sleep 5000
Next
If Not fso.FolderExists(dir) Then WScript.Quit 1
node = "F:\works\node-v26.13.1-win-x64\node.exe"
If Not fso.FileExists(node) Then node = "node"
If Not fso.FolderExists(dir & "\logs") Then fso.CreateFolder(dir & "\logs")
sh.CurrentDirectory = dir
sh.Run "cmd /c chcp 65001 >nul & """ & node & """ server.js >> logs\_autostart.log 2>&1", 0, False
