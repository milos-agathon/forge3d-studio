# Phase F release decision

Phase F turns the qualification evidence into a release decision. F01 reconciles every inherited requirement against the exact candidate. F02 rehearses rollback, verifies the final artifacts and records a separate go or hold decision for each product. Neither step uploads, publishes or changes an engine. [Roadmap](forge3d-studio-release-roadmap.html#F01)

## F01 · Reconcile the release ledger

For a rebuilt candidate, run the independent E02 verifier first. Give it a separate frontend build. Then prepare a new register beside its payload report.

```powershell
& $python scripts/phase-f/f01_candidate.py --python $python --wheel $wheel --payload-report "$run/payload-verification.json" --out "$run/register.json"
```

Pass `--register "$run/register.json" --root "candidate=$run" --roadmap $roadmap` to the ledger along with the historical roots below. The helper requires the qualified runtime, GPU and wheel. It binds the new extraction to W.1 and leaves the original evidence intact. Rebuilds invalidate evidence for the old Studio shell. A04 runs the Python and Rust readers again. The session test must actually execute, so a filter matching zero tests fails.

### Repeat the qualification on the credited installers

The original register remains a template. Keep the prior B/D rerun register and build a separate continuation register. Use a fresh evidence directory for each ledger and F02 handoff. Preserve the first attempt whenever a procedure is repeated.

The historical repeat uses Studio 8f7531b5, control 98040910 and the two public wheels. Retain the A01 to A03 directories and the three JSON summaries. Their scope ends at the historical baseline. The original pre-Rev 3 performance traces remain unavailable.

Run the standalone rollback tests with one test thread so the allocation counter covers one large project. Run the queue assertions in Node with type stripping enabled. The packaged checks use disposable profiles. For automatic recovery the native timer must create the snapshot before the harness terminates its own Studio process.

```powershell
cargo test --locked --manifest-path scripts/phase-f/transactions/Cargo.toml -- --include-ignored --test-threads=1 --nocapture
node --experimental-strip-types scripts/phase-f/f01_admission.mjs "$run/rev3/1.6"
node --experimental-strip-types scripts/phase-f/f01_autosave.mjs $standardShell $payload "$run/rev3/3.10"
foreach ($mode in "inspector", "empty", "profiles", "groups", "operations") {
  node --experimental-strip-types scripts/phase-f/f01_inspector.mjs $offlineShell $payload "$run/inspector" $mode
  if ($LASTEXITCODE) { throw "Desktop check failed in $mode" }
}
```

Save the Cargo transcript at `rev3/0.2/transactions.log`. Configure the desktop interpreter, extracted wheel and verified wheel archive as for Phase E. The operations case copies the E03 A fixture into a disposable directory. Run desktop procedures serially. A window losing focus cancels an active drag.

The continuation verifier expects a sibling of the existing requalification run under the candidate directory. Use the same candidate, Phase E and B/D roots as the previous ledger. Add the repeat and continuation roots with `--root "repeat=$history" --root "continuation=$run"`. Verify the paired low-sun captures with `f01_banding.py`. Only include a complete optional suite in the register. A missing suite retains its prior blocker.

```powershell
python scripts/phase-f/f01_compatibility.py --register $priorRegister --prior $phaseE --run "$run/E01"
python scripts/phase-f/f01_continuation.py --register $priorRegister --history $history --run $run --phase-b $rerunB --out "$run/register.json" --compatibility --parity --banding
python scripts/phase-f/test_f01_continuation.py
```

Compatibility reconciliation checks each collected ID against the recorded inventory and the enumerated Phase F additions. It reuses upstream receipts only for the same wheel, native binary, source revision and LFS fixtures. Keep the raw summary, warnings and skips alongside the reconciliation. Hosted CI and local verification are separate outcomes.

[The disposition register](../scripts/phase-f/f01_register.json) gives every roadmap ID except F01 one disposition:

| Disposition | Meaning | Required proof |
|---|---|---|
| `satisfied` | The definition of done is met on this candidate | At least one hashed receipt recorded on the candidate, or a passing revalidation probe |
| `historical` | A frozen baseline row (A01 to A03) | Verified evidence. Its identity is compared with the control, not the candidate |
| `conditional-off` | A Conditional row stays off | A passing default-off probe on the shipped sources |
| `deferred-f02` | Only F02 can close the named checks | Only 6.8, W.4 and F02, and only their named F02 checks. W.4 also needs its pre-signing evidence |
| `blocked` | Anything else | A blocker kind and detail |

The register declares the candidate: the packaging source fingerprint, the shell and both installer digests, the engine wheel digest, the qualification interpreter and the reference host. Each evidence item names its root, path, SHA-256 and the candidate it was recorded on. Receipts attest each candidate's identity; the register does not assert it. Evidence recorded on a different source, shell, wheel, runtime or host is flagged as stale and cannot satisfy a row by itself. Each Done row must be revalidated on the candidate.

```powershell
python scripts/phase-f/f01_ledger.py `
  --root phase-e=<Phase E requalification directory> `
  --root phase-b=<Phase B run directory> `
  --root phase-d=<Phase D verified directory> `
  --package-dir <qualified E02 packages directory> `
  --wheel <C07 candidate wheel>
```

The ledger recomputes the source fingerprint and rehashes the installers and wheel. It runs the probes in [f01_probes.py](../scripts/phase-f/f01_probes.py): the session race test (0.3), the bounded adapter (2.5) and profile persistence (3.1). It also confirms that the shipped sources expose no debug port, DevTools or automation global (2.6), that Auto still resolves to High (3.3) and that presentation stays synchronous (4.4). Use `--skip-probes` only for a quick check. It blocks those rows.

The output directory contains:

- `F01_RELEASE_LEDGER.md` and `f01-scope-matrix.json`: the declared and effective disposition of every ID and the matrix SHA-256.
- `f01-exception-register.json`: blocked rows by blocker kind, stale results, withheld claims, Conditional rows held off, deferred F02 checks and failed candidate checks.
- `f01-handoff.json`: separate verdicts for engine convergence (C01 to C07) and the Studio release. F02 reads this file.

The exit code is 0 only when the Studio release can pass to F02: the candidate is verified and no row is blocked. A missing evidence root, changed receipt or unattested candidate blocks the rows that cite it.

### Recheck Phase B, Phase D and the renderer graph

Start with the candidate register and the root containing its payload-verification.json. Place the two packaged desktop replays under vp35 and vp36 in that root. Supply the fresh Phase B and Phase D execution directories separately from the historical roots.

```powershell
python scripts/phase-f/f01_revalidate.py --register $inputRegister --candidate $candidateRoot `
  --phase-b $newB --phase-d $newD --out $updatedRegister
```

Use the updated register with the F01 command above. Keep the existing roots and include `--root "candidate=$candidateRoot" --root "rerun-b=$newB" --root "rerun-d=$newD"`. The importer checks both installer hashes, each replay's shell and loaded entry, suite inventories, wheel probes and artifact digests. It appends evidence to B01–B05, D01–D04 and 4.3. It preserves the earlier evidence and leaves the separate Phase E and installed lifecycle checks open for their own reruns.

### Verify the remaining requirements on one build

Keep the initial register at `$build/register.json` unchanged. The build directory contains the packages, independent extraction, E02 payload report, current B and D run references, and a `f01-continuation` directory with the suites above. The `presigning` directory holds a preliminary manifest, signature inspection and hosting report. This preliminary pass can establish which files to test. It cannot authorize distribution.

Use the qualified Python interpreter and the exact installed C07 wheel. Set `PYTHONPATH` to its isolated installation directory, `FORGE3D_NO_BOOTSTRAP` to `1` and both Vulkan backend variables as in Phase E. Leave `F01_CACHE_SOURCE` unset. Check the baseline freeze, including the input hashes, scene hashes and the reconstruction report, before measuring either run. The available baseline measures changes since the continuation began. It cannot establish an improvement over the original pre-Rev 3 build.

```powershell
$env:FORGE3D_STUDIO_PYTHON = $python
$env:FORGE3D_VERIFY_WHEEL = $wheel
& $python scripts/phase-f/f01_support.py --register "$build/register.json" --wheel $wheel --out "$build/contracts-1"
node scripts/phase-f/f01_gpu.mjs "$build/payload-verification.json" "$build/gpu.json"
& scripts/phase-f/qualify_desktop.ps1 -Build $build -Freeze $before -Attempt 1
```

The desktop runner checks both editions in separate profiles. It runs each of the 22 routes serially and refuses to overwrite an attempt. For a repeat, specify the route and a fresh number, for example `-Routes memory -Attempt 2`. Retain the failed run. Keep the desktop foreground available. Pause other loads for latency and the paired E05 measurements. Record the reader receipt for each measured shell and keep raw frame intervals, per-process memory samples and any discarded takes. Collect the 67 cursor comparisons with `scripts/vp11.mjs --packaged` using the pinned Field control, and keep the original E03 comparison declaration, results, images and traces. Physical performance claims cover only the RTX 3070 reference PC. The additional provider test uses a fixture to exercise the Windows inventory path where NVIDIA tools are inapplicable.

Use a distinct disposable Windows overlay per scenario. The six E04 scenarios are `online-standard`, `blocked-standard`, `offline-standard`, `isolated-offline`, `missing-curl` and `lifecycle`. Run missing-curl first and pass its fault receipt to lifecycle. Preserve the same guest and snapshot through lifecycle checkpoints. Run the F02 rollback procedure on the same packages. Three additional scenarios use [the installed application harness](../scripts/phase-f/f01_installed.ps1) inside the Phase E guest.

* `starter-switches` saves starter projects, repairs damaged cache content, changes editions and reopens the projects after a restart.
* `installed-accessibility` uses the real installed Standard and Offline applications with the guest reader and keyboard. Preserve both the initial project setup and the interactive exit markers.
* `publication` uses an extra blank, disposable 384 MiB disk for filesystem failure tests. Never run this procedure on a host volume. Retain the protected input hashes, failed output inventories and the successful render control.

Keep each guest's `launch.json` and `receipt` tree together at `$build/vm-<slot>`. Each interactive worker writes a unique exit marker. The verifier checks the identifier, clean exit and trace against the matching launch. Closing a window or reaching the end of the scheduler task alone cannot pass a test.

On a clean online Standard guest, Windows maintenance can install WebView2 before setup starts. For a controlled bootstrap, boot with the virtual adapter disconnected and use `-ConnectForBootstrap`. Connect that guest when `online-connect.json` shows an absent runtime and packet capture has started. Retain the host connection times and the guest's `onlineConnection` record. Confirm the Microsoft updater made an external HTTPS connection and the exact installed shell opened an empty project.

In the lifecycle guest, retain the eight setup records, the seed and seven reopen receipts, the tracked fixture files and the original recovery snapshot as `fixtures/recovery-original.studio3d`. Save `engine-checks-installed.json`, the four `engine-installed-*.log` files and `faults/fault-receipt.json`. The two-user case also needs `verified-studio.json`, `studio-ready.json` and `account-exit.json` under `faults/concurrent-windows-user`. Keep the account fixture inside the disposable guest. The verifier compares the process owners, process IDs and exit result with the shared-cache transfer.

For E03, preserve the original project files for each edition, the protected copies, native outputs, scene PNGs, masks and backdrop images. The [pixel verifier](../scripts/phase-f/f01_parity.py) remeasures 280 pairings of 112 viewport captures across the 64 cases. It checks the original per-axis limits and the predeclared two-change comparison separately. A summary with missing or altered images cannot qualify a build.

Create a selection JSON file from the reviewed attempt numbers. Its `candidate` must exactly equal the initial register's candidate. Map every name in `f01_release_probes.ROUTES` to its attempt in `routes`, and every name in `f01_closure.LANES` to a distinct slot in `guests`. Set `vp11` and `contracts` to attempt numbers, `desktop` to the E02 directory name, and `baseline` and `current` to the paired E05 directories relative to the freeze and build respectively. Both use the form `perf-matched-<attempt>/e05-<run>`.

```powershell
& $python scripts/phase-f/f01_closure.py --build $build --before $before --wheel $wheel --history $history --phase-b $rerunB --phase-d $rerunD --selection $selection --out "$build/review-1"
if ($LASTEXITCODE) { throw "Release review failed" }
```

The reviewer reruns the B, D and continuation verifiers and checks original desktop, installation, performance and packaging evidence before writing `review-1/register.json`. Use that register with the full F01 command above, including `--root "candidate=$build"`, `--root "before=$before"`, the repeat, continuation and rerun roots, and the original Phase B, D and E roots. The ledger rehashes the review inputs. A missing test, mismatched candidate or changed proof blocks promotion. Run F02 again with the resulting handoff and the final files.

## F02 · Rehearse rollback and verify exact artifacts

### Prepare the signed files

Keep the original candidate, its generated NSIS templates, headers and toolchain. The [staging helper](../scripts/phase-f/f02_preparation.py) reads a successful F01 handoff and a matching pre-signing manifest. Each command needs a new output directory. Review the request and its file hashes before using a certificate. No private key, PIN or token belongs in the evidence directory.

**Order matters.** Studio pins the full wheel digest and the native extension digest in `src-tauri/src/forge3d.rs`. Signing the extension changes both. Prepare the engine first if both products are to be signed. The new `assembly.json` records the resulting pins. Keep the original C07 inputs for comparison. Review and bind the new hashes in Studio and the current qualification inputs, rebuild, and repeat affected checks. Preserve the historical control hashes. Do not mark the replacement wheel as verified just because its version is unchanged.

```powershell
$stage = "scripts/phase-f/f02_preparation.py"
$inputs = @("--handoff", $handoff, "--manifest", $manifest)
& $python $stage prepare --product engine @inputs --out "$work/engine-request"
# Authorize signing of separate copies of the native members under to-sign, preserving relative paths.
& $python $stage assemble --product engine @inputs --request "$work/engine-request/request.json" --signed "$work/engine-signed" --thumbprint $engineCertificate --out "$work/engine-result"
```

The helper verifies each returned file against the original, the expected signer, the certificate chain and the timestamp. It updates the [wheel RECORD](https://packaging.python.org/en/latest/specifications/binary-distribution-format/) and rechecks every member. A changed native file outside Authenticode or a changed Python module stops the workflow.

For Studio, set `$inputs` to the new handoff and manifest after the engine selection has been verified. The Studio request contains a single marked shell plus two uninstallers. Sign copies in the same relative layout. Use the approved provider or [Windows SignTool](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool) with the explicit certificate thumbprint, SHA-256 digest and RFC 3161 SHA-256 timestamp. Leave the Microsoft WebView2 file unchanged.

```powershell
& $python $stage prepare --product studio @inputs --out "$work/studio-request"
$studio = @("--product", "studio", "--request", "$work/studio-request/request.json", "--thumbprint", $studioCertificate)
& $python $stage assemble @studio @inputs --signed "$work/studio-signed" --seven-zip $sevenZip --out "$work/assembled"
# Review both setups under setup-to-sign, then authorize signing of separate copies.
& $python $stage finish @studio @inputs --signed "$work/signed-setups" --assembly "$work/assembled" --out "$work/final-packages"
```

The [NSIS uninstaller finalizer](https://nsis.sourceforge.io/Docs/Chapter5.html) compares the generated uninstaller with the tested copy before using the signed file. The staging helper extracts the outer setups and compares every member, including NSIS plug-ins. Use the resulting packages, original payload report, tested wheel and selected final wheel with the manifest command below. Recheck all signatures, hosting, both clean installations, the render and rollback on the final hashes. A successful staging run grants no authority to publish.

### Authorize a Windows signing batch

The optional [SignTool runner](../scripts/phase-f/f02_signtool.py) works with an activated certificate in the current user's Windows Personal store. Review each batch separately. The review step reads the files locally and prints their hashes. Check the parent manifest or request digest against the retained evidence. Verify the product, all filenames and the hashes before approving the displayed batch digest.

```powershell
$runner = "scripts/phase-f/f02_signtool.py"
$batch = "$work/engine-request/request.json"
& $python $runner review --product engine --batch $batch
```

Only the authorized signer should run the next command. Supply the reviewed digest as `$approvedDigest`, the certificate's public thumbprint as `$engineCertificate`, the provider's public RFC 3161 endpoint as `$tsa` and the full Windows SDK SignTool path as `$sdk`. Complete any device approval directly with the provider. Keep credentials out of the command line.

Use the provider's HTTPS endpoint when available. The runner also accepts the exact address `http://time.certum.pl` in [Certum's SignTool guide](https://files.certum.eu/documents/manual_en/Signing_with_the_use_of_jarsigner_tool_and_signtool.pdf#page=8). Other HTTP endpoints, credentials and query strings are rejected. The certificate chain, signature and timestamp must still pass verification.

```powershell
& $python $runner sign --product engine --batch $batch --approve-sha256 $approvedDigest --thumbprint $engineCertificate --timestamp $tsa --sdk $sdk --out "$work/engine-signed"
if ($LASTEXITCODE) { throw "Signing stopped. Review the provider response and use a fresh output directory." }
```

After engine selection and requalification, repeat the review and signing steps with `--product studio` and the Studio thumbprint. Use the Studio request to create `studio-signed`, then run the assembly step. Finally review `assembled/assembly.json` and sign the two setups into `signed-setups` before the finish step. Each reviewed batch has a different digest. SignTool uses the certificate thumbprint for selection and SHA-256 for both the file and timestamp. The runner verifies the Microsoft SDK, rejects unlisted or altered files and requires signed copies to pass both SignTool and the release verifier. It never writes to the original files.

For a joint distribution, use the same approved first-party certificate across Studio and the engine. A certificate change between products fails the release signature check even if each signature is independently valid. Confirm product eligibility separately before signing. Keep the two product decisions independent.

### Verify the final distribution

For the owner's free GitHub distribution, add `--studio-distribution github` to the manifest command. This policy allows unsigned first-party Studio files. It still requires a valid timestamped Microsoft WebView2 payload and rejects missing files, invalid signatures and changed bytes. The engine is evaluated separately. Omitting the option requires signing for both products. Keep the unsigned file list and SHA256SUMS with the release notes. Users may see a Windows publisher warning.

The manifest checks attribution in the actual JavaScript assets by matching their hashes with the embedded inventory verified during E02. A credit added to source alone cannot pass. Run the exact wheel and shell check after generating the manifest.

```powershell
node scripts/phase-f/f02_render.mjs --manifest "$run/manifest/release-manifest.json" --python $python --out "$run/render"
```

Pass `--render-receipt "$run/render/render-receipt.json"` to final-checks. The driver uses a fresh profile and isolated wheel directory, checks what the shell actually loaded, renders the VP-18 terrain fixture and decodes the resulting PNG. Use a new directory after any byte change. A hold always leaves W.4 and 6.8 open.

[f02_previous_release.json](../scripts/phase-f/f02_previous_release.json) pins the previous Studio installer and engine wheel from E04. The retained installer matches the Standard build in `rev3-20261207T200616214Z`. Its source inventory and Git revision agree on the exact bytes of `crates/studio-core/src/project.rs`. When changing the baseline, verify both the installer and the schema source again.

[f02_licenses.json](../scripts/phase-f/f02_licenses.json) records the source and license of every file the installers ship: each starter data file, pinned to its hash, and each bundled binary. It also lists the permitted licenses and those that require attribution. It holds facts, not approvals, each with the evidence behind it. The two GeoPackages are OpenStreetMap extracts (ODbL-1.0). The Bryce NAIP image and the Bryce DEM (USGS 3DEP lidar) are US public domain, as is the Mount Fuji DEM (SRTM). The Luxembourg and Swiss DEMs are EU-DEM, from the AWS Terrain Tiles, under the Copernicus data policy. The Swiss land cover is Esri's 10 m Sentinel-2 land cover (CC BY 4.0). Each source was identified by comparing pixels with the public dataset; the notes record the match.

```powershell
$f02 = 'scripts/phase-f/f02_release.py'
python $f02 manifest --f01-handoff <f01>/f01-handoff.json --previous-release scripts/phase-f/f02_previous_release.json `
  --package-dir <packages> --payload-report <E02>/payload-verification.json --wheel <wheel> `
  --seven-zip <7z.exe> --tested-extract <qualified extraction root> --tested-packages <qualified setups> `
  --tested-wheel <qualified wheel> --out <f02>/manifest
python $f02 signatures --manifest <f02>/manifest/release-manifest.json --out <f02>/signatures
python $f02 rollback --manifest <f02>/manifest/release-manifest.json --receipt-dir <guest output> --out <f02>/rollback
python $f02 hosting --manifest <f02>/manifest/release-manifest.json --out <f02>/hosting
python $f02 final-checks --manifest <f02>/manifest/release-manifest.json `
  --install-receipt <guest>/online-standard/vm-receipt.json --install-receipt <guest>/isolated-offline/vm-receipt.json `
  --render-receipt <render receipt> --out <f02>/final
python $f02 decide --product studio --decision go --owner "<name>" --limitations "<text>" `
  --rollback-trigger "<text>" --f01-handoff <f01>/f01-handoff.json --exceptions <f01>/f01-exception-register.json `
  --manifest <f02>/manifest/release-manifest.json --signatures <f02>/signatures/signature-verification.json `
  --rollback <f02>/rollback/rollback-verification.json --final-checks <f02>/final/final-deliverable-checks.json --hosting <f02>/hosting/hosting-verification.json `
  --out <f02>/decisions
```

- **manifest** compares the installers and wheel with the tested F01 candidate. It re-extracts both installers with 7-Zip and compares every member with the qualified payload. A member must be identical, or be the tested file with only an Authenticode signature added: the only accepted differences are the PE checksum, the certificate-table entry, up to seven zero bytes of alignment padding and the appended certificate table ([authenticode.py](../scripts/phase-f/authenticode.py)). A rebuilt installer must itself be signed and carry the same shell in both editions. A signed wheel must have the same members as the tested wheel (pass `--tested-wheel`). Only its native binaries may gain signatures, and its RECORD must match the final members. The tested extraction comes from the payload report's `extractDir` unless `--tested-extract` names it. The manifest also regenerates `SHA256SUMS` and compares it with the shipped sidecars. It records the Studio version from `tauri.conf.json` and the engine version from the wheel metadata. It verifies redistribution rights ([licenses.py](../scripts/phase-f/licenses.py)). Every installer member needs a register entry with a source and a permitted license. Starter data must match its pinned hash, a file recorded as an OpenStreetMap extract must carry `osm_id` columns, and a license that requires attribution must have its attribution text in the verified embedded frontend. The licenses of the Rust crates linked into the shell come from `cargo metadata` (normal dependencies on Windows only), and those of the production npm packages from `package-lock.json`. The engine wheel needs a permitted license with license files, and every font it ships must appear in its font notices with a matching hash. Each license expression must be satisfiable from the permitted list.
- **signatures** verifies every installer, extracted executable and the wheel's native extension. Under the signed distribution policy, each requires Authenticode `Valid`, a built certificate chain with online revocation and a timestamp, and all of our own payloads must carry the same certificate. The bundled WebView2 installer must carry a valid Microsoft signature.
- **rollback** verifies the guest rehearsal and checks that it ran on the final deliverables in the manifest: the upgrade installed a final installer, the final re-extracted shell and the final wheel, not the pre-signing F01 bytes. It also checks that the candidate's project schema does not exceed the previous release's schema. A newer schema is an irreversible change and blocks the release.
- **final-checks** verifies the installed application and render against the final shell, setup files and wheel. Standard needs a clean `online-standard` or `offline-standard` guest. Offline needs `isolated-offline`. Preserve the whole E04 receipt tree. The verifier rechecks the packet captures, raw installation step and interactive desktop result against the summary. It checks which interpreter and native extension Offline loaded, verifies all eight starter assets and confirms that all five projects reopened after restarting Studio. A guest without a capable graphics driver can prove installation and offline access. Its result cannot establish hardware rendering.
- **Render verification** uses Pillow. Keep `probe.json` and the PNGs beside `render-receipt.json`. The probe must report a verified hardware engine on the recorded adapter. The installed version, wheel and native binary hashes must match the final wheel. The verifier rehashes each output, decodes the PNG and checks the recorded dimensions and visible content. The engine needs a passing render. Studio also needs both installation checks.
- **hosting** downloads every starter file the Standard edition fetches, from the URLs and revision pinned in `starters.rs`, and compares each with its pinned size and hash. It gates the Studio only; Studio does not host the engine wheel.
- **decide** records one decision per product, once per output directory. A go requires every gate. These are the F01 handoff (the engine needs only engine convergence), artifact identity with unchanged bytes, redistribution rights, regenerated checksums, final signatures, hosting availability (Studio only), the installation and render reruns on the final bytes and the rollback rehearsal against the same manifest, and a named owner. The record lists the release version, the signer (certificate thumbprint and subject), the tested hashes, limitations, withheld claims, rollback trigger and the closure of W.4 and 6.8. A hold records the unmet gates and leaves both closure rows open. Every decision, go or hold, records at least one limitation and a rollback trigger. Rebuilt or changed bytes invalidate a go.

### Retain the Rev 3 decisions

After recording the two separate decisions, run `python scripts/phase-f/f02_evidence.py --root <f02> --f01 <f01>`. This rehashes the original deliverables, checks both decisions against the ledger, manifest and verification reports, and writes `rev3/W.4/evidence.json` and `rev3/6.8/evidence.json` under the F02 directory. A changed decision, mismatched digest or inconsistent gate stops the review. Use a fresh result directory when the tested files or a decision changes.

Each record names the automated reviewer separately from the decision owner. It links the pre-signing evidence, records the fixture and expected result, and shows the observed checks and outstanding gates for each product. A successful rollback can coexist with a release hold. Read the `closed` field for each product separately. Neither record grants publication permission.

### Installer helpers and notices

Include the generated `INSTALLER-NOTICES.txt` alongside the Windows setup files. Its digest is recorded with the redistribution checks. The installer verifier keeps temporary NSIS files separate from installed application files. It compares all six helper files in Standard and all five in Offline with the registered hashes. When the wrapper changes, `--tested-packages` identifies the original setups so that the verifier can independently extract and compare their helpers. The original setup digests must match F01.

The [NSIS license](https://nsis.sourceforge.io/License) covers its bundled graphics and plug-ins and explains the linking exception for the LZMA compression module. The Tauri helper matches [nsis_tauri_utils 0.5.3](https://github.com/tauri-apps/nsis-tauri-utils/releases/tag/nsis_tauri_utils-v0.5.3). The notice file includes its [MIT notice](https://github.com/tauri-apps/nsis-tauri-utils/blob/nsis_tauri_utils-v0.5.3/LICENSE_MIT) and the license file from the unmodified NSIS 3.13 distribution.

### Rollback rehearsal guest

Run [the guest harness](../scripts/phase-f/f02_rollback_vm.ps1) elevated in a restored Windows x64 snapshot with WebView2 present. Sign in to the disposable desktop first. Keep the Phase E interactive launcher and its PowerShell helper beside the other Phase E scripts. The harness installs elevated and uses a limited desktop token for Studio. On software rendering guests, set `$env:FORGE3D_ROLLBACK_SMALL_STILL='1'` to export a 160 × 144 still from the edited copy. The original fixture and saved candidate project keep their dimensions.

```powershell
# Take the candidate digests from the F02 release manifest, after signing.
scripts/phase-f/f02_rollback_vm.ps1 -SnapshotId <id> -PackageDir <packages> -Variant Standard `
  -PreviousInstaller <previous setup> -PreviousSha256 <digest> `
  -CandidateInstallerSha256 <final installer digest> -CandidateShellSha256 <final shell digest> `
  -CandidateWheel <final wheel> -CandidateWheelSha256 <final wheel digest> `
  -PreviousWheel <pinned control wheel> -PreviousWheelSha256 <digest> `
  -EnginePython <interpreter> -OutDir <guest output>
```

For a guest with a separately provisioned Vulkan loader, `FORGE3D_ROLLBACK_VULKAN_ICD` selects the guest driver's JSON manifest. Set `FORGE3D_ROLLBACK_DEPTH=1` for a separate color and depth export. The previous shell uses its non-temporal render path for depth exports. Keep the driver hashes and report the actual adapter. Software rendering covers the recovery workflow only. Hardware qualification requires its own measurements.

The harness installs the previous release and upgrades to the candidate with the candidate engine. [The desktop driver](../scripts/phase-f/f02_rollback_app.mjs) saves a project and leaves an autosave with an unsaved edit. The harness then reinstalls the previous release with the previous engine on the same profile. The driver checks all initial hashes and restores the candidate autosave. It reopens the saved project, edits it, renders a still and saves a separate copy. It terminates Studio with unsaved work, starts it again and restores the crash autosave. It compares all durable fixtures and the original project byte for byte. The restored autosave can be pruned, so its contents are verified during the first restore. This procedure covers whole-application rollback.

Retain the outer receipt and all direct files in the seed and rehearsal directories. These include the terrain PNG, both project files, both recovery envelopes and the project states that Studio returned on restore. Keep the synthetic test files private. Exclude the Windows profile.

The [recovery verifier](../scripts/phase-f/f02_recovery.py) reads those files after the guest stops. It compares all four original fixture digests to the checkout, checks the candidate save at exposure 0.61, its restored edit at 0.73, the separate edited copy at 0.44 and the recovered crash edit at 0.88. Each recovery must match its project, scene objects, source file, schema and snapshot ID. Verification also checks event order, wheel and render digest. Pillow decodes the terrain PNG and rejects a blank or wrongly sized image even if the guest reports success.
