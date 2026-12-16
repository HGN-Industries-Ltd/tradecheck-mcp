import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".wrangler",
  "dist",
  "build",
  "secrets",
  ".venv",
  "__pycache__",
]);
const LOCK_HEADER_PATTERNS = [
  ["version", /^version:\s*/m],
  ["workflows", /^workflows:\s*$/m],
  ["dependencies", /^dependencies:\s*$/m],
];
const LOCK_DEP_KEY_RE = /^\s{2,4}['"]?([^'":\s]+)['"]?:\s*$/;
const LOCK_DEP_COMMIT_RE = /^\s+commit:\s*['"]?sha1-([0-9a-f]{40})['"]?\s*$/;
const ACTION_USES_RE = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm;
const STATIC_CLOUD_SECRET_RE = /\b(GCP_SA_KEY|GOOGLE_APPLICATION_CREDENTIALS_JSON|AWS_SECRET_ACCESS_KEY)\b/;
const SHELL_EXPR_RE = /\$\{\{/;

function walkFiles(rootDir, predicate) {
  const results = [];
  function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) {
          walk(fullPath);
        }
      } else if (predicate(entry.name, fullPath)) {
        results.push(fullPath);
      }
    }
  }
  walk(rootDir);
  results.sort();
  return results;
}

function parseNativeActionsLock(lockText) {
  const schemaErrors = [];
  for (const [key, pattern] of LOCK_HEADER_PATTERNS) {
    if (!pattern.test(lockText)) {
      schemaErrors.push(`Invalid native actions.lock schema: missing ${key}`);
    }
  }

  const lockedCommits = new Map();
  let inDeps = false;
  let currentDep = null;
  for (const line of lockText.split(/\r?\n/)) {
    if (/^dependencies:\s*$/.test(line)) {
      inDeps = true;
      currentDep = null;
      continue;
    }
    if (inDeps && line && !/^\s/.test(line) && !line.startsWith("#")) {
      inDeps = false;
      currentDep = null;
      continue;
    }
    if (!inDeps) {
      continue;
    }
    const depMatch = LOCK_DEP_KEY_RE.exec(line);
    if (depMatch) {
      currentDep = depMatch[1];
      continue;
    }
    if (currentDep !== null) {
      const commitMatch = LOCK_DEP_COMMIT_RE.exec(line);
      if (commitMatch) {
        lockedCommits.set(currentDep, commitMatch[1]);
      }
    }
  }

  return { schemaErrors, lockedCommits };
}

function checkCheckoutPersistCredentials(lines, workflowName) {
  const errors = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const checkoutMatch = /^(\s*)(?:-\s*)?uses:\s*actions\/checkout@/.exec(line);
    if (!checkoutMatch) {
      continue;
    }
    const stepIndent = checkoutMatch[1].length;
    const isListStart = /^\s*-\s*uses:/.test(line);
    let hasPersistFalse = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const next = lines[j];
      const trimmed = next.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const nextIndent = next.length - next.trimStart().length;
      if (isListStart && nextIndent <= stepIndent) {
        break;
      }
      if (!isListStart && (nextIndent < stepIndent || (nextIndent === stepIndent && trimmed.startsWith("-")))) {
        break;
      }
      if (/^persist-credentials:\s*false\b/.test(trimmed)) {
        hasPersistFalse = true;
        break;
      }
    }
    if (!hasPersistFalse) {
      errors.push(
        `actions/checkout step in ${workflowName} (line ${i + 1}) must set persist-credentials: false`
      );
    }
  }
  return errors;
}

