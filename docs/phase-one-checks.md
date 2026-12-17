# Phase 1 checks

## Inspect a local failure report

Open **File → About Forge3D Studio → Local failure reports**. Review the
record before choosing **Copy reports**. Copying writes the displayed JSON
to your clipboard. Studio does not send the report anywhere. If clipboard
access is unavailable, the text can be selected in the dialog.

The Studio profile holds `diagnostics/reports-v1.json`. Its 65,536-byte
limit includes the current session. When a new record would exceed the
limit, the oldest complete records expire first. A clean shutdown clears
the open-session marker. A subsequent launch can identify an unexpected
exit from a remaining marker. A report for that exit uses the last persisted
observation. Its detection timestamp is the next startup, so it cannot
establish the exact instant of the exit.

The report contains the native source and executable digests, primary
display adapter PCI vendor and model, shell private bytes, activity, last
submitted frame, wall-clock times in milliseconds since the Unix epoch,
and observed recovery. A missing measurement stays null. The primary
display can differ from a compute device. Frame submission alone cannot
establish when pixels first reached the display.

The shell checks active viewport progress every second. Five seconds
without a submitted frame during pending navigation triggers one report
until progress resumes or the viewport sleeps. The shell can observe
WebView2 failures independently of JavaScript. The worker reports
unexpected termination and timeouts separately. A worker response
establishes worker availability. It cannot certify file publication.
Relaunch and recovery have separate timestamps. The first recovery and
the first observed progress after relaunch are recorded independently. A
pending result or a null observation means no applicable progress has
been seen at that stage.

The support record accepts a closed set of operations and statuses.
It excludes project contents, command text, credentials, personal paths,
error strings and screenshots. Installer failure and confirmed project
corruption are distinct field categories. A failed open or missing file
cannot establish corruption. Concurrent sessions, an unavailable profile
directory for diagnostics, malformed data or a write failure can prevent
persistence. About shows a warning when reports are in memory only.
After a write failure the session retains its exclusive lock and retries
on subsequent activity and shutdown. An empty `session.end` file reserves
a handle at startup. If the final journal replacement fails, Studio tries
to write the last saved journal's 32-byte SHA-256 digest there. A matching
digest suppresses a false crash report for that session only. If both
writes fail, the next launch can only see the last durable state.

## Development checks

Use a fresh output directory for each attempt. Preserve the first failure
and keep the exact bytes tested. Run GPU work one process at a time on the
reference host. These diagnostics do not grant release credit.

- **A01** uses `scripts/phase-a/integrated_freeze.py`. Run `engine` for the
  named revisions and `studio` before compilation. The latter restores the
  current sources twice and tests a changed byte and a real LFS pointer
  in the second disposable copy. Use `payloads` after independently
  extracting both installers. A source change requires a new Studio
  capture. Compare the loose shell and NSIS payloads using the actual
  bundle marker.
- **A02** uses `scripts/phase-a/integrated_identity.py`. Use the same
  interpreter for the four wheel archives and all three refusal probes.
  Keep each neutral import log and shell response.
- **A03** uses `scripts/phase-a/a03_baseline.py`. Supply the frozen
  unguarded source, its A01 manifest via `--frozen-inputs`, its Offline
  shell, the control and public 1.53.1 directories. Reconstruct the local
  files and deletions in the original package manifest before running
  `a01_freeze.py`. A clean checkout at the recorded commit omits changes.
  The runner checks the source tree, service, test cases, fixtures, shell
  and engine modules before and after the pair. Keep the original seven
  failures separate from later typed refusals.
