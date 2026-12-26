import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, posix, win32 } from "node:path";
import test from "node:test";

import { findReleaseBootstrapViolations, isPathStrictlyInside } from "../lib/check-release-bootstrap.mjs";

const PIN = "3d3c42e5aac5ba805825da76410c181273ba90b1";
const APPROVED_ENV = [
  { key: "NODE_ENV", value: "production" },
  { key: "ALLOWED_APP_HOSTS", value: "restoreassist.app,www.restoreassist.app", scope: "RUN_TIME", type: "GENERAL" },
  { key: "GIT_SHA", value: "${_self.COMMIT_HASH}", scope: "RUN_AND_BUILD_TIME", type: "GENERAL" },
  ...["CREDENTIAL_ENCRYPTION_KEY", "NEXTAUTH_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "DATABASE_URL", "TENANT_DATABASE_HOST_ALLOWLIST", "ANTHROPIC_API_KEY", "PILOT_TESTER_JUDGE_API_KEY", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "CLOUDINARY_URL", "XERO_WEBHOOK_KEY", "GITHUB_WEBHOOK_SECRET", "MAILTRAP_API_KEY", "CRON_SECRET", "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON"]
    .map((key) => ({ key, scope: "RUN_TIME", type: "SECRET" })),
  { key: "NEXT_PUBLIC_GOOGLE_ANDROID_WEB_CLIENT_ID", scope: "RUN_AND_BUILD_TIME", type: "SECRET" },
  { key: "TENANT_DATABASE_PROVISIONING_ENABLED", value: "false", scope: "RUN_TIME", type: "GENERAL" },
  { key: "NEXTAUTH_URL", value: "https://restoreassist.app", scope: "RUN_TIME", type: "GENERAL" },
  { key: "SENDER_EMAIL", scope: "RUN_TIME", type: "GENERAL" },
  { key: "ASC_API_KEY_ID", scope: "RUN_TIME", type: "GENERAL" },
  { key: "ASC_ISSUER_ID", scope: "RUN_TIME", type: "GENERAL" },
];

function fixture({ packageManager, packageLock = true, pnpmLock = false, uses = `actions/checkout@${PIN}`, workflowCommand = "node --test", runtimeCommand, manifestDependencies = {}, lockDependencies = manifestDependencies, overrides, iosVersions, serviceImage, providerBuild, providerRun, packageScripts = {}, shellFiles = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), "restoreassist-release-bootstrap-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  const manifest = { name: "fixture", dependencies: manifestDependencies };
  if (packageManager) manifest.packageManager = packageManager;
  if (overrides) manifest.overrides = overrides;
  manifest.scripts = { test: workflowCommand, postinstall: "prisma generate", ...packageScripts };
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify(manifest),
  );
  writeFileSync(join(root, ".npmrc"), readFileSync(".npmrc"));
  if (packageLock) {
    writeFileSync(
      join(root, "package-lock.json"),
      JSON.stringify({
        name: "fixture",
        lockfileVersion: 3,
        packages: {
          "": { dependencies: lockDependencies },
          ...(iosVersions ? {
            "node_modules/@capacitor/core": { version: iosVersions.lock },
            "node_modules/@capacitor/ios": { version: iosVersions.iosLock ?? iosVersions.lock },
          } : {}),
        },
      }),
    );
  }
  if (pnpmLock) writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(
    join(root, ".github", "workflows", "ci.yml"),
    `jobs:\n  test:\n${serviceImage ? `    services:\n      db:\n        image: ${serviceImage}\n` : ""}    steps:\n      - uses: ${uses}\n`,
  );
  if (runtimeCommand) {
    mkdirSync(join(root, "config"), { recursive: true });
    writeFileSync(join(root, "config", "runtime.ts"), runtimeCommand);
  }
  if (providerBuild || providerRun) {
    mkdirSync(join(root, ".do"), { recursive: true });
    writeFileSync(
      join(root, ".do", "app.yaml"),
      `name: fixture\nservices:\n  - name: web\n    github: {repo: CleanExpo/RestoreAssist, branch: main, deploy_on_push: false}\n    environment_slug: node-js\n${providerBuild ? `    build_command: ${JSON.stringify(providerBuild)}\n` : ""}${providerRun ? `    run_command: ${JSON.stringify(providerRun)}\n` : ""}    envs: ${JSON.stringify(APPROVED_ENV)}\n`,
    );
  }
  for (const [name, contents] of Object.entries(shellFiles)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  if (iosVersions && iosVersions.files !== false) {
    const manifestDirectory = join(root, "ios", "App", "CapApp-SPM");
    const resolutionDirectory = join(
      root,
      "ios",
      "App",
      "App.xcodeproj",
      "project.xcworkspace",
      "xcshareddata",
      "swiftpm",
    );
    mkdirSync(manifestDirectory, { recursive: true });
    mkdirSync(resolutionDirectory, { recursive: true });
    writeFileSync(
      join(manifestDirectory, "Package.swift"),
      `.package(url: "https://github.com/ionic-team/capacitor-swift-pm.git", exact: "${iosVersions.manifest}")\n`,
    );
    writeFileSync(
      join(resolutionDirectory, "Package.resolved"),
      JSON.stringify({ pins: [{ identity: "capacitor-swift-pm", state: { version: iosVersions.resolved } }] }),
    );
  }
  return root;
}

test("accepts the npm lockfile contract and immutable action SHA", () => {
  assert.deepEqual(findReleaseBootstrapViolations(fixture()), []);
});

test("rejects a missing npm lockfile", () => {
  const violations = findReleaseBootstrapViolations(fixture({ packageLock: false }));
  assert.match(violations.join("\n"), /package-lock\.json is required/);
});

test("rejects a pnpm lockfile beside the npm lockfile", () => {
  const violations = findReleaseBootstrapViolations(fixture({ pnpmLock: true }));
  assert.match(violations.join("\n"), /pnpm-lock\.yaml must not coexist/);
});

test("rejects a package script that invokes pnpm", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ workflowCommand: "pnpm vitest run" }),
  );
  assert.match(violations.join("\n"), /still invokes pnpm/);
});

