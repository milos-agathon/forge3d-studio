# Phase E qualification

Run the evidence collector from the Phase E checkout with the pinned wheels, the RTX reference host, the previous supported Standard installer, and the Field executable. Use a fresh output directory for each run. The collector records the product and test inputs before and after the run. Full acceptance requires all five items and matching source, archive, and extracted-file hashes.

```powershell
python scripts/phase-e/run_e_evidence.py
```

`--only` runs a subset and leaves full acceptance incomplete. To reuse verified packages, supply `--existing-pkg`, `--existing-extract`, and `--existing-payload-report`. An installer that predates a source change must be rebuilt. Keep the archived result with its original source manifest.

Use `--desktop-python` and `--desktop-scratch` to place the packaged E03 and E05 interpreter and wheel staging on the reference host's SSD. The runners verify the wheel hashes and record the engine selected by each app.

Packaging reads the embedded frontend manifest from the release executable before creating the installers. The archive verifier checks the same executable hash in both editions, compares static asset bytes with the independent frontend build, and checks the entry points in Tauri's CSP-adjusted HTML.

Set `FORGE3D_STUDIO_C07_TEST_SOURCE` to a clean checkout of Forge3D `32ccbde3373d732620c44e7eee1bcb3b4ef7c050`, the C07 defect-fix revision the candidate wheel is built from. Its committed goldens match the corrected albedo encoding. Materialize the Fuji and Rainier Git LFS test rasters for that revision. Phase E verifies their digests and retains the source revision and installed C07 wheel identity. The Studio matrix can also run independently with `e01_matrix.py --studio-only`.

Place the C07 checkout outside any parent Cargo workspace so that the native virtual texture packer uses the engine's lockfile. Set `TEMP` and `TMP` to local SSD scratch for the two upstream 600-frame cache timing tests. The full collector runs them in a dedicated process, archives their files in `E01/upstream-engine/scene-pacing`, and includes their exact JUnit IDs in the regression inventory. Both original speed and fidelity requirements apply.

The supported Windows contract comes from Forge3D PR #369 at `9b848acdf47af377d9557501d3aa888c96417b42` plus the C07 defect fix `32ccbde3373d732620c44e7eee1bcb3b4ef7c050`. That fix closes the ORBIS coarse-prefill race, encodes untextured albedo once, and supports the OIDN 0.2 flat C API. It also re-baselines the engine goldens that recorded the double-decoded albedo. Use its `c07r2` archive (SHA-256 `56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb`) and loaded native module (`a8c9cb9976a9862ca49c06e36f8329555452c3a8d4a5177c8c580ffd22b9c526`). The superseded `final`, `final2` and `final3` archives and the public wheels share its version string. Keep them out of the positive candidate lane. The private control remains a separate lane.

The owner can dispatch the Windows GPU job on main on the dedicated qualification runner. Point `FORGE3D_STUDIO_QUALIFICATION_ROOT` at the local archive containing the control and historical negative fixtures. Keep the four provisioned wheels and the OIDN environment outside the CI checkout. The job hashes the loaded binaries, registered suites, input locks, real LFS files and run logs. It retains raw output locally and archives the digest manifest on success.

## Packaged viewport parity

E03 retains the viewport compositor captures, the scene captures used for comparison, and the foreground masks. Each capture requires successful loads for the saved terrain, mesh, environment, and cartography assets that apply to the scene and a submitted frame. The asymmetric HDRI and Fuji GLB have independent pixel checks. The native output comparison includes both keyed frames and the lower-resolution preview.

For a viewport rerun, pass `--matrix-native-replay` to `e03_parity.mjs` with the preceding E03 report and `--matrix-fixtures` with its saved fixtures. The rerun checks the shell, source, wheel, fixture assets and native image hashes before carrying forward a native receipt. It renders any case whose prior receipt fails verification.

## Clean Windows guests

Run [the guest harness](../scripts/phase-e/e04_clean_windows_vm.ps1) once per scenario in a restored Windows x64 guest. Keep the VM receipts and their packet traces together under the directory passed to `--vm-receipts`.

