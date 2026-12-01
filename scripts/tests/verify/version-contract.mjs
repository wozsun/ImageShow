import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const workspaceRoot = resolve(import.meta.dirname, "../../..");

function parseArguments(arguments_) {
  const options = {};
  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index];
    if (argument !== "--tag" && argument !== "--branch") {
      throw new Error(`version-contract: unknown argument ${argument}`);
    }
    const value = arguments_[index + 1];
    if (!value) throw new Error(`version-contract: ${argument} requires a value`);
    options[argument.slice(2)] = value;
    index += 1;
  }
  return options;
}

async function readJson(path) {
  return JSON.parse(await readFile(resolve(workspaceRoot, path), "utf8"));
}

const options = parseArguments(process.argv.slice(2));
const { version } = await readJson("package.json");
if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/u.test(version)) {
  throw new Error("version-contract: package.json version must use X.Y.Z");
}

const lock = await readJson("package-lock.json");
if (lock.version !== version || lock.packages?.[""]?.version !== version) {
  throw new Error(`version-contract: lockfile versions must match root version ${version}`);
}

if (options.tag) {
  const expectedTag = `v${version}`;
  if (options.tag !== expectedTag) {
    throw new Error(`version-contract: tag ${options.tag} does not match ${expectedTag}`);
  }
}

if (options.branch) {
  const currentBranch = process.env.GITHUB_REF_NAME;
  const refType = process.env.GITHUB_REF_TYPE;
  if (!currentBranch || refType !== "branch") {
    throw new Error("version-contract: --branch requires a GitHub branch ref environment");
  }
  if (currentBranch !== options.branch) {
    throw new Error(`version-contract: branch ${currentBranch} does not match ${options.branch}`);
  }
}

console.log(`version-contract: root version ${version} matches lockfile`);