test("rejects direct and transitive provider migration commands", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({ providerBuild: "npx --no-install prisma migrate deploy" })).join("\n"),
    /automatic production migration command/,
  );
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerBuild: "npm run build",
      packageScripts: { build: "npm run prepare-prod", "prepare-prod": "prisma migrate resolve --applied stale" },
    })).join("\n"),
    /package\.json#scripts\.prepare-prod.*automatic production migration command/,
  );
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerRun: "npm start",
      packageScripts: { prestart: "prisma migrate deploy", start: "next start" },
    })).join("\n"),
    /package\.json#scripts\.prestart.*automatic production migration command/,
  );
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerBuild: "npm run build",
      packageScripts: { build: "sh scripts/build.sh", "db:release": "prisma migrate deploy" },
      shellFiles: { "scripts/build.sh": "#!/bin/sh\nexec npm run db:release\n" },
    })).join("\n"),
    /scripts\/build\.sh.*package\.json#scripts\.db:release.*automatic production migration command/,
  );
});

test("rejects an unapproved echo without misclassifying quoted migration words as execution", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ providerBuild: 'echo "prisma migrate deploy is forbidden"' }),
  );
  assert.match(violations.join("\n"), /not an exact approved provider command/);
  assert.doesNotMatch(violations.join("\n"), /reaches an automatic production migration command/);
});

test("rejects executable shell substitution in an otherwise harmless-looking echo", () => {
  assert.match(
    findReleaseBootstrapViolations(
      fixture({ providerBuild: 'echo "$(npx prisma migrate deploy)"' }),
    ).join("\n"),
    /executable shell substitution/,
  );
});

test("rejects inline Node and Python provider programs", () => {
  for (const providerRun of [
    `node -e "require('child_process').execFileSync('npx',['prisma','migrate','deploy'])"`,
    `python3 -c "import subprocess; subprocess.run(['npx','prisma','migrate','deploy'])"`,
  ]) {
    assert.match(
      findReleaseBootstrapViolations(fixture({ providerRun })).join("\n"),
      /dynamic or inline runtime invocation that cannot be statically proven non-mutating/,
    );
  }
});

test("rejects runtime flags and dynamic sourced paths that obscure provider code", () => {
  for (const providerRun of [
    `node -p "require('child_process').execSync('npx prisma migrate deploy')"`,
    `node --no-warnings -e "require('child_process').execSync('npx prisma migrate deploy')"`,
    "bash scripts/start.sh",
  ]) {
    const shellFiles = providerRun.startsWith("bash")
      ? { "scripts/start.sh": ". \"$SCRIPT_DIR/migrate.sh\"\n" }
      : {};
    assert.match(
      findReleaseBootstrapViolations(fixture({ providerRun, shellFiles })).join("\n"),
      /cannot be statically proven non-mutating/,
    );
  }
});

test("normalises env and nohup wrappers before provider inspection", () => {
  for (const providerRun of [
    `env node -e "require('child_process').execSync('npx prisma migrate deploy')"`,
    "env NODE_ENV=production bash scripts/migrate.sh",
    `nohup python3 -c "import subprocess; subprocess.run(['npx','prisma','migrate','deploy'])"`,
  ]) {
    const shellFiles = providerRun.includes("scripts/migrate.sh")
      ? { "scripts/migrate.sh": "npx prisma migrate deploy\n" }
      : {};
    assert.match(
      findReleaseBootstrapViolations(fixture({ providerRun, shellFiles })).join("\n"),
      /cannot be statically proven non-mutating|automatic production migration command/,
    );
  }
});

test("rejects env wrapper options it cannot safely normalise", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({ providerRun: "env -i node scripts/harmless.mjs" })).join("\n"),
    /env wrapper with dynamic options/,
  );
});

test("fails closed on other command wrappers", () => {
  for (const wrapper of ["nice", "timeout 30", "stdbuf -oL", "setsid", "sudo", "xargs"]) {
    assert.match(
      findReleaseBootstrapViolations(fixture({ providerRun: `${wrapper} node scripts/harmless.mjs` })).join("\n"),
      /unsupported command wrapper/,
    );
  }
});

test("fails closed on shell control flow and grouping around migration commands", () => {
  for (const providerRun of [
    "if true; then npx --no-install prisma migrate deploy; fi",
    "while true; do npx --no-install prisma migrate deploy; done",
    "true && ( npx --no-install prisma migrate deploy )",
    "{ npx --no-install prisma migrate deploy; }",
    "! npx --no-install prisma migrate deploy",
  ]) {
    assert.match(
      findReleaseBootstrapViolations(fixture({ providerRun })).join("\n"),
      /shell control flow or grouping that cannot be statically proven non-mutating/,
    );
  }
});

test("fails closed on a single pipe before a migration command", () => {
  assert.match(
    findReleaseBootstrapViolations(
      fixture({ providerBuild: "true | npx --no-install prisma migrate deploy" }),
    ).join("\n"),
    /shell metacharacters, a pipe/,
  );
});

test("normalises absolute shell paths and inspects the referenced file", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerRun: "/bin/sh scripts/migrate.sh",
      shellFiles: { "scripts/migrate.sh": "npx --no-install prisma migrate deploy\n" },
    })).join("\n"),
    /automatic production migration command/,
  );
});

test("rejects npx global options and version-selected Prisma migration commands", () => {
  for (const providerBuild of [
    "npx --yes prisma migrate deploy",
    "npx prisma@6.13.0 migrate deploy",
  ]) {
    assert.match(
      findReleaseBootstrapViolations(fixture({ providerBuild })).join("\n"),
      /automatic production migration command/,
    );
  }
});

test("normalises npm global options before recursively inspecting package scripts", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerBuild: "npm --silent run db:release",
      packageScripts: { "db:release": "prisma migrate deploy" },
    })).join("\n"),
    /automatic production migration command/,
  );
});

test("recursively inspects tsx provider entry points", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerBuild: "tsx scripts/migrate.ts",
      shellFiles: {
        "scripts/migrate.ts": "import { execSync } from 'node:child_process';\nexecSync('npx prisma migrate deploy');\n",
      },
    })).join("\n"),
    /can execute child processes or reach a database/,
  );
});