Retain every Packet Monitor ETL segment and the Windows Filtering Platform connection events for each guest. The verifier hashes every recorded segment before it accepts the receipt. [Microsoft Packet Monitor](https://learn.microsoft.com/en-us/windows-server/networking/technologies/pktmon/pktmon)

For the isolated Offline starter check, provide the separately installed Python interpreter and pinned C07 wheel from local media using `-EnginePython` and `-WheelRoot`. Keep the guest isolated while installing WebView2 and opening the starters. The installed-engine matrix exercises the absent interpreter separately.

| Scenario | Snapshot and inputs |
|---|---|
| `online-standard` | WebView2 absent, clean install directory, outbound access |
| `blocked-standard` | WebView2 absent and a prior Studio installation. Retain the observed WebView2 installer error and pass both paths to the harness. |
| `offline-standard` | WebView2 present and a clean install directory |
| `isolated-offline` | WebView2 absent and a clean install directory |
| `missing-curl` | WebView2 present and the system curl executable absent |
| `lifecycle` | WebView2 present, the verified previous installer, the qualification interpreter and wheel directories, and the missing-curl receipt. Supply a dedicated writable volume smaller than 512 MiB for the disk-full lane. |

Set `-PackageDir`, `-SnapshotId`, `-Scenario`, and `-OutDir` for each run. Pass the previous installer and its recorded digest as `-PreviousInstaller` and `-PreviousSha256`. Supply the wheel archives in subdirectories named `c07-candidate`, `pinned-control-98040910`, and `public-1.53.1` under `-WheelRoot`. Pass the missing-curl run's `faults/fault-receipt.json` as `-MissingCurlReceipt`.

For a blocked Standard snapshot that starts with external networking isolated, record the IPv4 address of `go.microsoft.com` during guest preparation, add its mapping to the guest hosts file and pass it as `-BootstrapAddress`. The harness checks the mapping, records a denied HTTPS connection to the recorded endpoint, and retains the installer’s observed dialog and exit code.

Sign in to the guest desktop with the test account and run the installer harness elevated in that session. The harness launches the installed app with that account's standard desktop token so WebView2 honors the loopback test flags. The installers and Windows fault setup use the elevated token. The standard-user task records its worker's exit code in `interactive-exit.json`, and the elevated launcher completes on that file rather than on scheduler run times. The launcher keeps the scheduler state it observed in `launcher-state.json`, and the worker keeps a timestamped `worker-trace.log`. [Microsoft WebView2 privilege guidance](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/security#recommended-privilege-level-for-webview2-host-applications)

For standalone desktop checks using Edge WebDriver, set `FORGE3D_E04_EDGEDRIVER` to the verified Microsoft-signed driver matching the installed WebView2 Runtime. The test attaches to the loopback debugger address returned by the driver. [Microsoft Edge WebDriver for WebView2](https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/webdriver)

The lifecycle checks create an actual autosave from an unsaved exposure edit and reopen it after each transition. The report retains the original project and referenced-file digests. The download checks capture the retry sizes and staged files during each fault. The concurrency check verifies that two installed Studio processes with different Windows owner SIDs complete overlapping downloads to a shared fixture cache.

The lifecycle lane can span several guest boots. When the Windows License Manager service runs, the harness assumes the guest may shut down about one hour after boot. It runs a step only if the step's time budget fits before 55 minutes after the last boot. Otherwise it records progress in `lifecycle-state.json` and exits with code 3010. Run the harness again with the same `-OutDir` after the next sign-in. It skips completed steps, sets aside the partial directory of any interrupted step, and reuses the original start time and WebView2 inventory. Each boot writes its own network trace. The final `vm-receipt.json` lists every boot segment with its steps and trace. Run `python scripts/phase-e/e04_lifecycle_resume_check.py` to check the resume logic under stubbed steps without a guest.

Each edition's uninstaller removes only the files that edition installed. After an edition switch or a rollback, uninstalling can leave the other edition's starter data in the installation folder. The uninstall step records every remaining file. Before the download faults, the harness uninstalls the rolled-back release, records what remains, clears the folder and installs Standard. The fault matrix then starts without bundled starter data.

Installed engine checks record the guest's display controllers alongside the wheel identity and capability verdict. A guest whose only controllers are Microsoft Basic Display Adapter or Microsoft Basic Render Driver cannot reach full engine readiness. In that guest each wheel state must either show its expected readiness with the exact wheel identity or report that the engine is not ready. The check records which rule it applied. The verifier accepts the software-only rule only when the receipt shows software-only controllers. Positive engine readiness for the same shell comes from the E02 checks on the RTX reference host.

## Reference hardware and accessibility

Reserve the reference host for the performance run so its CPU and GPU samples reflect Studio. The E05 report records submitted viewport frames, WDDM process-tree allocations, and the predeclared ceilings.

Collect a transcript from the installed screen reader for the exact extracted shell, including opening Command Forge, reading a command error, hearing the recovery offer, and restoring an autosave. Pass its JSON receipt with `--reader-evidence`. Include `exeSha256`, `reader`, `readerVersion`, `reviewer`, `timestampUtc`, and an `observations` array. Use the observation IDs `open-command-forge`, `read-command-error`, `announce-recovery`, and `restore-recovery`. Each observation records `completed` and the spoken `utterance`.

The E05 runner changes the WebView2 device pixel ratio within the same Studio window and checks keyboard navigation, layout, contrast and viewport picking at each required size and scale. It also checks recovery and records the window's native DPR.
