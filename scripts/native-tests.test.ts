import { describe, expect, it } from "vitest";
import { FOLDER_TOOL_TESTS, KERNEL_FUSE_TEST, cargoCounts, folderToolCounts, goResults, kernelFuse, summary } from "./native-tests.mjs";

const cargoOut = `running 5 tests
test holder::tests::a ... ok
test result: ok. 5 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s

running 1 test
test result: ok. 1 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s
`;

const goOut = `=== RUN   TestStalledServiceFailsMetadataQuickly
--- PASS: TestStalledServiceFailsMetadataQuickly (0.30s)
=== RUN   TestScopedHandleAcrossRenameUnlinkAndRestart
--- PASS: TestScopedHandleAcrossRenameUnlinkAndRestart (0.00s)
=== RUN   TestActualKernelMount
    mount_linux_test.go:20: set LATERDOG_TEST_KERNEL_FUSE=1 on a FUSE-capable Linux host
--- SKIP: TestActualKernelMount (0.00s)
=== RUN   TestCallTimeouts
    --- PASS: TestCallTimeouts/sub (0.00s)
--- PASS: TestCallTimeouts (0.00s)
PASS
ok  	later.dog/work-folder-mount	0.512s
`;

const status = (eff: string, bnd: string) => `Name:\tnode\nCapInh:\t0000000000000000\nCapPrm:\t${eff}\nCapEff:\t${eff}\nCapBnd:\t${bnd}\n`;
const NONE = "0000000000000000";
const ADMIN = "0000000000200000";

const report = (statuses: string[][], root = "/repo") => ({
  testResults: FOLDER_TOOL_TESTS.map((file, index) => ({ name: `${root}/${file}`, assertionResults: (statuses[index] ?? []).map((value) => ({ status: value })) })),
});

const toolchains = { rust: "1.97.0", go: "1.27.4", problems: [] };
const crates = ["a", "b", "c"].map((crate) => ({ crate, code: 0, counts: { passed: 2, failed: 0, ignored: 0, results: 1 } }));
const noFuse = { ok: false, why: "this machine has no usable /dev/fuse" };