test("rejects an unapproved local tsx helper even when it looks harmless", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerBuild: "tsx scripts/build-index.ts",
      shellFiles: {
        "scripts/build-index.ts": "import fs from 'node:fs/promises';\nawait fs.writeFile('public/index.json', '[]');\n",
      },
    })).join("\n"),
    /not an exact approved provider command/,
  );
});

test("rejects unapproved echoes without mistaking quoted words for control flow", () => {
  for (const providerRun of [
    'echo "if then while do done"',
    'echo "( harmless grouping text )"',
    'echo "{ harmless brace text }"',
  ]) {
    const violations = findReleaseBootstrapViolations(fixture({ providerRun }));
    assert.match(violations.join("\n"), /not an exact approved provider command/);
    assert.doesNotMatch(violations.join("\n"), /shell control flow or grouping/);
  }
});

test("recursively inspects sourced provider shell files", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerRun: "bash scripts/start.sh",
      shellFiles: {
        "scripts/start.sh": "#!/bin/sh\n. scripts/migrate.sh\n",
        "scripts/migrate.sh": "#!/bin/sh\nnpx prisma migrate deploy\n",
      },
    })).join("\n"),
    /scripts\/migrate\.sh.*automatic production migration command/,
  );
});

test("rejects a local Node provider wrapper that can launch migration commands", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerBuild: "node scripts/provider-migrate.mjs",
      shellFiles: {
        "scripts/provider-migrate.mjs": "import { execFileSync } from 'node:child_process';\nexecFileSync('npx', ['prisma', 'migrate', 'deploy']);\n",
      },
    })).join("\n"),
    /can execute child processes/,
  );
});

test("rejects an unapproved local Node provider helper even when it looks harmless", () => {
  assert.match(
    findReleaseBootstrapViolations(fixture({
      providerBuild: "node scripts/harmless.mjs",
      shellFiles: { "scripts/harmless.mjs": "console.log('build metadata');\n" },
    })).join("\n"),
    /not an exact approved provider command/,
  );
});

test("rejects shell and runtime migration indirections outside the old deny-list", () => {
  for (const providerRun of [
    "time npx --no-install prisma migrate deploy",
    "/usr/bin/time npx prisma migrate deploy",
    "bash -lc 'npx --no-install prisma migrate deploy'",
    "sh -lc 'npx prisma migrate deploy'",
    "dash -c 'npx prisma migrate deploy'",
    "zsh -c 'npx prisma migrate deploy'",
    "./node_modules/.bin/prisma migrate deploy",
    "eval 'npx --no-install prisma migrate deploy'",
    "corepack npx --no-install prisma migrate deploy",
    "perl -e 'system q(npx prisma migrate deploy)'",
    "ruby -e 'system(%q[npx prisma migrate deploy])'",
    "find . -maxdepth 0 -exec npx prisma migrate deploy ';'",
    "bunx prisma migrate deploy",
    "yarn dlx prisma migrate deploy",
    "make migrate",
  ]) {
    assert.match(
      findReleaseBootstrapViolations(fixture({ providerRun })).join("\n"),
      /not an exact approved provider command/,
      providerRun,
    );
  }
});

test("accepts only the current versioned provider command and executable closure", () => {
  assert.deepEqual(findReleaseBootstrapViolations(process.cwd()), []);
});

test("provider allow-list detects a changed approved executable body", () => {
  const root = fixture({
    providerBuild: "npm run build",
    providerRun: "npm start",
    packageScripts: {
      prebuild: "tsx scripts/build-help-index.ts",
      build: 'NODE_OPTIONS="--max-old-space-size=8192" sh scripts/build.sh',
      start: "sh scripts/start-production.sh",
    },
    shellFiles: Object.fromEntries(
      [
        "Dockerfile",
        "docker/entrypoint.sh",
        "scripts/build-help-index.ts",
        "scripts/build.sh",
        "scripts/start-production.sh",
      ]
        .map((name) => [name, readFileSync(name, "utf8")]),
    ),
  });
  writeFileSync(join(root, ".do", "app.yaml"), readFileSync(".do/app.yaml", "utf8"));
  assert.deepEqual(findReleaseBootstrapViolations(root), []);
  writeFileSync(
    join(root, "scripts", "build.sh"),
    `${readFileSync(join(root, "scripts", "build.sh"), "utf8")}\necho changed\n`,
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /scripts\/build\.sh content hash mismatch/,
  );
});

test("provider allow-list detects an added lifecycle indirection", () => {
  const root = fixture({
    providerBuild: "npm run build",
    providerRun: "npm start",
    packageScripts: {
      prebuild: "tsx scripts/build-help-index.ts",
      build: 'NODE_OPTIONS="--max-old-space-size=8192" sh scripts/build.sh',
      postbuild: "time npx prisma migrate deploy",
      start: "sh scripts/start-production.sh",
    },
    shellFiles: Object.fromEntries(
      ["scripts/build-help-index.ts", "scripts/build.sh", "scripts/start-production.sh"]
        .map((name) => [name, readFileSync(name, "utf8")]),
    ),
  });
  const violations = findReleaseBootstrapViolations(root).join("\n");
  assert.match(violations, /scripts\.postbuild is an unapproved provider lifecycle hook/);
});

test("provider allow-list rejects every npm install lifecycle hook except the exact approved postinstall", () => {
  for (const lifecycle of [
    "preinstall", "install", "prepublish", "preprepare", "prepare", "postprepare", "dependencies",
  ]) {
    const root = fixture({
      providerBuild: "npm run build",
      providerRun: "npm start",
      packageScripts: { [lifecycle]: "prisma migrate deploy" },
    });
    assert.match(
      findReleaseBootstrapViolations(root).join("\n"),
      new RegExp(`scripts\\.${lifecycle} is an unapproved provider lifecycle hook`),
      lifecycle,
    );
  }
  const root = fixture({
    providerBuild: "npm run build",
    providerRun: "npm start",
    packageScripts: { postinstall: "prisma migrate deploy" },
  });
  const violations = findReleaseBootstrapViolations(root).join("\n");
  assert.match(violations, /scripts\.postinstall must exactly equal "prisma generate"/);
  assert.match(violations, /automatic production migration command/);
});

