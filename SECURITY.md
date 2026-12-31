# Security

This project controls a local Synthesizer V Studio session and can modify the open project. Treat every connected MCP host as trusted.

## Installation

The one-line installers fetch the installer code and project profiles from this
repository's main branch. They verify the platform archive against the SHA-256
list from the latest GitHub Release before extracting it. You can also use a
specific release's offline package. Setup runs with your user account. Build,
Setup and Doctor leave global client settings alone.

The separate `connect` command registers the local stdio server for the current
user after Setup exits. Client locations are declared in [installer/clients](installer/clients).
Existing same-name entries stay in place. The connector saves the original file
before editing and checks for concurrent changes before replacing it. Backups
may contain account details and credentials. Keep the printed backup directory
private. Backups stay on the machine after disconnection and uninstall.

`disconnect` removes only entries recorded by the connector. If other settings
have changed, it edits the live file instead of restoring the entire backup.
Modified registrations are preserved for review. `uninstall` also restores or
removes managed SynthV scripts and retires the installation. A changed
application directory is saved next to the backups.

## Defaults

- The MCP transport is local stdio.
- The bridge does not listen on a TCP port.
- The bridge does not upload project data or call external APIs.
- Note and Smart Pitch edits and deletes require fresh fingerprints. Contexts
  and guards are scoped to their target and invalidated on session changes.
  Shared Group edits require explicit consent and a fresh reference count.
- The local IPC directory retains up to 100 write receipts for the current
  session and build. Receipts contain correlation IDs, action names and
  outcomes. They confer no edit permissions. Check a delayed write by trace ID
  and read the target again before retrying.
- Script data is restricted to the `synthv-agent-bridge.` namespace.
- Local WAV analysis and slicing require explicit absolute paths and rights
  confirmation. Export checks full-file fingerprints, writes only to a fresh
  folder beside the first source and uses no SynthV Undo. MCP returns numbers
  and receipts. It does not capture, play or upload audio for these actions.
- Native rendering requires the correct stopped project, an open Render panel
  and a matching local destination. The macOS AX or Windows UIA helper sets a
  fresh filename prefix and invokes export. It leaves that prefix in the panel.
  Every enabled output may be written. The helper never requests system access.
  If dispatch is uncertain, inspect the output directory before retrying.
- The tuning CLI launches a separate stdio process with the launch policy.
  Each native render and each edit consumes a write. Desktop handoff waits for
  an external operator's files. The server cannot restrict this operator.
  Keep the project and panel unchanged during a run. After a crash, verify
  that no process owns a reported lock and no export is running before removing it.
- A command preview opens no Undo record. A content edit uses one Undo record.
  A partial change can require manual Undo. Transactions are disabled.
- The optional side panel shows connection status and can request a Bridge
  reload. It has no editing or approval controls.

## Project files

The [six project commands](docs/actions.md#project-files) control SynthV through
desktop accessibility APIs. On macOS, Open sends the document URL to the verified
Studio PID directly. Only SynthV reads or writes the contents of `.svp`
files. For multiple instances, isolate each IPC directory and set
`SYNTHV_AGENT_PROJECT_PID` to the matching process ID in each server environment.

Use the latest `projectId` as `expectedProjectId` for preview and execution.
Open, New, Close and trial copies require a clean project. Save As can preserve
unsaved edits in a new file. Save As and trial copies reject existing paths. There is no
Undo or automatic retry. If a dialog appears or a command times out, check
SynthV and reread the project state before issuing another command.

## Per-process limits

Set `SYNTHV_AGENT_BRIDGE_POLICY` at launch to restrict actions, write targets,
counts or duration. See [.env.example](.env.example). A configured policy
stops project writes on session changes. A process restart resets the limits.
Use the `actions` allowlist to restrict UI access, including the clipboard.
`maxWrites: 0` and `sv_status` with `stopWrites` block both project writes and local audio exports. They do not disable UI actions.
These controls apply to one MCP process. Protect the local IPC directory
against other processes.

## Operational guidance

- Save or duplicate important projects before testing automation.
- Do not place the IPC directory on a shared or remotely writable filesystem.
- Do not expose this server through an unauthenticated remote MCP proxy.
- Review tool calls that delete notes, Groups, references, Retakes, or
  automation points.
- `host_clipboard` can read or replace local clipboard text, and `show_dialog`
  can display a modal SynthV dialog. Only grant these tools to a trusted MCP
  host.
- `stopWrites` cancels queued commands and blocks new command writes until
  MCP restart. A command already claimed by SynthV may still finish.
- After a timeout or cancellation, use `sv_status` with `operation: "receipt"`
  and the original `traceId`. Receipts are bounded to 100 recent requests in
  this process. If the result remains unknown, reread the target before any
  retry. When `undoRequired` is true, inspect the project and use SynthV Undo
  before continuing edits.

Report a suspected vulnerability privately to the repository owner rather than opening a public issue with exploit details.