describe("native tool tests", () => {
  it("adds up every cargo test result, ignored tests included", () => {
    expect(cargoCounts(cargoOut)).toEqual({ passed: 6, failed: 0, ignored: 1, results: 2 });
    expect(cargoCounts("error[E0658]: use of unstable library feature")).toEqual({ passed: 0, failed: 0, ignored: 0, results: 0 });
  });

  it("reads which Go tests passed, failed and skipped, with each skip's reason", () => {
    const results = goResults(goOut);
    expect(results.passed).toEqual(["TestStalledServiceFailsMetadataQuickly", "TestScopedHandleAcrossRenameUnlinkAndRestart", "TestCallTimeouts"]);
    expect(results.failed).toEqual([]);
    expect(results.skipped).toEqual([{ name: KERNEL_FUSE_TEST, reason: "set LATERDOG_TEST_KERNEL_FUSE=1 on a FUSE-capable Linux host" }]);
    expect(results.packageFailed).toBe(false);
    expect(goResults("--- FAIL: TestX (0.00s)\nFAIL\nFAIL\tlater.dog/work-folder-mount\t0.1s\n")).toMatchObject({ failed: ["TestX"], packageFailed: true });
  });

  it("runs the kernel FUSE test only where this run can mount FUSE, and says exactly why not", () => {
    expect(kernelFuse({ devFuse: false, status: status(ADMIN, ADMIN), setuidFusermount: true })).toEqual(noFuse);
    expect(kernelFuse({ devFuse: true, status: status(ADMIN, ADMIN), setuidFusermount: false })).toEqual({ ok: true, why: "" });
    expect(kernelFuse({ devFuse: true, status: status(NONE, ADMIN), setuidFusermount: true })).toEqual({ ok: true, why: "" });
    expect(kernelFuse({ devFuse: true, status: status(NONE, NONE), setuidFusermount: true }).why).toMatch(/bounding set is empty/);
    expect(kernelFuse({ devFuse: true, status: status(NONE, NONE), setuidFusermount: false }).why).toMatch(/needs CAP_SYS_ADMIN or a setuid fusermount/);
  });

  it("counts the folder tool tests per file, so a skipped or missing file shows", () => {
    expect(folderToolCounts(report([["passed"], ["passed", "passed"]]), FOLDER_TOOL_TESTS, "/repo")).toEqual({ passed: 3, failed: 0, skipped: 0, files: 2, missing: [] });
    expect(folderToolCounts(report([["passed"], ["skipped"]]), FOLDER_TOOL_TESTS, "/repo")).toEqual({ passed: 1, failed: 0, skipped: 1, files: 1, missing: [FOLDER_TOOL_TESTS[1]] });
    expect(folderToolCounts(null)).toEqual({ passed: 0, failed: 0, skipped: 0, files: 0, missing: FOLDER_TOOL_TESTS });
  });

  it("prints counts the gate step expects, and a problem for every failure, skip or ignored test", () => {
    const go = { code: 0, results: goResults(goOut) };
    const folder = { build: 0, code: 0, counts: { passed: 26, failed: 0, skipped: 0, files: 2, missing: [] } };
    const clean = summary({ toolchains, crates, go, kernel: noFuse, folder });
    expect(clean).toContain("native: toolchains rust 1.97.0 and go 1.27.4 match the image");
    expect(clean).toContain("native: cargo 6 passed, 0 failed, 0 ignored in 3 crates");
    expect(clean).toContain(`native: go 3 passed, 0 failed, 1 not run: ${KERNEL_FUSE_TEST} (this machine has no usable /dev/fuse)`);
    expect(clean).toContain("native: folder tool 26 passed, 0 failed, 0 skipped in 2 files");
    expect(clean.filter((line) => line.startsWith("native: problem:"))).toEqual([]);

    const problems = (input: Parameters<typeof summary>[0]) => summary(input).filter((line) => line.startsWith("native: problem:"));
    expect(problems({ toolchains, crates, go, kernel: { ok: true, why: "" }, folder })).toEqual([`native: problem: ${KERNEL_FUSE_TEST} did not pass on a machine that can mount FUSE`, `native: problem: go test skipped ${KERNEL_FUSE_TEST} (set LATERDOG_TEST_KERNEL_FUSE=1 on a FUSE-capable Linux host)`]);
    expect(problems({ toolchains, crates, go: { code: 0, results: goResults(goOut.replaceAll("TestActualKernelMount", "TestCallTimeoutsSkipped")) }, kernel: noFuse, folder })).toEqual(["native: problem: go test skipped TestCallTimeoutsSkipped (set LATERDOG_TEST_KERNEL_FUSE=1 on a FUSE-capable Linux host)"]);
    expect(problems({ toolchains, crates, go, kernel: noFuse, folder: { ...folder, counts: { passed: 0, failed: 0, skipped: 26, files: 0, missing: FOLDER_TOOL_TESTS } } })).toEqual([
      "native: problem: 26 folder tool test(s) skipped",
      ...FOLDER_TOOL_TESTS.map((file) => `native: problem: ${file} ran no passing test`),
    ]);
    expect(problems({ toolchains, crates: [{ ...crates[0], counts: { passed: 0, failed: 0, ignored: 1, results: 1 } }], go, kernel: noFuse, folder })).toEqual(["native: problem: cargo test --locked ran no tests in a", "native: problem: cargo test --locked ignored 1 test(s) in a"]);
    expect(problems({ toolchains, crates: [{ ...crates[0], code: 101 }], go, kernel: noFuse, folder })).toEqual(["native: problem: cargo test --locked failed in a"]);
    expect(summary({ toolchains: { ...toolchains, problems: ["rustc in x is rustc 1.85.0, not 1.97.0"] } })).toEqual(["native: problem: rustc in x is rustc 1.85.0, not 1.97.0"]);
  });
});