test("provider allow-list rejects execution-affecting environment entries", () => {
  const root = fixture({ providerBuild: "npm run build", providerRun: "npm start" });
  const specPath = join(root, ".do", "app.yaml");
  writeFileSync(
    specPath,
    readFileSync(specPath, "utf8").replace(
      /envs: \[/,
      'envs: [{"key":"NODE_OPTIONS","value":"--require ./scripts/preload.cjs","scope":"RUN_AND_BUILD_TIME","type":"GENERAL"},',
    ),
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /envs\.NODE_OPTIONS is not an exact approved provider environment entry/,
  );
});

test("provider allow-list rejects inherited app-level environment entries", () => {
  const root = fixture({ providerBuild: "npm run build", providerRun: "npm start" });
  const specPath = join(root, ".do", "app.yaml");
  writeFileSync(
    specPath,
    readFileSync(specPath, "utf8").replace(
      "services:\n",
      "envs:\n  - key: NPM_CONFIG_SCRIPT_SHELL\n    value: ./scripts/provider-shell.sh\n    scope: RUN_AND_BUILD_TIME\n    type: GENERAL\nservices:\n",
    ),
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /unapproved top-level fields: envs/,
  );
});

test("provider allow-list rejects a second git source beside the approved GitHub source", () => {
  const root = fixture({ providerBuild: "npm run build", providerRun: "npm start" });
  const specPath = join(root, ".do", "app.yaml");
  writeFileSync(
    specPath,
    readFileSync(specPath, "utf8").replace(
      "    environment_slug: node-js\n",
      "    git: {repo_clone_url: https://example.invalid/alternate.git, branch: main}\n    environment_slug: node-js\n",
    ),
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /services\/web\.git is an unapproved source or execution selector/,
  );
});

test("provider allow-list rejects source-directory and Dockerfile closure escapes", () => {
  for (const field of ["source_dir", "dockerfile_path"]) {
    const root = fixture({ providerBuild: "npm run build", providerRun: "npm start" });
    const specPath = join(root, ".do", "app.yaml");
    writeFileSync(
      specPath,
      readFileSync(specPath, "utf8").replace("    environment_slug: node-js\n", `    environment_slug: node-js\n    ${field}: alternate\n`),
    );
    assert.match(
      findReleaseBootstrapViolations(root).join("\n"),
      new RegExp(`${field} is an unapproved source or execution selector`),
    );
  }
});

test("provider allow-list binds npm configuration byte-for-byte", () => {
  const root = fixture({ providerBuild: "npm run build", providerRun: "npm start" });
  writeFileSync(join(root, ".npmrc"), "legacy-peer-deps=true\nscript-shell=./scripts/provider-shell.sh\n");
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /\.npmrc content hash mismatch/);
});

test("provider allow-list rejects symlink substitutions even when target bytes match", () => {
  const root = fixture({
    providerBuild: "npm run build",
    providerRun: "npm start",
    packageScripts: {
      prebuild: "tsx scripts/build-help-index.ts",
      build: 'NODE_OPTIONS="--max-old-space-size=8192" sh scripts/build.sh',
      start: "sh scripts/start-production.sh",
    },
    shellFiles: Object.fromEntries(
      ["scripts/build-help-index.ts", "scripts/build.sh", "scripts/start-production.sh"]
        .map((name) => [name, readFileSync(name, "utf8")]),
    ),
  });
  renameSync(join(root, ".npmrc"), join(root, ".npmrc.bytes"));
  symlinkSync(".npmrc.bytes", join(root, ".npmrc"));
  renameSync(join(root, "scripts", "build.sh"), join(root, "scripts", "build.sh.bytes"));
  symlinkSync("build.sh.bytes", join(root, "scripts", "build.sh"));
  const violations = findReleaseBootstrapViolations(root).join("\n");
  assert.match(violations, /\.npmrc is missing from the provider execution closure/);
  assert.match(violations, /approved provider executable scripts\/build\.sh is missing/);
});

test("provider allow-list rejects duplicate component identities introduced by YAML aliases", () => {
  const root = fixture({ providerBuild: "npm run build", providerRun: "npm start" });
  const specPath = join(root, ".do", "app.yaml");
  const source = readFileSync(specPath, "utf8");
  writeFileSync(
    specPath,
    source.replace(
      "services:\n  - name: web\n",
      `component: &web\n  name: web\n  build_command: npm run build\n  run_command: npm start\n  envs: ${JSON.stringify(APPROVED_ENV)}\nservices:\n  - *web\n  - name: web\n`,
    ),
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /duplicate provider component services\/web/,
  );
});

test("provider allow-list rejects an extra component even without explicit commands", () => {
  const root = fixture({
    providerBuild: "npm run build",
    providerRun: "npm start",
    packageScripts: {
      prebuild: "tsx scripts/build-help-index.ts",
      build: 'NODE_OPTIONS="--max-old-space-size=8192" sh scripts/build.sh',
      start: "sh scripts/start-production.sh",
    },
    shellFiles: Object.fromEntries(
      ["scripts/build-help-index.ts", "scripts/build.sh", "scripts/start-production.sh"]
        .map((name) => [name, readFileSync(name, "utf8")]),
    ),
  });
  const specPath = join(root, ".do", "app.yaml");
  writeFileSync(
    specPath,
    `${readFileSync(specPath, "utf8")}\nworkers:\n  - name: unreviewed-worker\n`,
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /workers\/unreviewed-worker is not an approved provider component/,
  );
});

test("rejects a mutable major action tag", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ uses: "actions/checkout@v7" }),
  );
  assert.match(violations.join("\n"), /immutable commit SHA/);
});

test("semantic workflow inspection rejects a mutable action behind a quoted uses key", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(
    workflowPath,
    readFileSync(workflowPath, "utf8").replace(
      `- uses: actions/checkout@${PIN}`,
      '- "uses": actions/checkout@v7',
    ),
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /external action must use a full immutable commit SHA; observed actions\/checkout@v7/,
  );
});

