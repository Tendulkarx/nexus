# Remote editing: what a save checks, and its limits

The in-app editor and the external-editor round trip both remember a SHA-256 of the file they opened. Before a save they
read the remote file again and upload only if it still matches. The upload goes to a temporary file, and once it is
complete the remote file is read a second time, right before it is replaced. If it changed during the upload, or can't be
read any more, it is left alone and you are asked. Size and modification time aren't used: SFTP times are
whole seconds, and FTP times are often to the minute or missing.

| | SFTP / SSH | FTP / FTPS |
| --- | --- | --- |
| Remote file changed | Detected, asks | Detected, asks |
| Remote file deleted | Detected, asks | Reported as "couldn't check", asks (reply 550 also means "not readable") |
| Remote file can't be read | Asks | Asks |
| Search opens at the matching line | Yes, needs `grep` and shell access | No: FTP can't run commands |

Agreeing to overwrite covers only the version just reported. If the file changes again, the save asks again. When the
version couldn't be determined, the agreement covers only that one save.

## Limits

- A change made between the second check and the rename straight after it isn't detected. Neither protocol has a
  conditional replace, so this gap can be made short but not closed.
- A file in a folder you can't add files to can't be saved from either editor: with no room for the temporary file, the
  only way left is writing over the original, and an interruption would cut it off. The save fails, the server's copy
  stays as it was and so do your changes. Uploads from the file panes fail the same way.
- An SFTP server without `posix-rename@openssh.com` gets a two-step swap: the original is renamed to
  `.<name>.<random>.nexus-backup`, then the new file takes its name. If the connection drops between the two, the file
  is missing under its own name until you rename that backup.
- Over FTP, a server that won't rename onto an existing file gets a two-step swap, which makes the gap slightly longer.
- Documents belong to the server, port, user and jump host they were opened from. If the saved connection was edited to
  go elsewhere, reconnecting is refused while any of them has unsaved changes, and unchanged ones are closed. If it now
  leads to a connection without files (mosh, say), reconnecting is refused while any document is open.
- If the same server comes back without SFTP, open documents stay in the tab's Editor view beside the terminal. They
  can't be saved until a reconnect finds SFTP again.
- The in-app editor takes UTF-8 text under 256 KB. Other files are refused, because saving would damage or cut them.
- Unsaved buffers are held in memory only, so a crash or force quit loses them.
- Uploading needs a private scratch file, deleted straight after the save. A crash during a save can leave it in the
  temp folder.
- An external-editor save downloads the file twice to check it, before and after uploading, which roughly triples the
  traffic for large files.
- If a session ends with external edits not yet uploaded, the local copy is kept and a dialog says where. If the editor
  is part-way through replacing the file, the dialog names the replacement or backup that's there, or the folder if it
  can't tell which file has the changes. Copies stay in the system's temp folder, which macOS clears out in time.
- Nexus can't tell a replacement from an editor's own swap or backup file, so any file beside the copy counts as unsaved
  changes, when a session ends and when quitting, even if the copy itself is on the server.
- Quitting asks about external edits that aren't on the server, and deletes only the copies it asked about, as they were
  then. If one is saved again, or another is, while the question is open, it asks again. They are deleted only as Nexus
  exits. One saved after the answer isn't uploaded: it is kept, and a dialog says where.
- An editor that writes into a file it already has open, in the instant Nexus deletes that copy, can still lose that
  write. A save made after Nexus has exited goes nowhere near the server; some editors recreate the temp folder for it.
- The in-app editor takes no changes from the moment the quit question appears until Nexus exits or you cancel. A window
  that doesn't respond within a second isn't covered by your answer and asks again when it closes.
- If you agree to quit and then cancel at that later question, connections are already closed. External copies with
  changes are kept, and a dialog says where, even if you had agreed to discard them.
- Unsaved documents don't move to a popped-out window, so popping out is refused until they're saved or closed.
