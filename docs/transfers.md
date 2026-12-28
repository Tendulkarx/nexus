# Transfers: recovery, and its limits

The Transfers tab lists every session's uploads and downloads. Open it from the status bar, the Tools sidebar or the
command palette. A transfer that fails, loses its connection or is cut off by quitting stays there and can be retried.
Unfinished ones come back as paused after a restart and never start by themselves.

Retry uses an open connection to the same server, or reconnects through the saved one. It always copies the file again
from the beginning. Neither SFTP nor FTP transfers here resume part-way.

## What a retry checks

Each attempt notes the size and modification time of the source and the destination. A retry compares both before
copying, and the destination again right before replacing it. If something differs, or can't be checked, the transfer
stops and asks.

A first attempt checks the destination at both points too. It stops and asks when it can't find out what is there, and
when a file appeared or changed while the data was being copied. An answer covers only the files as they were shown. If
they change again, it asks again.

In a folder transfer, Replace covers the files that were in the destination folder when it was queued, as they were then.
A file that turns up later, changes while it waits, or can't be compared any more asks. So does one the server gives no
modification time for, since a change to it couldn't be noticed.

The source is checked as well:

- An upload's source is noted when it is queued, and compared before copying and again before the upload is put in place.
  A file you edit while it waits or is being sent asks instead of going up as the one you picked.
- A download's source is compared again only when the download would replace something. Into an empty place it finishes
  even if the source changed, so a log that keeps growing can be fetched.
- A file queued for download that changed on the server before its first attempt is downloaded as it is then.
- On a server without modification times a download's source is compared by size alone.

| | SFTP / SSH | FTP / FTPS |
| --- | --- | --- |
| At once per session | 3 | 1 |
| Time precision | Whole seconds | Seconds with `MDTM`; otherwise from the listing, often to the minute |
| No time from the server | Asks | Asks |
| Server refuses the check | Asks | Asks |
| Dropped connection noticed | At once | At the next command |

## When an FTP server counts as saying "nothing there"

FTP has no clear answer for a missing file: reply 550 also means "not readable" or "not a plain file", and some servers
answer an unreadable folder with an empty listing. A listing is never proof by itself. Servers can leave out dotfiles, files
you can't read or files matching a pattern, and can stop after a set number of entries. None of `LIST`, `MLSD` and `NLST`
has a way to say that something was left out, so Nexus can't tell a complete listing from an incomplete one.

Before a transfer, Nexus therefore also asks about the path itself, with `SIZE` and then with `RNFR`. `RNFR` is the first
half of a rename and is accepted only for something that exists; without the second half nothing is renamed. A file counts
as absent only when all of these hold:

- its folder could be listed, and the file wasn't in it;
- `RNFR` was refused with a 550;
- the 550 to `SIZE` or `RNFR` says in words that the file doesn't exist, and neither mentions access.

Otherwise it is unknown: transfers ask, and a sync leaves the file alone. Some servers only ever give vague replies.
vsftpd is one: "Could not get file size", "RNFR command failed". On those, every upload of a new file asks, and Replace
sends it. A sync doesn't upload new files there; choose Replace for them in the Transfers tab. Downloads, and uploads over
files the server does report, work as usual.

A server that hides a file from its listing and also says it doesn't exist when asked can still make it look absent. If
such a server then refuses to put the upload in place because of that file, Nexus stops and asks rather than moving the
file aside. If it overwrites without complaint, nothing can be noticed.

## Limits

- A change that keeps both the size and the modification time isn't noticed. On FTP without `MDTM`, that includes a
  same-sized change within the same minute.
- A change in the instant between the last check and the rename isn't noticed. Neither protocol has a conditional rename.
- An existing file in a folder you can't add files to can't be replaced: there's no room for the temporary file, and
  writing straight over the original could leave it cut off. The upload fails and the server's copy stays as it was.
- Losing the connection during an upload can leave a hidden `.<name>.<random>.nexus-part` file on the server.
- `transfers.json` can be a few seconds behind if Nexus crashes. A transfer that had just finished then comes back as
  paused, and retrying it finds the destination changed and asks.
- Quick Connect transfers can't reconnect by themselves. Connect to the same server again, then retry.
- Editing a saved connection's address, port, user or jump host makes its old transfers refuse to run on it.
- Cancelled transfers can be retried until Nexus quits. Transfers started by a folder sync aren't kept after a restart;
  run the sync again.
- Paths and server addresses are stored in `transfers.json`. File contents, passwords and passphrases aren't.

## Folder sync

Two-way sync lists a file that differs on both sides as a conflict, and you choose Local, Remote or Skip for each one.
Skip is the default. There is no record of the last sync, so Nexus never picks a side itself.

The preview notes the size and modification time of both sides of every file in the plan. Just before a file is copied,
replaced or deleted, both sides are compared with that note, and a copy is checked again before it replaces anything.
If either side changed, appeared or went away, that file is left alone and the rest carry on. Preview again to review it.

- When anything is skipped, stopped or fails, the dialog stays open and lists every such file with the reason.
- On a server that reports no modification times, nothing existing is replaced or deleted by a sync, because a change
  couldn't be noticed. New files are still copied.
- Over FTP, "Delete files that only exist on the other side" never deletes files on this Mac, because a file missing from
  an FTP listing may still be on the server. The preview says how many files were kept for that reason. Mirroring to an
  FTP server still deletes there: that depends on the file being gone from this Mac, which can be checked. Mirroring over
  SFTP deletes on both sides as usual.
- Upload-only and download-only leave out files that are newer on the other side; the preview doesn't list them.
- Over FTP the preview asks the server about each file in the plan, so a plan with many files takes longer. What to do
  with a file is decided from that answer, not from the listing: a matching size doesn't show that it's the same file.
- A copy stopped this way also appears in the Transfers tab, where you can still replace the file or keep both.