test("semantic workflow inspection rejects a mutable image behind a quoted image key", () => {
  const root = fixture({ serviceImage: "pgvector/pgvector:pg16" });
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(
    workflowPath,
    readFileSync(workflowPath, "utf8").replace(
      "image: pgvector/pgvector:pg16",
      '"image": pgvector/pgvector:pg16',
    ),
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /image must use an immutable sha256 digest/,
  );
});

test("semantic workflow inspection rejects anchors, aliases and merge indirection", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(
    workflowPath,
    `defaults: &step\n  uses: actions/checkout@${PIN}\njobs:\n  test:\n    steps:\n      - <<: *step\n`,
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /contains YAML anchors or aliases/,
  );
});

test("semantic workflow inspection rejects duplicate YAML keys", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(
    workflowPath,
    `jobs:\n  test:\n    steps:\n      - uses: actions/checkout@${PIN}\n        uses: actions/checkout@v7\n`,
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /is not strict unambiguous YAML: Map keys must be unique/,
  );
});

test("semantic workflow inspection rejects scalar mutable job containers and digest suffixes", () => {
  for (const container of [
    "alpine:latest",
    `alpine@sha256:${"a".repeat(64)}-mutable`,
    `alpine@SHA256:${"a".repeat(64)}`,
    `alpine@sha256:${"A".repeat(64)}`,
  ]) {
    const root = fixture();
    const workflowPath = join(root, ".github", "workflows", "ci.yml");
    writeFileSync(
      workflowPath,
      readFileSync(workflowPath, "utf8").replace("  test:\n", `  test:\n    container: ${container}\n`),
    );
    assert.match(findReleaseBootstrapViolations(root).join("\n"), /image must use an immutable sha256 digest/);
  }
});

test("semantic workflow inspection rejects digest-looking suffixes on Docker actions", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(
    workflowPath,
    readFileSync(workflowPath, "utf8").replace(
      `actions/checkout@${PIN}`,
      `docker://alpine@sha256:${"a".repeat(64)}-mutable`,
    ),
  );
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /Docker action must use an immutable sha256 digest/);
});

test("semantic workflow inspection requires canonical lowercase Docker action digests", () => {
  for (const target of [
    `docker://alpine@SHA256:${"a".repeat(64)}`,
    `docker://alpine@sha256:${"A".repeat(64)}`,
  ]) {
    const root = fixture({ uses: target });
    assert.match(
      findReleaseBootstrapViolations(root).join("\n"),
      /Docker action must use an immutable sha256 digest/,
    );
  }

  assert.deepEqual(
    findReleaseBootstrapViolations(
      fixture({ uses: `docker://alpine@sha256:${"a".repeat(64)}` }),
    ),
    [],
  );
});

test("semantic workflow inspection resolves local Docker and composite actions", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(
    workflowPath,
    readFileSync(workflowPath, "utf8").replace(`actions/checkout@${PIN}`, "./.github/actions/outer"),
  );
  mkdirSync(join(root, ".github", "actions", "outer"), { recursive: true });
  mkdirSync(join(root, ".github", "actions", "inner"), { recursive: true });
  writeFileSync(
    join(root, ".github", "actions", "outer", "action.yml"),
    "name: outer\nruns:\n  using: composite\n  steps:\n    - uses: ./.github/actions/inner\n",
  );
  writeFileSync(
    join(root, ".github", "actions", "inner", "action.yaml"),
    "name: inner\nruns:\n  using: docker\n  image: docker://alpine:latest\n",
  );
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /Docker action must use an immutable sha256 digest/);
});

test("semantic workflow inspection rejects missing, escaping and ambiguous local actions", () => {
  for (const target of ["./.github/actions/missing", "./../escape"] ) {
    const root = fixture();
    const workflowPath = join(root, ".github", "workflows", "ci.yml");
    writeFileSync(workflowPath, readFileSync(workflowPath, "utf8").replace(`actions/checkout@${PIN}`, target));
    assert.match(findReleaseBootstrapViolations(root).join("\n"), /local reference escapes|local action must reference/);
  }

  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(workflowPath, readFileSync(workflowPath, "utf8").replace(`actions/checkout@${PIN}`, "./.github/actions/ambiguous"));
  mkdirSync(join(root, ".github", "actions", "ambiguous"), { recursive: true });
  for (const name of ["action.yml", "action.yaml"]) {
    writeFileSync(join(root, ".github", "actions", "ambiguous", name), "name: x\nruns: {using: node20, main: index.js}\n");
  }
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /exactly one regular non-symlink/);
});

test("semantic workflow inspection rejects symlinked and unknown local actions", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(workflowPath, readFileSync(workflowPath, "utf8").replace(`actions/checkout@${PIN}`, "./.github/actions/link"));
  mkdirSync(join(root, ".github", "actions", "target"), { recursive: true });
  writeFileSync(join(root, ".github", "actions", "target", "action.yml"), "name: x\nruns: {using: node20, main: index.js}\n");
  symlinkSync("target", join(root, ".github", "actions", "link"));
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /traverses a symlink/);

  writeFileSync(workflowPath, readFileSync(workflowPath, "utf8").replace("./.github/actions/link", "./.github/actions/target"));
  writeFileSync(join(root, ".github", "actions", "target", "action.yml"), "name: x\nruns: {using: plugin, main: index.js}\n");
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /runs\.using is unsupported/);
});

test("semantic workflow inspection binds every Node local-action executable", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(workflowPath, readFileSync(workflowPath, "utf8").replace(`actions/checkout@${PIN}`, "./.github/actions/node-action"));
  mkdirSync(join(root, ".github", "actions", "node-action"), { recursive: true });
  writeFileSync(
    join(root, ".github", "actions", "node-action", "action.yml"),
    "name: node action\nruns:\n  using: node20\n  main: main.js\n  pre: missing-pre.js\n  post: missing-post.js\n",
  );
  writeFileSync(join(root, ".github", "actions", "node-action", "main.js"), "export {};\n");
  const violations = findReleaseBootstrapViolations(root).join("\n");
  assert.match(violations, /runs\.pre is missing/);
  assert.match(violations, /runs\.post is missing/);
});