- **A04** uses `scripts/phase-a/a04_conformance.py --verify-fixtures`.
  [Reader conformance](renderer-contract.md#55-reader-conformance) describes
  the paired field audit. In each supported E01 lane the native tests
  run 63 action and boundary combinations. Rust checks each receipt as
  it is emitted. Python rereads the evidence and checks 55 active and
  90 queued receipts, 8 in-memory preview errors and 36 queued jobs
  discarded on project changes. Keep the nine boundary logs, 63 saved
  projects and 217 published files per lane with their recorded hashes.
- **2.5** runs in `npm test`. The external command harness stays under
  `scripts/rev3`. Use `default-off.mjs` to check the packaged global
  namespace separately.
- **6.1** uses `scripts/phase-e/e01_matrix.py <new-directory> --studio-only`.
  Check the registered identities against the original logs and JUnit.
  `scripts/rev3/verify_ci.py` requires the exact clean checked-out revision,
  the sibling A01 evidence directory and the seven A02 receipts. The
  protected jobs and complete Phase E run are separate qualification work.

## Measurement and failure injection

Run `node scripts/phase-e/replay_motion_matrix.mjs <new-directory> <python>`
to exercise E05, both paired variants and the release supplement. Generate
one with `scripts/phase-e/qi_extra_motion.py` and the desired mode.
The generator binds the control or candidate wheel and native digest.
The generated module imports the same source tree. Keep that tree and
the source hashes with the run.

Use `scripts/phase-e/phase1_motion.py --e02 <verified-directory> --out <new-directory> --mode e05`
to execute and independently review one 30-second take in each of the 16
lanes. Choose `before` with `--control <folder containing payload.json and Offline>`
or `after` for the 40-lane paired samplers. Choose `release` for the 24-lane
supplement. Add `--lane <name>` to isolate a fault. Only the original control
shell runs in the before case. A failed lane retains its data and the same
engine guards apply to shorter investigations.

Add `--inject-stalls` with a single active lane to rehearse P03 on the
running application. For example, use `--mode e05 --lane swiss-eco-webgpu-active`,
then an orbit lane in each paired runner and a pan or fly lane in release.
The regular measurement runs first. The same collector then observes four
760 ms main-thread stalls, an empty drive, healthy input and an idle
control, once over 2.5 seconds and once over 30 seconds. A separate page
observer records pointer events and submitted frames. The verification
checks the exact gap at the injected callback, the overlapping long task,
the independent counts, every interval and the hashes of all 14 traces.
The fault option is restricted to diagnostics and cannot generate a
qualification score.

For a focused packaged measurement use `e05_perf_a11y.mjs --motion-only`
with `--exe`, `--out`, and optionally `--motion-lane`. Each active warm-up
and take must contain at least two moves and two frames. The first and last
sample must match the independent inventory. All gaps, including both
boundaries, must be at most 500 ms. The raw traces retain move, navigation,
submission, queue and long-task timing. The collector reports input to
submission separately from the compositor's first changed terrain sample.
The compositor times are upper bounds for an instrumented open and reload.
Both probes use a patch up to 480 × 280 pixels centered up to 60 pixels
below the canvas midpoint. A smaller center patch missed low-saturation
slopes in Swiss and Bryce. Reject a patch if any 6-bit RGB group covers
60% or more of it. Compatibility needs at least 25 such groups, WebGPU
needs 150. For low-saturation WebGPU terrain with 25–149 groups, require
at least 150 groups at 7 bits per channel and a channel range of at least
12 levels in at least one quarter of complete 16 × 16 pixel tiles.
Keep the original failed patches and record the coarse and fine counts.
A changed patch must differ by at least 4 levels on average after input,
navigation and a matching frame. A loading transition cannot qualify.
The GPU queue wait has independent cold and warm budgets of 5,000 and
2,000 ms. A fast take cannot erase an over-budget wait.

`scripts/phase-e/phase1_desktop.py --e02 <verified-directory> --out <new-directory>`
rechecks the package and uses its Offline executable. Select
`--check diagnostic_faults` or `--check native_motion` to isolate a check.
The first uses disposable profiles, a deliberate page crash, a debugger
pause after navigation, loss of a live GPU device and abrupt termination
of the owned shell. It also checks a quiet viewport and unavailable
storage. Clipboard writes are intercepted in that test page only. The
native control needs an interactive Windows desktop. It waits for idle
input. If Windows refuses focus, the probe can restore the owned window
and click its title bar only after confirming the window and hit target.
It restores the window order, moves the OS cursor within the viewport and
checks cropped display pixels. It aborts on unexpected pointer movement,
occlusion or lost focus.

Use `--native-python <path-to-python.exe>` with a dedicated Windows x64
Python 3.13 environment. The protected job installs NumPy and pywin32 from
`scripts/phase-e/native-mouse-windows.txt` with `--only-binary=:all:`,
`--no-deps` and `--require-hashes`. The control runs in isolated mode to
exclude user packages and the renderer's import path. The Studio shell
continues to use the independently verified engine interpreter.

## Release defect review

Use the versioned [defect register](../scripts/phase-f/defects.json).
Issue IDs are independent of roadmap IDs. Preserve the original issue ID,
affected build, steps, trace path and SHA-256 when revising an issue. Add
a new revision and keep each earlier register under the private evidence
root. Include an ordered `history` list of their relative paths and SHA-256
digests, starting with revision 1. Preserve all earlier entries and append
the previous register. The gate rejects a missing revision, dropped issue,
changed original or changed affected build. Reopening retains that original. Severity 0 covers critical
security, data loss and corruption. Severity 1 covers crashes, hangs,
broken exports and unusable core features. Severity 2 denotes a significant
issue with a workaround. At final review an open or reopened severity 2
issue still needs a fix or an explicit deferral. It keeps its original
state and counts until that decision is recorded. Severity 3 covers minor problems.

The F01 register's `defectReview` references a local JSON file by relative
path and SHA-256. It has schema 1, the exact F01 candidate identity, the
register SHA-256, an explicit `complete` decision and one result per issue
ID. Every referenced file must remain inside that evidence root.

For each fixed severity 0 or 1 issue, list the registered automated tests
with their original failing and candidate passing receipts. The first must
identify the original build and trace hash. The second must name the same
candidate, have positive attempts, all passed, no skips and no recurrence.
A deferred severity 2 issue needs a decision with an approver's name,
approval and due dates, verified workaround, follow-up issue and explicit
acceptance. Synthetic examples are in
[the gate tests](../tests/test_defect_gate.py).

Run `scripts/phase-f/defect_gate.py --root <evidence> --f01-register <register> --out <report>`.
Missing proof, an untriaged finding or an unresolved critical or major
defect blocks promotion. Counts with an empty denominator establish no
coverage rate. Final closure belongs to the reviewed candidate.
