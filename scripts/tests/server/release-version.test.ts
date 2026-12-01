import "../support/server-environment.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { createTestDirectory } from "../support/test-directory.ts";

test("[Server/发布] 根版本格式、锁文件的两处版本、发布分支与标签均须符合约定", async () => {
  const root = resolve(import.meta.dirname, "../../..");
  const directory = await createTestDirectory("release-version-");
  const script = "scripts/tests/verify/version-contract.mjs";
  await mkdir(dirname(join(directory, script)), { recursive: true });
  await copyFile(join(root, script), join(directory, script));
  const manifestPath = join(directory, "package.json");
  const lockPath = join(directory, "package-lock.json");
  const manifest = await readFile(join(root, "package.json"), "utf8");
  const lockfile = await readFile(join(root, "package-lock.json"), "utf8");
  await writeFile(manifestPath, manifest);
  await writeFile(lockPath, lockfile);
  const { version } = JSON.parse(manifest);
  const run = (args: string[], refType = "branch", refName = "dev") =>
    execFileSync(process.execPath, [join(directory, script), ...args], {
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, GITHUB_REF_TYPE: refType, GITHUB_REF_NAME: refName }
    });
  run(["--branch", "dev"]);
  run(["--tag", `v${version}`], "tag", `v${version}`);
  await writeFile(manifestPath, JSON.stringify({ version: "1.2" }));
  assert.throws(() => run([]), /package\.json version must use X\.Y\.Z/u);
  await writeFile(manifestPath, manifest);
  for (const location of ["top-level", "root-package"]) {
    const lock = JSON.parse(lockfile);
    if (location === "top-level") lock.version = "0.0.0";
    else lock.packages[""].version = "0.0.0";
    await writeFile(lockPath, JSON.stringify(lock));
    assert.throws(() => run(["--branch", "dev"]), /lockfile versions/u);
  }
  await writeFile(lockPath, lockfile);
  assert.throws(
    () => run(["--branch", "dev"], "branch", "main"),
    /branch main does not match dev/u
  );
  assert.throws(() => run(["--branch", "dev"], "tag", "dev"), /requires a GitHub branch ref/u);
  for (const tag of ["v0.0.0", version, `v${version}-rc.1`]) {
    assert.throws(() => run(["--tag", tag]), /does not match/u);
  }
});