test("semantic workflow inspection resolves local reusable workflows and rejects missing targets", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  writeFileSync(
    workflowPath,
    `jobs:\n  reusable:\n    uses: ./.github/workflows/nested.yml\n`,
  );
  writeFileSync(
    join(root, ".github", "workflows", "nested.yml"),
    `jobs:\n  test:\n    container: alpine:latest\n    steps: []\n`,
  );
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /image must use an immutable sha256 digest/);

  writeFileSync(workflowPath, `jobs:\n  reusable:\n    uses: ./.github/workflows/missing.yml\n`);
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /local reference escapes the repository, is missing/);
});

test("semantic workflow inspection rejects cyclic local reusable workflows", () => {
  const root = fixture();
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  const nestedPath = join(root, ".github", "workflows", "nested.yml");
  writeFileSync(workflowPath, "jobs:\n  nested:\n    uses: ./.github/workflows/nested.yml\n");
  writeFileSync(nestedPath, "jobs:\n  original:\n    uses: ./.github/workflows/ci.yml\n");
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /cyclic local reusable-workflow reference/);
});

test("semantic workflow inspection covers the current workflow population", () => {
  const workflowPopulation = readdirSync(join(process.cwd(), ".github", "workflows"))
    .filter((name) => /\.ya?ml$/i.test(name));
  // A deliberate review tripwire: adding a workflow must force someone to
  // re-confirm the inspection below still holds over the new population.
  // Reviewed 2026-12-25 at 37 -> 38: tier2-auto-merge.yml (UNI-4306). Runs on status,
  // pull_request_target and merge_group, so only main's copy runs, on a GitHub-hosted runner.
  // Its one job calls the CleanExpo/skills-library reusable workflow at a full commit, with
  // contents/pull-requests/statuses: write and checks/actions: read, no secrets beyond the job
  // token, no environment, no install, no migrate. Pull request code is never checked out or
  // run. It may merge a Tier 2 pull request, and a merge to main publishes the site.
  // findReleaseBootstrapViolations returned 0 over all 38, and on an exported copy flagged
  // both the caller pinned to `@main` and a planted `actions/checkout@v4` in this file.
  // Prior review 2026-12-21 at 36 -> 37: learning-harness-nightly.yml (PR 2953). Runs on a
  // nightly schedule and workflow_dispatch only, never on a pull request; contents and
  // actions: read. One secret, TYPESAFE_API_KEY, on the learning-harness environment and
  // passed only to the key check and the paid step, which stops at a dollar limit. Checkout
  // (persist-credentials false), setup-node and upload-artifact SHA-pinned; npm ci with
  // --ignore-scripts, no migrate, no deploy. findReleaseBootstrapViolations returned 0 over
  // all 37, and on an exported copy flagged a planted `actions/checkout@v4` in this file.
  // Prior review 2026-12-21 at 35 -> 36: nexus-receipt-retry.yml (RA-9235). Runs on a
  // two-hourly schedule and workflow_dispatch only, never on a pull request, so only the
  // default branch's copy runs; contents/pull-requests/statuses: read and actions: write,
  // no secrets beyond the job token, no environment, no install, no migrate, no deploy.
  // Checkout (persist-credentials false) and setup-node SHA-pinned; runs
  // scripts/ci/nexus-receipt/retry.mjs, which reads open PRs and their receipt statuses
  // and re-runs at most four existing receipt runs. findReleaseBootstrapViolations
  // returned 0 over all 36, and on an exported copy flagged a planted
  // `actions/checkout@v4` in this file.
  // Prior review 2026-12-04 at 34 -> 35: ready-guard.yml (RA-8888). Runs on
  // pull_request (ready_for_review, synchronize, reopened) for same-repo,
  // non-draft PRs only; contents/checks/statuses: read and pull-requests: write,
  // no secrets beyond the job token, no environment, no install, no migrate, no
  // deploy. Checkout of the default branch (SHA-pinned, persist-credentials
  // false) and setup-node SHA-pinned; runs scripts/ci/ready-guard.mjs, which
  // reads the head's checks, receipt and review threads and may convert the PR
  // to draft and write one comment. findReleaseBootstrapViolations returned 0
  // over all 35, and flagged a planted `actions/checkout@v4` in this file.
  // (purge-edge-cache.yml was added and then removed again by #2777, so main
  // stood at 34 before this.)
  // Prior review 2026-12-02 at 33 -> 34: dependency-audit-main.yml (RA-8830). Runs on a
  // daily schedule and workflow_dispatch only, never on a pull request; contents:
  // read and issues: write, no secrets beyond the job token, no environment, no
  // migrate, no deploy. Checkout and setup-node SHA-pinned; installs with
  // `npm ci --ignore-scripts`, then runs the production dependency audit and files
  // or updates one `dependency-audit` issue. findReleaseBootstrapViolations
  // returned 0 over all 34.
  // Prior review 2026-12-01 at 32 -> 33: migration-additive-check.yml (RA-8757).
  // pull_request_target, so the base branch's copy runs; contents: read, no
  // secrets, no environment, no install, no migrate, no deploy. Checkout of the
  // base branch only (SHA-pinned, persist-credentials false); the PR head is
  // fetched with the job token as a one-command header and only its migration
  // SQL is read, by the base branch's scripts/ci. findReleaseBootstrapViolations
  // returned 0 over all 33, and on an exported copy flagged a planted
  // `actions/checkout@v4` in this file, so the inspection covers it.
  // Prior review 2026-11-29 at 31 -> 32: nexus-sandbox-proof.yml (RA-8676). Runs on
  // pull_request, push to main, a weekly schedule and workflow_dispatch with
  // contents: read only, no secrets and no environment; checkout
  // (persist-credentials false) and setup-node SHA-pinned; it installs the pinned
  // Codex CLI and may relax one AppArmor sysctl on the ephemeral runner; no migrate,
  // no deploy. The same change routes the nexus-release-receipt.yml review through
  // scripts/ci/nexus-receipt/sandbox.mjs. findReleaseBootstrapViolations returned 0
  // over all 32, and on an exported copy flagged a planted `actions/checkout@v4`
  // in each of the two nexus workflows, so the inspection covers both.
  // Prior review 2026-11-27 at 30 -> 31: nexus-release-receipt.yml (UNI-3575, PR 2728).
  // pull_request_target with checkout and setup-node SHA-pinned; the PR head is
  // checked out to ./pr and only read by Codex, never installed or run; the Codex
  // credential is on the nexus-release-receipt environment; no migrate, no deploy.
  // findReleaseBootstrapViolations returned 0 over all 31, and flagged a planted
  // `actions/checkout@v4` in this file, so the inspection covers it.
  // Prior review 2026-11-23 at 29 -> 30: report-theme-canary.yml (RA-8110). Runs the synthetic
  // report canary on `next dev` only: checkout and setup-node SHA-pinned, no secrets, no
  // migrate, no deploy. findReleaseBootstrapViolations returned 0 over all 30.
  // Prior review 2026-11-22 at 28 -> 29: migration-merge-gate.yml (RA-8529).
  // Read-only: checkout and setup-node only, both SHA-pinned, no secrets, no
  // install, no migrate. findReleaseBootstrapViolations returned 0 over all 29.
  // Prior review 2026-11-06 at 27 -> 28: migration-ledger-parity.yml (RA-7939).
  // Read-only: checkout and setup-node only, both SHA-pinned, no secrets, no
  // install, no migrate. findReleaseBootstrapViolations returned 0 over all 28.
  // Prior review 2026-11-02 at 26 -> 27: check-visuals.yml (PR 2483).
  // Prior reviews 2026-09-21 at 25 -> 26 (RA-7466) and 24 -> 25 (RA-7597);
  // 2026-09-06 at 20 -> 24.
  assert.equal(workflowPopulation.length, 38);
  assert.deepEqual(findReleaseBootstrapViolations(process.cwd()), []);
});