export function checkGithubWorkflows(rootDir) {
  const absRoot = path.resolve(rootDir);
  const wfDir = path.join(absRoot, ".github", "workflows");
  if (!fs.existsSync(wfDir)) {
    return ["Missing .github/workflows directory"];
  }

  const errors = [];
  const lockPath = path.join(wfDir, "actions.lock");
  let lockedCommits = new Map();
  if (!fs.existsSync(lockPath)) {
    errors.push("Missing .github/workflows/actions.lock");
  } else {
    const parsed = parseNativeActionsLock(fs.readFileSync(lockPath, "utf8"));
    errors.push(...parsed.schemaErrors);
    lockedCommits = parsed.lockedCommits;
  }

  const workflows = fs
    .readdirSync(wfDir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.ya?ml$/i.test(e.name))
    .map((e) => path.join(wfDir, e.name))
    .sort();

  if (workflows.length === 0) {
    errors.push("No workflow YAML files found under .github/workflows");
    return errors;
  }

  for (const wfPath of workflows) {
    const wfName = path.basename(wfPath);
    const txt = fs.readFileSync(wfPath, "utf8");
    if (/\bpull_request_target\b/.test(txt)) {
      errors.push(`Forbidden pull_request_target trigger in ${wfName}`);
    }
    if (/\bwrite-all\b/.test(txt)) {
      errors.push(`Forbidden broad permissions: write-all in ${wfName}`);
    }
    if (!/^permissions:\s*$/m.test(txt) || !/^\s+contents:\s*read\b/m.test(txt)) {
      errors.push(`Missing top-level 'permissions: contents: read' in ${wfName}`);
    }
    const secretMatch = STATIC_CLOUD_SECRET_RE.exec(txt);
    if (secretMatch) {
      errors.push(
        `Forbidden static cloud credential reference (${secretMatch[1]}) in ${wfName}; use OIDC WIF`
      );
    }

    ACTION_USES_RE.lastIndex = 0;
    let usesMatch;
    while ((usesMatch = ACTION_USES_RE.exec(txt)) !== null) {
      const ref = usesMatch[1];
      if (ref.startsWith("./") || ref.startsWith("$/")) {
        continue;
      }
      if (!lockedCommits.has(ref)) {
        errors.push(
          `Unpinned/unlocked GitHub Action '${ref}' in ${wfName} (missing 40-char commit in actions.lock)`
        );
      }
    }

    const lines = txt.split(/\r?\n/);
    errors.push(...checkCheckoutPersistCredentials(lines, wfName));

    let inRun = false;
    let runIndent = 0;
    for (const line of lines) {
      const stripped = line.trimStart();
      const indent = line.length - stripped.length;
      if (/^(?:-\s*)?run:\s*/.test(stripped)) {
        inRun = true;
        runIndent = indent;
        if (SHELL_EXPR_RE.test(stripped)) {
          errors.push(`Forbidden \${{ }} shell interpolation in run: in ${wfName}`);
        }
        if (
          !stripped.endsWith("|") &&
          !stripped.endsWith(">") &&
          !stripped.endsWith("|-") &&
          !stripped.endsWith(">-")
        ) {
          inRun = false;
        }
        continue;
      }
      if (inRun) {
        if (stripped && indent <= runIndent) {
          inRun = false;
        } else if (SHELL_EXPR_RE.test(line)) {
          errors.push(`Forbidden \${{ }} inside multi-line run block in ${wfName}`);
        }
      }
    }
  }

  return errors;
}

export function checkNpmrcFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const lockfiles = walkFiles(absRoot, (name) => name === "package-lock.json");
  const errors = [];

  for (const lf of lockfiles) {
    const dir = path.dirname(lf);
    const relDir = path.relative(absRoot, dir).replace(/\\/g, "/") || ".";
    const npmrcPath = path.join(dir, ".npmrc");
    if (!fs.existsSync(npmrcPath)) {
      errors.push(`Missing .npmrc beside lockfile in ${relDir}`);
      continue;
    }
    const content = fs.readFileSync(npmrcPath, "utf8");
    if (!/^\s*ignore-scripts\s*=\s*true\s*$/m.test(content)) {
      errors.push(`Missing ignore-scripts=true in ${relDir}/.npmrc`);
    }
    const ageMatch = /^\s*min-release-age\s*=\s*(\d+)\s*$/m.exec(content);
    if (!ageMatch || Number.parseInt(ageMatch[1], 10) < 2) {
      errors.push(`Expected min-release-age >= 2 in ${relDir}/.npmrc`);
    }
  }

  return errors;
}

export function checkDockerfiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  const dockerfiles = walkFiles(
    absRoot,
    (name) => name === "Dockerfile" || name.startsWith("Dockerfile.")
  );
  const errors = [];

  for (const df of dockerfiles) {
    const relPath = path.relative(absRoot, df).replace(/\\/g, "/");
    const lines = fs.readFileSync(df, "utf8").split(/\r?\n/);
    const stageAliases = new Set(["scratch"]);
    for (let i = 0; i < lines.length; i += 1) {
      const match = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(lines[i]);
      if (!match) {
        continue;
      }
      const image = match[1];
      const alias = match[2];
      if (!stageAliases.has(image.toLowerCase())) {
        if (/:latest(?:@|$)/i.test(image)) {
          errors.push(`Forbidden :latest image tag in ${relPath} (line ${i + 1}): ${image}`);
        }
        if (!/@sha256:[0-9a-f]{64}$/i.test(image)) {
          errors.push(`Missing @sha256: digest pin in ${relPath} (line ${i + 1}): ${image}`);
        }
      }
      if (alias) {
        stageAliases.add(alias.toLowerCase());
      }
    }
  }

  return errors;
}

export function runCiSecurityGuards(rootDir = process.cwd()) {
  return [
    ...checkGithubWorkflows(rootDir),
    ...checkNpmrcFiles(rootDir),
    ...checkDockerfiles(rootDir),
  ];
}

function main() {
  const errors = runCiSecurityGuards(process.cwd());
  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`SECURITY GUARD FAILED: ${err}`);
    }
    process.exit(1);
  }
  console.log("All CI security guards passed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
