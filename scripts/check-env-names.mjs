import { readdirSync, readFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const envExamplePath = join(root, "env.example");
const guidePath = join(root, "docs/environment-configuration.md");

const sourceRoots = [
  join(root, "src"),
  join(root, ".github/scripts"),
];
const sourceFiles = [
  join(root, "drizzle.config.ts"),
];
const sourceExtensions = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return walk(path);
    return sourceExtensions.has(extname(entry.name)) ? [path] : [];
  });
}

for (const directory of sourceRoots) {
  sourceFiles.push(...walk(directory));
}

const envExample = readFileSync(envExamplePath, "utf8");
const guide = readFileSync(guidePath, "utf8");

const templateNames = new Set(
  [...envExample.matchAll(/^\s*([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]),
);

const sourceUsage = new Map();
const processEnvPattern = /process\.env(?:\.([A-Z][A-Z0-9_]*)|\[(?:["'])([A-Z][A-Z0-9_]*)(?:["'])\])/g;

for (const file of sourceFiles) {
  const content = readFileSync(file, "utf8");
  for (const match of content.matchAll(processEnvPattern)) {
    const name = match[1] ?? match[2];
    if (!sourceUsage.has(name)) sourceUsage.set(name, []);
    sourceUsage.get(name).push(relative(root, file));
  }
}

const documentedNames = new Set(
  [...guide.matchAll(/`([A-Z][A-Z0-9_]*)`/g)].map((match) => match[1]),
);

const sourceOnlyAllowlist = new Set([
  "COMMUNITY_INVITE_URL",
  "NODE_ENV",
  "TEST_DATABASE_URL",
  "SHARE_TEST_ORIGIN",
]);

const errors = [];

for (const name of sourceUsage.keys()) {
  if (!templateNames.has(name) && !sourceOnlyAllowlist.has(name)) {
    errors.push(`${name} is read by source but is missing from env.example`);
  }
  if (!documentedNames.has(name)) {
    errors.push(`${name} is read by source but is missing from the environment guide`);
  }
}

for (const name of templateNames) {
  if (!documentedNames.has(name)) {
    errors.push(`${name} is in env.example but is missing from the environment guide`);
  }
}

for (const name of sourceOnlyAllowlist) {
  if (sourceUsage.has(name) && !documentedNames.has(name)) {
    errors.push(`${name} is source-only but is missing from the environment guide`);
  }
}

const unusedTemplateNames = [...templateNames].filter((name) => !sourceUsage.has(name));

if (errors.length > 0) {
  console.error("Environment variable audit failed:");
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log(`Environment variable audit passed (${templateNames.size} template entries).`);
  console.log(`Direct process.env usage: ${sourceUsage.size} names.`);
  console.log(`Template entries not directly read by source: ${unusedTemplateNames.join(", ") || "none"}`);
}