test("rejects an abbreviated action commit", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ uses: "actions/checkout@3d3c42e" }),
  );
  assert.match(violations.join("\n"), /immutable commit SHA/);
});

test("rejects an unapproved action even with a 40-character ref", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ uses: `attacker/action@${"0".repeat(40)}` }),
  );
  assert.match(violations.join("\n"), /not on the approved repository list/);
});

test("rejects a mutable service image tag", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ serviceImage: "pgvector/pgvector:pg16" }),
  );
  assert.match(violations.join("\n"), /service image must use an immutable sha256 digest/);
});

test("accepts only canonical lowercase service image digests", () => {
  assert.deepEqual(
    findReleaseBootstrapViolations(
      fixture({ serviceImage: `pgvector/pgvector@sha256:${"a".repeat(64)}` }),
    ),
    [],
  );
  for (const serviceImage of [
    `pgvector/pgvector@SHA256:${"a".repeat(64)}`,
    `pgvector/pgvector@sha256:${"A".repeat(64)}`,
  ]) {
    assert.match(
      findReleaseBootstrapViolations(fixture({ serviceImage })).join("\n"),
      /service image must use an immutable sha256 digest/,
    );
  }
});

test("rejects pnpm hidden in runtime configuration", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ runtimeCommand: 'export const command = "pnpm dev";\n' }),
  );
  assert.match(violations.join("\n"), /pnpm runtime path or invocation/);
});

test("rejects a pnpm-specific node_modules path", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ runtimeCommand: 'export const plugin = "node_modules/.pnpm/example";\n' }),
  );
  assert.match(violations.join("\n"), /pnpm runtime path or invocation/);
});

test("rejects package-lock root dependency drift", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ manifestDependencies: { example: "^2.0.0" }, lockDependencies: { example: "^1.0.0" } }),
  );
  assert.match(violations.join("\n"), /must match package\.json/);
});

test("rejects duplicate package manifest keys", () => {
  const root = fixture();
  writeFileSync(
    join(root, "package.json"),
    '{"name":"fixture","dependencies":{},"overrides":{"safe":"1"},"overrides":{"safe":"2"},"scripts":{"postinstall":"prisma generate"}}',
  );
  assert.match(
    findReleaseBootstrapViolations(root).join("\n"),
    /duplicate or ambiguous keys/,
  );
});

test("rejects an npm direct-dependency override conflict", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ manifestDependencies: { example: "^2.0.0" }, overrides: { example: ">=2.1.0" } }),
  );
  assert.match(violations.join("\n"), /conflicts with direct dependency/);
});

test("rejects iOS Capacitor version drift from the npm lock", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ iosVersions: { lock: "8.5.0", manifest: "8.3.3", resolved: "8.3.3" } }),
  );
  assert.equal(violations.filter((entry) => /ios .*Capacitor|ios Package\.resolved/.test(entry)).length, 2);
});

test("rejects a missing iOS SwiftPM manifest and resolution", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({ iosVersions: { lock: "8.5.0", files: false } }),
  );
  assert.match(violations.join("\n"), /ios Package\.swift is required/);
  assert.match(violations.join("\n"), /ios Package\.resolved is required/);
});

test("rejects @capacitor\/ios drift from @capacitor\/core", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({
      iosVersions: {
        lock: "8.5.0",
        iosLock: "8.4.0",
        manifest: "8.5.0",
        resolved: "8.5.0",
      },
    }),
  );
  assert.match(violations.join("\n"), /@capacitor\/ios must match @capacitor\/core/);
});

test("rejects declared Capacitor packages omitted from resolved lock entries", () => {
  const violations = findReleaseBootstrapViolations(
    fixture({
      manifestDependencies: {
        "@capacitor/core": "8.5.0",
        "@capacitor/ios": "8.5.0",
      },
    }),
  );
  assert.match(violations.join("\n"), /must resolve node_modules\/@capacitor\/core/);
  assert.match(violations.join("\n"), /must resolve node_modules\/@capacitor\/ios/);
});

