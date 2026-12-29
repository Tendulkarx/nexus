# Transfers: recovery, and its limits

The Transfers tab lists every session's uploads and downloads. Open it from the status bar, the Tools sidebar or the
command palette. A transfer that fails, loses its connection or is cut off by quitting stays there and can be retried.
Unfinished ones come back as paused after a restart and never start by themselves.

Retry uses an open connection to the same server, or reconnects through the saved one. When the saved SHA-256
fingerprint still matches the source and the staged partial hash matches the source prefix, Nexus
continues from that byte offset. SFTP writes to a transfer-specific temporary file; FTP uses REST for downloads and
APPE for uploads. FTP upload resume also requires the server listing to identify the private temp as a regular file.
If the source changed, the transfer stops for a decision. A missing partial starts again from byte zero; if an existing
partial cannot be verified, Nexus stops and shows its path for manual review instead of deleting or abandoning it.
It never appends to an unverified partial or writes directly over the destination.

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
- A persistent download fingerprints its source before copying and verifies the staged result, even into an empty
  place. A file that changes while being read can therefore fail instead of producing a partial snapshot.
- A file queued for download that changed on the server before its first attempt is downloaded as it is then.
- On a server without modification times a download's source is compared by size alone.

|                            | SFTP / SSH    | FTP / FTPS                                                           |
| -------------------------- | ------------- | -------------------------------------------------------------------- |
| At once per session        | 3             | 1                                                                    |
| Time precision             | Whole seconds | Seconds with `MDTM`; otherwise from the listing, often to the minute |
| No time from the server    | Asks          | Asks                                                                 |
| Server refuses the check   | Asks          | Asks                                                                 |
| Dropped connection noticed | At once       | At the next command                                                  |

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

## Scheduled transfers

The Transfers tab can schedule a one-time transfer of a single file through a saved SFTP, SSH, FTP or FTPS profile.
Folders, ad-hoc connections and automatic overwrite are unsupported. Nexus must be running at the scheduled time;
after a restart, a schedule whose time passed is marked missed and is never replayed. A run interrupted after it starts
is marked failed rather than restarted automatically.

Schedules store the profile id, server/account/route snapshot, paths, run time and (for uploads) the local source stamp
in `transfer-schedules.json`. They never copy credentials; when a run starts, main uses the saved profile and its
credential vault. A changed server, account or route must be rescheduled, and connections that need an interactive
password or MFA prompt cannot be completed unattended. Unknown or changed SSH host keys still require the normal trust
dialog, which may wait for a user. Uploads must still match the local source stamp captured when
scheduled. Downloads capture the remote source when the run begins and verify it again during the copy. A destination
must be empty when the transfer starts and remain empty until the atomic replace; an existing or unverifiable
destination becomes a conflict and is not overwritten. Use the normal Transfers queue to review and retry a conflict
or failure.

## Limits

- A change that keeps both the size and the modification time isn't noticed. On FTP without `MDTM`, that includes a
  same-sized change within the same minute.
- Resume uses a SHA-256 source fingerprint in addition to the size/time checks, and verifies the staged bytes before
  continuing. This reads the source and staged partial before a retry; large transfers can therefore require
  substantial extra I/O. If FTP refuses `REST` or `APPE`, hides a partial from listings, or cannot verify it, the
  transfer stops and shows the partial path for review. Downloads without a usable source size cannot continue by offset.
- A change in the instant between the last check and the rename isn't noticed. Neither protocol has a conditional rename.
- Persistent downloads read the full remote file before copying it. Rapidly growing files may fail the fingerprint
  check; pause writes or use the remote log viewer instead.
- An existing file in a folder you can't add files to can't be replaced: there's no room for the temporary file, and
  writing straight over the original could leave it cut off. The upload fails and the server's copy stays as it was.
- Losing the connection can leave hidden staging files on the server or Mac. Nexus retains the partial for retry; if
  it cannot safely reuse one, review the displayed path and move or remove it only if appropriate before retrying.
  Transfers saved before byte-resume metadata was introduced start fresh rather than trusting their old partial.
- Older SFTP upload retries without a recorded staging location stop for manual review: a destination symlink may
  have pointed elsewhere, so the displayed candidate is not necessarily the original location.
- Keep Both cannot change a stopped transfer's destination while it has a recorded partial. Keep that transfer listed
  and start a separate transfer to the other name instead.
- `transfers.json` can be a few seconds behind if Nexus crashes. A transfer that had just finished then comes back as
  paused, and retrying it finds the destination changed and asks.
- Quick Connect transfers can't reconnect by themselves. Connect to the same server again, then retry.
- Editing a saved connection's address, port, user or jump host makes its old transfers refuse to run on it.
- Cancelled transfers can be retried until Nexus quits. Transfers started by a folder sync aren't kept after a restart;
  run the sync again.
- Paths, server addresses, a SHA-256 source fingerprint and an opaque temp token are stored in `transfers.json`.
  File contents, passwords and passphrases aren't.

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