// RA-8362: every containment check must hold on Windows paths too. On Windows,
// node:path resolve() returns backslash paths, so a prefix check written as
// `${root}/` refused every local workflow reference there. These cases pin the
// helper against both path flavours, positive and negative.
test("path containment accepts descendants on POSIX and Windows paths", () => {
  assert.equal(isPathStrictlyInside("/repo", "/repo/.github/workflows/ci.yml", posix), true);
  assert.equal(isPathStrictlyInside("/repo", "/repo/..hidden", posix), true);
  const windowsRoot = "C:\\Users\\Phill\\RestoreAssist";
  assert.equal(
    isPathStrictlyInside(windowsRoot, win32.resolve(windowsRoot, "./.github/workflows/pilot-canary.yml"), win32),
    true,
  );
  assert.equal(isPathStrictlyInside(windowsRoot, "C:/Users/Phill/RestoreAssist/scripts/build.sh", win32), true);
  assert.equal(isPathStrictlyInside(windowsRoot, "c:\\users\\phill\\restoreassist\\scripts\\build.sh", win32), true);
  assert.equal(isPathStrictlyInside("\\\\server\\share\\repo", "\\\\server\\share\\repo\\scripts\\a.sh", win32), true);
});

test("path containment rejects the root itself, siblings, parents and other drives", () => {
  for (const [parent, child] of [
    ["/repo", "/repo"],
    ["/repo", "/repo-evil/x"],
    ["/repo", "/x"],
    ["/repo", "/"],
    ["/repo/scripts", "/repo/scripts-evil/build.sh"],
    ["/repo", posix.resolve("/repo/../escape")],
    ["/Repo", "/repo/x"],
  ]) {
    assert.equal(isPathStrictlyInside(parent, child, posix), false, `posix ${parent} vs ${child}`);
  }
  for (const [parent, child] of [
    ["C:\\repo", "C:\\repo"],
    ["C:\\repo", "c:\\REPO\\"],
    ["C:\\repo", "C:\\repo-evil\\x"],
    ["C:\\repo", "C:\\x"],
    ["C:\\repo", "D:\\repo\\x"],
    ["C:\\repo", win32.resolve("C:\\repo\\..\\escape")],
    ["C:\\repo\\scripts", "C:\\repo\\scripts-evil\\build.sh"],
    ["\\\\server\\share\\repo", "\\\\other\\share\\repo\\x"],
  ]) {
    assert.equal(isPathStrictlyInside(parent, child, win32), false, `win32 ${parent} vs ${child}`);
  }
});

test("the guard has no slash-only prefix containment checks left", () => {
  const source = readFileSync(new URL("../check-release-bootstrap.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /startsWith\(`\$\{[^}]*\}\/`\)/);
  assert.doesNotMatch(source, /\)\}\/`;/);
});

test("semantic workflow inspection rejects a sibling directory that shares the repository prefix", () => {
  const root = fixture();
  const sibling = `${root}-evil`;
  mkdirSync(join(sibling, "action"), { recursive: true });
  writeFileSync(join(sibling, "action", "action.yml"), "name: x\nruns: {using: node20, main: index.js}\n");
  writeFileSync(join(sibling, "action", "index.js"), "export {};\n");
  const workflowPath = join(root, ".github", "workflows", "ci.yml");
  const target = `./../${basename(root)}-evil/action`;
  writeFileSync(workflowPath, readFileSync(workflowPath, "utf8").replace(`actions/checkout@${PIN}`, target));
  assert.match(findReleaseBootstrapViolations(root).join("\n"), /local reference escapes the repository/);
});

// RA-8444: a provider target that exists but is a directory, or cannot be read,
// must be listed as a violation. It used to reach readFileSync, which threw, so
// the guard crashed and printed none of the violations it had already collected.
function withDirectoryTargets(options, directories) {
  const root = fixture(options);
  for (const directory of directories) mkdirSync(join(root, directory), { recursive: true });
  return root;
}

test("lists a directory named like a provider executable instead of crashing", () => {
  const direct = findReleaseBootstrapViolations(
    withDirectoryTargets({ providerBuild: "node scripts/tool.mjs" }, ["scripts/tool.mjs"]),
  ).join("\n");
  assert.match(direct, /invokes a provider executable that is not a readable regular file: scripts\/tool\.mjs/);
  assert.match(direct, /not an exact approved provider command/, "violations collected before the bad target are still listed");

  const imported = findReleaseBootstrapViolations(
    withDirectoryTargets(
      {
        providerBuild: "node scripts/tool.mjs",
        shellFiles: { "scripts/tool.mjs": "import './helper';\n" },
      },
      ["scripts/helper.sh"],
    ),
  ).join("\n");
  assert.match(imported, /invokes a provider executable that is not a readable regular file: scripts\/helper\.sh/);
});

test("lists a directory named like a provider shell file instead of crashing", () => {
  const violations = findReleaseBootstrapViolations(
    withDirectoryTargets({ providerRun: "sh scripts/run.sh" }, ["scripts/run.sh"]),
  ).join("\n");
  assert.match(violations, /invokes a provider shell file that is not a readable regular file: scripts\/run\.sh/);
  assert.match(violations, /not an exact approved provider command/);
});

test("lists a directory named like a sourced provider shell file instead of crashing", () => {
  const violations = findReleaseBootstrapViolations(
    withDirectoryTargets(
      {
        providerRun: "bash scripts/start.sh",
        shellFiles: { "scripts/start.sh": "#!/bin/sh\n. scripts/lib.sh\nnpx prisma migrate deploy\n" },
      },
      ["scripts/lib.sh"],
    ),
  ).join("\n");
  assert.match(violations, /sources a provider shell file that is not a readable regular file: scripts\/lib\.sh/);
  // The guard carries on past the bad target and still inspects the rest of the file.
  assert.match(violations, /scripts\/start\.sh.*automatic production migration command/);
});

test("lists an unreadable provider shell file instead of crashing", (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("chmod 000 cannot make a file unreadable on Windows or for root");
    return;
  }
  const root = fixture({ providerRun: "sh scripts/run.sh", shellFiles: { "scripts/run.sh": "#!/bin/sh\necho ok\n" } });
  chmodSync(join(root, "scripts", "run.sh"), 0o000);
  try {
    assert.match(
      findReleaseBootstrapViolations(root).join("\n"),
      /invokes a provider shell file that is not a readable regular file: scripts\/run\.sh/,
    );
  } finally {
    chmodSync(join(root, "scripts", "run.sh"), 0o644);
  }
});
