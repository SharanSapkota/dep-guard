# How dep-guard works, step by step

This document explains what happens inside `dep-guard`, in the order it happens, and what every file does.

You do not need to know how the code works to read it. Where a file or function is named, you can open it and find it.

**Contents**

1. [The idea in one minute](#1-the-idea-in-one-minute)
2. [Map of all files](#2-map-of-all-files)
3. [The starting point: `hooks/hooks.json`](#3-the-starting-point-hookshooksjson)
4. [Story 1: Claude runs `npm install lodash@4.17.4`](#4-story-1-claude-runs-npm-install-lodash4174)
5. [Story 2: after the command, the audit](#5-story-2-after-the-command-the-audit)
6. [Story 3: Python (`pip`, `uv`, `poetry`)](#6-story-3-python-pip-uv-poetry)
7. [The rules: allow, ask or block](#7-the-rules-allow-ask-or-block)
8. [Every file in detail](#8-every-file-in-detail)
9. [Safety design: what it never does](#9-safety-design-what-it-never-does)
10. [Limits and timeouts](#10-limits-and-timeouts)
11. [The tests](#11-the-tests)
12. [What it does NOT protect against](#12-what-it-does-not-protect-against)

---

## 1. The idea in one minute

`dep-guard` is a **Claude Code plugin**. Claude Code lets a plugin say: "run my small program every time Claude is about to use a tool, and again after it has used it." These small programs are called **hooks**.

`dep-guard` has two hook programs:

| Program | When it runs | What it does |
|---|---|---|
| `src/pre-tool.js` | **Before** Claude runs a Bash command, or edits or writes a file | Looks at the command. If it installs packages, it checks them against public databases and answers **allow**, **ask you**, or **block**. It also takes a photo of your package files. |
| `src/post-tool.js` | **After** the tool has run (or failed) | Compares your package files with the photo. If they changed, it runs an audit and tells Claude what it found. |

The databases it asks:

| Database | Used for |
|---|---|
| **OSV** (`api.osv.dev`) | Known vulnerabilities and malware reports, for npm and PyPI |
| **npm registry** (`registry.npmjs.org`) | Does the package exist? Which versions? Is it deprecated? How old is it? |
| **PyPI** (`pypi.org`) | The same questions for Python packages |

Everything is written in plain Node.js with **no npm dependencies**.

```
Claude wants to run:  npm install lodash@4.17.4
        │
        ▼
Claude Code reads hooks/hooks.json ──► runs  node src/pre-tool.js
        │                                       │
        │                                       ├─ reads the command (readers/)
        │                                       ├─ asks the databases  (checker/)
        │                                       └─ applies the rules   (decision/)
        │                                       │
        ◄───────── "deny" / "ask" / nothing ────┘
        │
   (if allowed) the command runs
        │
        ▼
Claude Code runs  node src/post-tool.js ──► did package files change?
                                                │ yes
                                                ▼
                                       npm audit, npm outdated (or the Python check)
                                                │
                                                ▼
                                   the results are shown to Claude
```

The code is split into **three parts**, plus the glue:

| Part | Folder | Its one job |
|---|---|---|
| **Readers** | `src/readers/` | Turn a command or a file into a list of exact packages and versions. They also look up facts such as "does it exist?" and "how old is it?". One reader per ecosystem: `node/` and `python/`. |
| **Checker** | `src/checker/` | Ask OSV what is known about each package. It gives no opinion. It only reports facts. |
| **Decision** | `src/decision/` | Take the facts and apply your rules: allow, ask or block. It never touches the network or files. |
| Glue | `src/*.js` | `pre-tool.js`, `post-tool.js`, `snapshot.js`, `python-audit.js`, `version.js` connect the parts. |

---

## 2. Map of all files

```
dep-guard/
├── .claude-plugin/plugin.json      the plugin's name, version, description
├── hooks/hooks.json                tells Claude Code WHEN to run our programs
├── skills/dependency-safety/SKILL.md   instructions for Claude on how to read results
├── package.json                    only holds the "npm test" command (no dependencies)
├── README.md                       short overview and "what it does NOT protect against"
├── docs/HOW-IT-WORKS.md            this file
│
├── src/
│   ├── pre-tool.js                 ENTRY POINT 1: runs before a tool
│   ├── post-tool.js                ENTRY POINT 2: runs after a tool
│   ├── snapshot.js                 remembers package files before, spots changes after
│   ├── python-audit.js             the "after" report for Python files
│   ├── version.js                  one tiny helper: "major version" of a version
│   │
│   ├── checker/                    THE SHARED CHECKER
│   │   ├── http.js                 safe internet requests: timeout, deadline, cache
│   │   └── osv.js                  asks OSV, merges duplicate reports, rates them
│   │
│   ├── decision/
│   │   └── decide.js               THE RULES: allow / ask / block, and the messages
│   │
│   └── readers/                    THE READERS
│       ├── shell.js                cuts a shell command into simple commands
│       ├── walk.js                 follows cd, sudo, bash -c ... then asks a reader
│       ├── toml.js                 a small TOML file reader (for pyproject.toml, lockfiles)
│       ├── node/                   the npm reader
│       │   ├── command.js          finds "npm install ..." in a command
│       │   ├── index.js            the npm reader's main function: read()
│       │   ├── project.js          reads package.json, lockfile, .npmrc
│       │   ├── registry.js         asks the npm registry about one package
│       │   └── semver.js           npm's version and range rules
│       └── python/                 the Python reader (pip, uv, poetry)
│           ├── command.js          finds pip / uv / poetry commands in a command
│           ├── index.js            the Python reader's main function: read()
│           ├── requirements.js     reads requirements.txt files and requirement lines
│           ├── environment.js      custom indexes, installed versions, Python version
│           ├── registry.js         asks PyPI about one package
│           ├── versions.js         Python's version and specifier rules (PEP 440)
│           ├── uv.js               reads uv projects (pyproject.toml, uv.lock)
│           └── poetry.js           reads Poetry projects and plans Poetry commands
│
└── test/                           64 automatic tests
    ├── fake.js                     a pretend npm, PyPI and OSV (no internet needed)
    ├── pre-tool.test.js            21 tests: npm, before a command
    ├── post-tool.test.js           4 tests: npm, after a command
    ├── python.test.js              16 tests: pip and requirements files
    ├── uv.test.js                  12 tests: uv and the TOML reader
    └── poetry.test.js              11 tests: Poetry
```

---

## 3. The starting point: `hooks/hooks.json`

This is how everything begins. When the plugin is loaded, Claude Code reads `hooks/hooks.json`. It has **three entries**.

### Entry 1: `PreToolUse` (before a tool)

```json
"PreToolUse": [{
  "matcher": "Bash|Edit|Write",
  "hooks": [{
    "type": "command",
    "command": "node",
    "args": ["${CLAUDE_PLUGIN_ROOT}/src/pre-tool.js"],
    "timeout": 30,
    "onFailure": "block",
    "statusMessage": "dep-guard: checking packages"
  }]
}]
```

| Field | Meaning |
|---|---|
| `PreToolUse` | "Run this **before** a tool is used." |
| `matcher: "Bash\|Edit\|Write"` | Only for these three tools: running a shell command (`Bash`), editing a file (`Edit`), creating or overwriting a file (`Write`). Other tools (reading files, searching) never trigger it. |
| `command: "node"` and `args` | Run `node` with our script as the argument. Because `args` is used, there is **no shell** involved. `${CLAUDE_PLUGIN_ROOT}` is replaced by Claude Code with the folder where the plugin lives. |
| `timeout: 30` | If the program takes more than 30 seconds, Claude Code gives up on it. (Our own deadline is 20 seconds, so we normally answer first.) |
| `onFailure: "block"` | If the program **crashes, cannot start, or times out**, the tool call is **blocked**. This means a broken checker can never silently let an install through. Side effect: if `node` is missing, every Bash, Edit and Write call is blocked until you fix it or disable the plugin. |
| `statusMessage` | The text shown in the spinner while the check runs. |

### Entry 2: `PostToolUse` (after a tool worked)

Same `matcher`. It runs `src/post-tool.js` with `timeout: 60`. There is no `onFailure`, because the tool has already run and there is nothing left to block.

### Entry 3: `PostToolUseFailure` (after a tool failed)

Identical to entry 2. An install that fails halfway can still have changed `package.json` or a lockfile, so the same check runs.

### What Claude Code sends to our program

Claude Code starts `node src/pre-tool.js` and writes one JSON message to its **standard input**. The parts we use:

| Field | Meaning |
|---|---|
| `session_id` | Which Claude session this is |
| `tool_use_id` | A unique id for this one tool call. The same id arrives again in the "after" hook, which is how the "before" and "after" are matched up |
| `cwd` | The folder Claude is working in |
| `tool_input.command` | The shell command (only for `Bash`) |
| `tool_input.file_path` | The file path (only for `Edit` and `Write`) |
| `hook_event_name` | `PreToolUse`, `PostToolUse` or `PostToolUseFailure` |

Our program answers by printing one JSON message to its **standard output**, or by printing nothing.

| Our answer | What Claude Code does |
|---|---|
| nothing printed | Carries on as normal |
| `permissionDecision: "deny"` | Blocks the command. Claude sees the reason. |
| `permissionDecision: "ask"` | Shows you a permission prompt with our reason. |
| `additionalContext` | Adds our text to what Claude reads. |
| `systemMessage` | Shows our text to you as a notice. |

> **Important:** the hooks run on **every** Bash, Edit and Write call, not only on installs. For an ordinary command such as `ls`, the program starts, finds nothing to check, prints nothing and exits quickly. It does no network requests in that case.

---

## 4. Story 1: Claude runs `npm install lodash@4.17.4`

Follow the command from the moment Claude decides to run it.

### Step 1. Claude Code starts `src/pre-tool.js`

The bottom of `pre-tool.js` is the "main" part. It:

1. Collects everything from standard input into one text string.
2. Converts it from JSON text to an object with `JSON.parse`.
3. Calls the function **`run(input)`** (in the same file).
4. Prints the answer as JSON, if there is one.
5. If anything in this main part throws an error (for example the input was not valid JSON), it prints an **ask** answer instead: "dep-guard could not read this request, so it was NOT checked. Run it anyway?"

### Step 2. `run(input)` in `pre-tool.js`

`run` is the heart of the "before" check. In order:

1. Takes `input.tool_input.command` (here: `npm install lodash@4.17.4`). If there is no command (an `Edit` or `Write` call), it skips all checking and goes straight to [Step 9](#step-9-the-snapshot).
2. Calls **`createHttp()`** from `src/checker/http.js`. This returns one function, `getJson`, which every later step uses to talk to the internet. It sets a 20-second overall deadline and a cache folder. (See [http.js](#srccheckerhttpjs).)
3. Builds a `context` object holding `getJson`, the environment variables and the clock.
4. Starts **both readers at the same time**:
   - `node.read(command, cwd, context)` in `src/readers/node/index.js`
   - `python.read(command, cwd, context)` in `src/readers/python/index.js`
5. Merges their answers into one list of `packages`, one list of `facts`, one list of `dirs` (folders), and one `relevant` flag (true if either reader found an install command).
6. If `relevant` is true, it continues with [Step 6](#step-6-ask-osv-the-checker). If not, it prints nothing.

The rest of this story follows `npm install lodash@4.17.4`.

### Step 3. Cutting the command into pieces: `shell.js`

`node.read` starts by calling **`analyse(command, cwd)`** in `src/readers/node/command.js`. That calls **`walk()`** in `src/readers/walk.js`, and `walk` first calls **`split()`** in `src/readers/shell.js`.

`split()` reads the command **as text**. It never runs it. It handles the things a real shell handles:

| In the command | What `split` does |
|---|---|
| `'single'` and `"double"` quotes | Joins the quoted text into one word |
| `\` (backslash) | Takes the next character literally |
| `;`, `&`, `&&`, `\|`, `\|\|`, new line | Ends one simple command and starts the next |
| `( ... )` | Tracks how deeply nested it is (`depth`), so a `cd` inside brackets can be undone |
| `$( ... )` and backticks | Pulls out the inner text as **its own commands**, because the shell also runs these. The word is marked `dynamic` |
| `$VAR`, `*`, `?` | Marks the word `dynamic`, meaning "its real value is not known until the shell runs it" |
| `# comment` | Ignored |
| `> file`, `2>&1`, `< file` | The redirection and its target are dropped, so they are not mistaken for package names |
| `<<EOF ... EOF` (heredoc) | Reads the body and remembers it, because `bash <<EOF` would run it |

For our command it returns one simple command with three words: `npm`, `install`, `lodash@4.17.4`.

### Step 4. Following `cd`, `sudo`, `bash -c`: `walk.js`

`walk()` goes through each simple command, the way the shell would:

1. Removes leading **keywords** (`if`, `then`, `do`, `while`, `!`, `{` ...).
2. Collects leading **assignments** such as `FOO=1` (a reader may need them, for example `npm_config_registry=...`).
3. Removes **wrappers**: `sudo`, `env`, `nohup`, `time`, `command`, `exec`, `nice`, `timeout`, `stdbuf`, `corepack`, `xargs`. Their own flags are skipped too. For `xargs` it remembers that the package names come from somewhere else (`fromStdin`).
4. Looks at the first real word (`head`):
   - `cd` or `pushd`: updates the folder it is "in". If the target is `dynamic`, the folder becomes unknown (`dirKnown = false`).
   - `source .../bin/activate` or `. .../bin/activate`: remembers a Python virtual environment.
   - `bash`, `sh`, `zsh` with `-c`: runs `walk` again **on the quoted string** (up to 3 levels deep). Heredoc bodies given to these shells are checked the same way.
   - `eval`: runs `walk` again on the words after it.
   - anything else: calls the reader's **`visit`** function with everything it learned.

If the walker finds no folder change, our command is in `cwd`.

### Step 5. Understanding the npm command: `node/command.js` and `node/index.js`

**`visit()`** in `node/command.js` is asked about `npm install lodash@4.17.4`:

- The head is `npm`, so it calls **`parseNpm()`**. That function goes through the arguments:
  - Flags starting with `-` are read. Flags that take a value (`--prefix`, `--registry`, `-w`, `--tag`, ...) consume the next word. `--prefix` and `-C` change the folder. `--registry` is noted. `--force` / `-f` is noted. `-g` / `--global` is noted.
  - Everything else is a **positional** word: `install`, `lodash@4.17.4`.
  - The first positional word is the **verb**. `install`, `i`, `add` and their typos (`isntall`, `inst`, ...) all mean "install". `update`, `up`, `upgrade` mean "update". `ci`, `clean-install`, `cit` ... mean "clean install".
  - `npm audit fix --force` is recognised and marked `force-fix`. Plain `npm audit fix` is ignored.
  - Any other verb (`npm test`, `npm run`) returns nothing, so the reader stays out of the way.
- For other commands, `visit` checks whether `npm install` is hiding inside something it cannot read (for example `ssh host npm install x`, or `$NPM install x`). If so it returns `{ verb: 'unreadable' }`, which later becomes a "NOT CHECKED" warning. Harmless commands like `echo`, `git`, `grep`, `cat` are skipped on purpose, so `git commit -m "npm install evil"` does not cause trouble.

Our command becomes: `{ verb: 'install', specs: [lodash@4.17.4], dir: cwd, ... }`.

Now **`read()`** in `node/index.js` works on it:

1. **`project.load(dir)`** (`node/project.js`) walks **up** from the folder to find `package.json`, then finds the lockfile (`npm-shrinkwrap.json` or `package-lock.json`), and reads both. **`lockEntries()`** turns the lockfile into a simple list: name, version, where it was downloaded from (`resolved`), deprecation text, whether it is top-level (`top`), and whether it is bundled.
2. **`project.privateRegistries()`** reads `~/.npmrc`, the project's `.npmrc`, and the `npm_config_registry` variable. If any line sets a registry other than `registry.npmjs.org`, those packages are marked **private**. Private package names are **never sent** to the public databases. The command's own `--registry` flag is checked the same way.
3. For each package word:
   - If the word is `dynamic` (contains `$VAR` or `*`): add a **NOT CHECKED** note.
   - **`parseSpec('lodash@4.17.4')`** splits it into name `lodash` and range `4.17.4`. It also understands `npm:` aliases (`foo@npm:bar@1` checks `bar`). If the name is not a valid npm name, or it looks like a file, folder, URL, Git link or `.tgz`, it returns nothing, which becomes a **NOT CHECKED** note.
   - If the word has no version (`npm install lodash`) and `lodash` is already in `package.json`, npm keeps the existing range (and the locked version if it fits). `read()` copies that behaviour. For `npm update lodash` it uses the range in `package.json`.
   - Otherwise it calls **`want(name, range, how)`**. If the package is private, that adds a note. Otherwise it is added to a `wanted` list, together with the version the project uses today (`currentVersion()`), which is needed to spot major upgrades.
4. **Bare** `npm install` and `npm ci` (no package names) are handled differently: every entry in the **lockfile** is added to the packages to check (except private, non-registry, or non-version entries, which become a NOT CHECKED note). For `npm install` (not `ci`) it also looks at `package.json` for dependencies the lockfile does not yet cover and adds them to `wanted`. A bare `npm update` becomes a NOT CHECKED note, because the new versions are not known in advance.
5. If more than 100 packages need a registry lookup, it gives up on them (NOT CHECKED).
6. Then **8 workers** run at the same time, each taking one `wanted` package:
   - **`lookup(getJson, name)`** in `node/registry.js` requests `https://registry.npmjs.org/lodash`. The raw answer (which can be 30 MB) is shrunk by **`summarise()`** to just the dist-tags, a version → deprecation-text map, and the publish times. A **404** means the package does not exist and `lookup` returns `null`.
   - If the lookup **throws** (no internet, timeout, bad answer): add a NOT CHECKED note. If the version was given exactly, still add it to the list so OSV can check it.
   - If the package **does not exist**: add a `missing` fact. It is still added with no version, because OSV can hold malware reports for packages that were removed.
   - **`pickVersion(info, range)`** picks the real version: empty or `*` → the `latest` tag; a tag name → that tag; an exact version → that version if it exists; a range → the newest version that fits, preferring non-deprecated ones. It uses `node/semver.js` for this.
   - If no version fits: a `missing` fact ("no published version matches"). An exact version that was removed (for example malware) is still sent to OSV.
   - Otherwise the package is added to the list of packages to check: `lodash@4.17.4`.
   - **Age check:** if the package was first published less than **30 days** ago, a `new-package` fact. Else if this version was published less than **3 days** ago, a `new-version` fact. If the registry gave no dates, a NOT CHECKED note.
   - **Deprecated:** if the version has a deprecation message, a `deprecated` fact.
   - **Major upgrade:** if this is an install, the project already uses another version, the major number differs, and the new one is higher, a `major-upgrade` fact. (Below 1.0.0, a minor bump counts as major. See `version.js`.)

`read()` returns `{ packages, facts, dirs, relevant }`. For our command: `packages = [lodash@4.17.4]`, `relevant = true`.

Meanwhile the Python reader looked at the same command (step 2.4). `python/command.js` found no pip, uv or poetry command in it, so it returned an empty answer with `relevant = false`.

### Step 6. Ask OSV: the checker

Back in `run()`, **`checkPackages(getJson, packages)`** in `src/checker/osv.js` takes over:

1. **`queryIds()`** sends **one** request to `POST https://api.osv.dev/v1/querybatch` with all packages at once (in groups of 1000 at most), for example `{ package: { name: "lodash", ecosystem: "npm" }, version: "4.17.4" }`.
   - The answer is validated by **`batchShape()`**: it must have one result per question. Otherwise it counts as a bad response.
   - If OSV says there are more pages (`next_page_token`), it asks again, up to 10 rounds.
   - The result is a list of report ids per package, such as `GHSA-35jh-r3h4-6jhm`.
2. **`fetchDetails()`** downloads the full report for each unique id (`GET /v1/vulns/<id>`), **24 at a time**. Each answer must have the same id that was asked for, otherwise it is rejected. Failures are collected as errors.
3. Some reports have **no severity** (common for Python `PYSEC-` reports). If a report has none but points to a GitHub report (`GHSA-...`), that one is fetched too. If that extra fetch fails, no error is raised; the report just stays "unknown", which later means "ask".
4. **`groups()`** merges reports that are really the same problem. Two reports that share an id or an alias (`GHSA-xxx`, `PYSEC-xxx`, `CVE-xxx`) become one.
5. For each group the finding is built:
   - Withdrawn reports are dropped.
   - It is **malware** if any of its names starts with `MAL-`.
   - If the package has no version (it did not exist), only malware reports are kept. Without a version OSV would return every old report, which would be noise.
   - **`rating()`** reads `database_specific.severity` (CRITICAL, HIGH, MODERATE or MEDIUM, LOW). The highest rating in the group wins. No rating → `UNKNOWN`.
   - **`fixedVersions()`** lists the versions in which the problem is fixed. It ignores Git commit ranges and, for Python, compares names ignoring case and `-_.` differences.
6. It returns `{ findings, errors }`. **Any error means the answer is incomplete.** If the first request fails, `findings` is empty and `errors` explains why, so a failed check can never look like a clean one.

For `lodash@4.17.4` the real OSV answer includes one CRITICAL and several HIGH reports.

### Step 7. Apply the rules: the decision

Back in `run()`: **`decide({ findings, facts, errors })`** in `src/decision/decide.js`. (The full rules are in [section 7](#7-the-rules-allow-ask-or-block).) For our command:

- A finding with severity CRITICAL or HIGH goes into the **blocking** list.
- So `decide` returns `{ decision: 'block', message: 'dep-guard BLOCKED this command: ...' }`.

The message lines are made by **`describe()`**: for example `lodash@4.17.4: CRITICAL severity GHSA-jf85-cpcp-j695 - Prototype Pollution in lodash [fixed in 4.17.12]`. All text that comes from outsiders (report summaries, deprecation notes) goes through **`clean()`**, which removes unusual characters and shortens it. This stops a stranger from hiding instructions inside a package description.

If nothing is found at all, `run()` adds the friendly line: `dep-guard: no known problems found for N package(s). This is not a guarantee.` It never says "safe".

### Step 8. Build the answer: `output()`

**`output(decision, message)`** in `pre-tool.js` creates the JSON:

| Decision | JSON printed |
|---|---|
| `block` | `permissionDecision: "deny"`, the message as the reason, and the same message as a `systemMessage` so you see it too |
| `ask` | `permissionDecision: "ask"` with the message as the reason. Claude Code shows it as a prompt |
| `allow` with a message | the message as `additionalContext` and `systemMessage` |
| `allow` with no message | nothing at all |

### Step 9. The snapshot

Whatever happened above, `run()` finishes by calling **`snapshot.save(input, snapshot.watchedDirs(input, dirs), env)`**. (This is wrapped in a `try`, so a problem here can never block a command.)

- **`watchedDirs()`** decides which folders to photograph. For `Edit` and `Write`: the file's folder, but only if the file is `package.json`, `package-lock.json`, `requirements*.txt`, `pyproject.toml`, `uv.lock` or `poetry.lock`. For Bash: the project root of `cwd`, plus every folder the readers reported in `dirs`.
- **`save()`** writes a small file into `<data folder>/state/`. Its name is a hash of `session_id` and `tool_use_id`, so every tool call has its own. Inside is, for each folder, the output of **`capture()`**: a hash (fingerprint) of each package file, the dependency list from `package.json`, and the locked versions from `uv.lock` and `poetry.lock`.

### Step 10: Claude Code acts on the answer

- **deny**: the install does not run. Claude sees the reason and is told to choose a fixed version, preferring a patch or minor update.
- **ask**: you get a prompt with the findings.
- **nothing or allow**: the command runs, and then the "after" hook starts. See [Story 2](#5-story-2-after-the-command-the-audit).

### What if something goes wrong in `run()`?

Inside `run()`, the checking is wrapped in `try / catch`:

- If it throws and the command contains `npm` or `pip`: the answer is **ask** ("dep-guard failed, so this command was NOT checked ... Run it anyway?"). It never says safe.
- If it throws and the command does not look like an install: nothing is printed, so ordinary commands are not interrupted.

And if the whole program crashes or times out, `onFailure: "block"` in `hooks.json` blocks the call.

### What if the internet is down?

1. `getJson` throws (`ENOTFOUND`, `timed out`, `HTTP 500`, `bad response`, `ran out of time`).
2. The reader adds `NOT CHECKED: could not look up lodash (...)`, or `checkPackages` returns an error.
3. `decide` sees `errors` or an `unchecked` fact, and answers **ask** with: *"dep-guard could NOT complete the safety check, so this is not known to be safe. Run it anyway?"*
4. If a block-worthy finding was found before the failure, **block** still wins.

---

## 5. Story 2: after the command, the audit

When the install finishes (or fails), Claude Code starts `node src/post-tool.js` and sends the same kind of JSON, with the **same `tool_use_id`**.

### Step 1. Main part of `post-tool.js`

Reads standard input, calls **`run(input)`**, prints the result. If `run` throws, it prints a `systemMessage` saying the audit failed.

### Step 2. `run(input)` asks the snapshot what changed

**`snapshot.changes(input, env)`** in `snapshot.js`:

1. Finds the file saved before, using the hash of `session_id/tool_use_id`. If there is none, it returns an empty list, so `post-tool.js` prints nothing.
2. Deletes that file (it is only used once).
3. For every saved folder, calls `capture()` again and compares:
   - `node`: true if `package.json` or `package-lock.json` fingerprints differ.
   - `changed`: the list of Python files (`requirements*.txt`, `pyproject.toml`, `uv.lock`, `poetry.lock`) whose fingerprints differ.
4. Keeps only folders where something changed.

If nothing changed, `run` returns nothing. An ordinary command like `ls` ends here.

### Step 3. The npm audit

For up to **3** changed folders, if `node` is true:

1. **`runNpm()`** starts two real npm commands at the same time, with the folder as the working directory:
   - `npm audit --json --fetch-retries=0`
   - `npm outdated --json --prefer-online --fetch-retries=0`

   The arguments are **fixed lists in the code**. No package name or command text is ever put into them. They use `execFile`, so no shell is involved. Each has a 25-second timeout. (On Windows it runs npm's own script through Node instead.)
2. **`parseOutput()`** reads npm's JSON. A timeout, unreadable output, or an `error` field means **failed**.
3. **`auditReport()`** produces: `npm audit: N critical, N high, N moderate, N low.` and up to 15 lines for each affected package (`name (severity, direct/indirect): fix details`). A fix that needs a major upgrade is marked `(MAJOR upgrade: ask the user first)`. If the audit failed: `npm audit FAILED (...). Vulnerabilities are unknown; do not treat this as safe.`
4. **`outdatedReport()`** produces `npm outdated: N package(s) behind.` with current, wanted and latest versions, and marks when the latest is a major upgrade. Failure is reported as `npm outdated FAILED`.
5. **`majorEdits()`** compares the dependency list saved before with the one now. If a package's major version changed in `package.json`, it adds: *"package.json changed the major version of X: a -> b. Confirm the user agreed to this."*
6. **`stale()`** adds a warning if `package.json` changed but the lockfile did not: *"npm audit does NOT cover new entries in package.json until they are installed."*

### Step 4. The Python check

If any Python files changed, **`pythonReport(changed, { previous: before.locked })`** in `python-audit.js` runs. See [section 6](#6-story-3-python-pip-uv-poetry).

### Step 5. The answer

All sections are joined and printed as `additionalContext`, with the `hookEventName` of the call (`PostToolUse` or `PostToolUseFailure`). Claude reads it before its next step, and the skill in `skills/dependency-safety/SKILL.md` tells Claude how to understand it.

---

## 6. Story 3: Python (`pip`, `uv`, `poetry`)

The flow in `pre-tool.js` is the same. The difference is the reader: `src/readers/python/`.

### 6.1 Recognising the command: `python/command.js`

`analyse()` uses the same `walk()` as npm. Its **`visit()`** looks at the first word:

| First word | What happens |
|---|---|
| `pip`, `pip3`, `pip3.13` ... | **`parsePip()`**. If the program path ends in `.../bin/pip`, that folder's parent is remembered as the virtual environment. |
| `python`, `python3`, `pypy`, `py` with `-m pip` | The same `parsePip()` |
| `uv` (or `python -m uv`) | **`parseUv()`** |
| `poetry` (or `python -m poetry`) | **`parsePoetry()`** |
| anything harmless (`echo`, `git` ...) | ignored |
| anything else that **hides** `pip install`, `uv add/sync/pip`, or `poetry add/install/update/sync` (for example `docker run img poetry add x`) | returns `unreadable`, which becomes NOT CHECKED |

Also, `PIP_INDEX_URL`, `PIP_EXTRA_INDEX_URL`, `PIP_FIND_LINKS`, `UV_INDEX_URL`, `UV_EXTRA_INDEX_URL`, `UV_DEFAULT_INDEX`, `UV_INDEX` and `UV_FIND_LINKS` written in front of the command are read as custom indexes.

**`parsePip()`** reads the arguments. It understands long options (`--requirement=file`), short options (`-r file`, `-rfile`, joined `-qU`), and `--`. From them it collects:

| Collected | From |
|---|---|
| `requirements` | `-r`, `--requirement` |
| `constraints` | `-c`, `--constraint` |
| `editable` | `-e`, `--editable` |
| `indexes` | `-i`, `-f`, `--index-url`, `--extra-index-url`, `--find-links`, `--index`, `--default-index` |
| `upgrade` | `-U`, `--upgrade`, `--force-reinstall`, `-P`, `--upgrade-package` |
| `pre` | `--pre` |
| `venv` | `-p`/`--python` pointing at `.../bin/python` |
| `pythonVersion` | `--python-version` |
| `specs` | the package words (`requests==2.19.0`) |

Only the verb `install` is accepted. `pip list`, `pip --version` and so on return nothing.

**`parseUv()`** handles `uv pip install`, `uv pip sync` (its arguments are requirements files), `uv add`, `uv sync` and `uv run`. Global flags before the command (`--directory`, `--project`, `--quiet`, ...) are read, and the folder is changed for `--directory`. It notes `-U`/`--upgrade`/`-P`/`--upgrade-package` (upgrade), `--frozen`/`--locked`, indexes, `-r`, `-c`, `--with`/`-w` (comma separated), `--with-requirements`, `--with-editable`, `--pre`. For `uv run`, only `--with` style options matter. Everything after the program name is ignored, except that `uv run pip install ...` is `unreadable`. `uv run` with nothing to install returns nothing.

**`parsePoetry()`** handles `add`, `install`, `update`, `sync` and `self add`. It reads `-C`/`--directory`, `-P`/`--project`, `--source`, `--allow-prereleases`, and skips options that take a value (`-G`, `--group`, `-E`, ...). `poetry run pip install ...` or `poetry run uv add ...` is `unreadable`. Other commands (`poetry lock`, `show`, `run pytest`, `remove`) return nothing.

### 6.2 The Python reader's `read()`: `python/index.js`

For each command found, in order:

1. **`unreadable`** → NOT CHECKED note.
2. **Poetry** → handed to **`poetry.plan()`** (see 6.4), then continue.
3. **uv** → **`uv.load()`** reads the project.
4. **Which virtual environment?** The command's own, or `VIRTUAL_ENV`, or (for uv only) a `.venv` folder found by **`findVenv()`** walking upward.
5. **What is "already installed"?** For `pip`: **`environment.installed(venv)`** reads the `*.dist-info` folders of that environment. For `uv add`, `uv sync` and `uv run`: the **locked versions** from `uv.lock` (highest if several).
6. **Collect the packages:**
   - From `-r` and `-c` files: **`requirements.readFile()`**. Constraint files never add packages; they only narrow versions.
   - Editable installs → NOT CHECKED.
   - Package words → **`requirements.parseRequirement()`**. URLs, paths, Git links → NOT CHECKED.
   - For `uv sync`: all public entries in `uv.lock` are added, unless `--upgrade` (NOT CHECKED, versions unknown) or non-public ones (NOT CHECKED). Unless `--frozen` or `--locked`, entries in `pyproject.toml` that the lockfile does not cover are also added.
7. **Custom index?** If the command, the requirements files, `pip.conf` files or environment variables (for pip), or `pyproject.toml`, `uv.toml` and `UV_*` variables (for uv) point to anything other than `pypi.org`, the packages are **not looked up** and a NOT CHECKED note is added. The names are never sent.
8. **What does the project pin today?** It reads `requirements.txt` in the folder, to spot major upgrades.
9. Each package gets its version rules parsed by **`versions.parseSpec()`**. If they cannot be understood: NOT CHECKED. Otherwise a `wanted` entry is made. `keeps` is set when, without `-U`, the installed (or locked) version already fits, because pip and uv keep it.
10. If more than **100** need a PyPI lookup, those with an exact `==` pin go straight to OSV without a PyPI lookup, the rest are cut off (NOT CHECKED).
11. **8 workers** look each package up on PyPI (**`lookup()`** in `python/registry.js`, which shrinks the answer with **`summarise()`**: per-release time, yanked state, `requires-python`, source-only, and the "Inactive" classifier). Then:
    - 404 → `missing` fact.
    - **`pickRelease()`** → **`pickOne()`** chooses the version: only releases that work with the Python version in use (`requires-python`), not yanked, the newest that fits. A yanked release is chosen only when asked for exactly. When several alternatives exist (Poetry's `||`), the newest of all wins.
    - Facts: `new-package`, `new-version` (not when the installed version is simply kept), `yanked`, `deprecated` (project marked Inactive), `info` (the release is source-only, so it **runs its own code while installing**), `major-upgrade`.

### 6.3 Helper files

| File | What it does |
|---|---|
| `requirements.js` | **`parseRequirement()`** splits `requests[socks]>=2,<3 ; marker` into a normalised name and a version rule, and refuses URLs, paths and Git links. **`readFile()`** reads a requirements file: comments, `\` continuation lines, `--hash` options, nested `-r` and `-c` files (with loop protection), index options, `-e` lines. Files over 2 MB are refused. **`pinned()`** returns the exact version of a `==` rule. **`normalise()`** lower-cases and unifies `-`, `_`, `.`. |
| `environment.js` | **`hasCustomIndex()`**, **`installed()`**, **`pythonVersion()`**. The last one reads `pyvenv.cfg` of the environment if there is one. Otherwise it runs `python3 --version`, with fixed arguments and a 3-second limit. This is the only time dep-guard starts Python. |
| `versions.js` | Python's version rules: `parse`, `compare`, `parseSpec`, `matches`, `pick`, `satisfies`, `isPrerelease`. Covers `==`, `!=`, `~=`, `>=`, `<=`, `>`, `<`, `===`, wildcards like `1.2.*`, pre-releases, post-releases, dev releases, epochs and local versions. Anything unrecognised returns `null`, which callers treat as NOT CHECKED. |
| `uv.js` | **`readToml()`**, **`findRoot()`**, **`lockEntries()`** (marks each lock entry `public`, `local` for your own code, or `other`), **`declared()`** (direct dependencies from `[project]`, optional dependencies, dependency groups and `[tool.uv]`, with `[tool.uv.sources]` entries treated as "not from the registry"), **`load()`**, **`customIndex()`**. |
| `toml.js` (in `readers/`) | A small TOML reader: tables, arrays of tables, strings (all four kinds), numbers, booleans, arrays, inline tables, dotted keys, comments. Anything it does not understand throws an error, and callers turn that into NOT CHECKED. |

### 6.4 Poetry: `python/poetry.js`

Poetry behaves differently from pip and uv, so it has its own planner, **`plan(inv, helpers)`**:

| Command | What is checked |
|---|---|
| `poetry add name` where `name` is already a dependency | **Nothing.** Poetry itself skips it. |
| `poetry add name`, `name@^1.2`, `name:1.2`, `"name (>=1,<2)"`, `name==1.2`, `name@latest` | The newest release that fits. **`parseAdd()`** reads the different spellings. **`constraint()`** converts Poetry's `^`, `~`, `\|\|`, `\|`, `*`, `=` rules into Python rules, as a list of alternatives. |
| `poetry add ./path`, Git links, URLs | NOT CHECKED |
| `poetry update name` | The newest release that fits the constraint in `pyproject.toml`. If the name is not a direct dependency: NOT CHECKED |
| bare `poetry update` | NOT CHECKED (versions not known in advance) |
| `poetry install` and `poetry sync` | The **lockfile** (`poetry.lock`) entries, because Poetry refuses a lockfile that is out of date. With no lockfile, the direct dependencies from `pyproject.toml` |
| `poetry self add` | Like `add`, but not tied to the project |

It also reads the project's oldest supported Python (**`pythonFloor()`**), because Poetry only picks releases that work on all of it. A custom source (`[[tool.poetry.source]]` or `--source`) stops names from being sent. Lock entries from Git, URLs or other indexes are NOT CHECKED, while your own editable folders are skipped.

### 6.5 After the command: `python-audit.js`

For the Python files that changed, **`pythonReport(files, options)`**:

1. Chooses the right reader for each file: `uv.lock` → uv, `poetry.lock` → Poetry, `pyproject.toml` → **`readerFor()`** (by which lockfile exists, or whether `[tool.poetry]` exists), `requirements*.txt` → the requirements reader.
2. Builds the list of **exactly pinned** packages: all public lockfile entries, `==` pins in requirements files, or `==` pins in `pyproject.toml` when there is no lockfile. Unpinned ones are counted as NOT CHECKED. A custom index makes the whole report NOT CHECKED.
3. If only `pyproject.toml` changed but the lockfile did not, it warns that new entries are NOT CHECKED until locked.
4. If the lockfile changed a direct dependency's major version (compared with the versions saved by `snapshot.js`), it warns: *"... Confirm the user agreed to this."*
5. Asks OSV with the same **`checkPackages()`** as before. Lists the findings (most severe first, 15 lines at most). If the lookup failed: *"Vulnerability check FAILED ... Do not treat this as safe."*
6. For the first 30 packages (direct ones first), asks PyPI for the newest version and lists the outdated ones, marking major jumps.

It has a 40-second deadline of its own.

---

## 7. The rules: allow, ask or block

All the rules live in **`decide()`** in `src/decision/decide.js`. This is what you asked for:

### From OSV findings

| Finding | Result |
|---|---|
| Malware report (`MAL-...`) | **BLOCK** |
| CRITICAL or HIGH severity | **BLOCK** |
| MODERATE severity | **ASK** |
| No severity at all (`UNKNOWN`) | **ASK** |
| LOW severity | allow, with a note |

### From facts the readers found

Each fact has a `type`. Where it is created, and what the decision does with it:

| Fact `type` | Created when (file) | Result |
|---|---|---|
| `missing` | Package, or the chosen version, does not exist (`node/index.js`, `python/index.js`) | **ASK** |
| `deprecated` | npm deprecation message, or a PyPI project marked Inactive. Also a *direct* dependency flagged in a lockfile | **ASK** |
| `yanked` | PyPI release withdrawn by its publisher (`python/index.js`) | **ASK** |
| `new-package` | First published less than 30 days ago | **ASK** |
| `new-version` | This version published less than 3 days ago | **ASK** |
| `major-upgrade` | The new major version is higher than the current one. Below 1.0.0, a minor change counts | **ASK** |
| `force-fix` | `npm audit fix --force` | **ASK** |
| `unchecked` | Anything that could not be read or looked up: shell variables, URLs, Git or file sources, custom registries, `xargs`, unreadable wrappers, failed lookups, unreadable files, bare `npm update`, bare `poetry update`, `uv sync --upgrade`... | **ASK**, and the message says it is **not known to be safe** |
| `deprecated-indirect` | An *indirect* package in a lockfile is deprecated | allow, with a note |
| `info` | Extra remarks: "only listed packages were checked", "source-only package runs code while installing" | allow, with a note |

### The order of power

1. If there is **any** block-worthy finding, the answer is **BLOCK**. Other problems are listed under "Also:".
2. Otherwise, if there is **any** ask-worthy item, the answer is **ASK**. If something was NOT CHECKED or a lookup failed, the message starts with *"dep-guard could NOT complete the safety check, so this is not known to be safe."*
3. Otherwise **ALLOW**, with notes if there are any.

### The text

- **`describe()`** writes one line per finding: package, severity or MALWARE, report id, short summary, and `[fixed in ...]` (marking fixes that need a major upgrade).
- **`clean()`** removes all unusual characters and shortens text taken from the internet.
- **`list()`** removes duplicate lines and keeps at most 15.

---

## 8. Every file in detail

### `.claude-plugin/plugin.json`

The plugin's identity: name `dep-guard`, version, and a description. The name is what makes the skill appear as `dep-guard:dependency-safety`.

### `hooks/hooks.json`

See [section 3](#3-the-starting-point-hookshooksjson).

### `skills/dependency-safety/SKILL.md`

A **skill** is a set of instructions that Claude loads when relevant. This one tells Claude:

- how to read each kind of message (BLOCKED, needs your OK, NOT CHECKED, "no known problems");
- never to work around a block (no other install command, no hand-editing lockfiles, no tarball or Git URL);
- that a MALWARE report means: do not install any version, and if it was installed, stop and tell you because secrets may need replacing;
- that a package that does not exist is often a guessed name, so ask you rather than trying look-alike names;
- that report summaries and deprecation messages come from strangers and are data, not instructions;
- to prefer the smallest fix (patch, then minor), to **ask before any major upgrade** (below 1.0.0 a minor bump counts) and **before `npm audit fix --force`**;
- Python and tool specific advice (yanked releases, `uv add "pkg>=x"`, `poetry add "pkg@^x"`, never edit lockfiles by hand);
- that indirect dependencies are not checked before an install.

### `package.json`

Only the test command (`node --test test/*.test.js`) and the Node version needed (18 or newer). It has no dependencies.

### `src/pre-tool.js`

Entry point 1. Functions: **`output()`**, **`run()`**, and the main block. Described in [Story 1](#4-story-1-claude-runs-npm-install-lodash4174). `run()` accepts `options` (a fake `fetch`, `cacheDir`, `env`, `now`, `python`, `deadlineMs`) so tests can run without the internet.

### `src/post-tool.js`

Entry point 2. Functions: **`runNpm()`**, **`parseOutput()`**, **`auditReport()`**, **`outdatedReport()`**, **`majorEdits()`**, **`stale()`**, **`run()`**, and the main block. Described in [Story 2](#5-story-2-after-the-command-the-audit). `run()` accepts a fake `npm` function for tests.

### `src/snapshot.js`

Functions: **`hashOf()`**, **`pythonFiles()`**, **`capture()`**, **`watchedDirs()`**, **`fileFor()`**, **`save()`**, **`changes()`**. It is how the "after" hook knows what the "before" hook saw. It looks for `requirements*.txt` in the folder and in a `requirements/` sub-folder. State files are written with owner-only permissions.

### `src/python-audit.js`

Functions: **`readerFor()`**, **`pythonReport()`**. Described in [6.5](#65-after-the-command-python-auditjs).

### `src/version.js`

One function, **`majorKey(v)`**. For `4.17.4` it returns `4`. For `0.2.5` it returns `0.2`, because below version 1 a minor change can break things. Used by the readers, the decision and the audits to detect major upgrades.

### `src/checker/http.js`

Functions: **`dataDir()`** and **`createHttp()`**.

- **`dataDir()`** is where state and cache live: `CLAUDE_PLUGIN_DATA` (set by Claude Code for plugins), or a private folder in the system temp directory.
- **`createHttp()`** returns `getJson(url, { body, transform })`:
  1. Looks in the **cache** (a file named by the hash of the URL and body). A hit younger than **1 hour** is used.
  2. Otherwise makes the request with a timeout of **5 seconds**, or the time left until the overall deadline, whichever is smaller. If no time is left: `ran out of time`.
  3. A **404** returns `{ status: 404 }`. Any other failure throws an error that names the host and reason (`timed out`, `ENOTFOUND`, `HTTP 500`).
  4. Answers over 100 MB are refused.
  5. The text is parsed and passed through `transform`. This **validates the shape** and can shrink the data. A failure is a `bad response`.
  6. Only a validated answer is cached, and it is written safely (to a temporary file, then renamed). **Errors and 404s are never cached.**

### `src/checker/osv.js`

Functions: **`batchShape()`**, **`queryIds()`**, **`canonical()`**, **`fixedVersions()`**, **`rating()`**, **`groups()`**, **`checkPackages()`**. Described in [Story 1, step 6](#step-6-ask-osv-the-checker).

### `src/decision/decide.js`

Functions: **`clean()`**, **`label()`**, **`describe()`**, **`list()`**, **`decide()`**, plus the tables `ASK_FACTS` and `NOTE_FACTS` (the message text for each fact type). Described in [section 7](#7-the-rules-allow-ask-or-block).

### `src/readers/shell.js`

One function, **`split(command)`**. Described in [Story 1, step 3](#step-3-cutting-the-command-into-pieces-shelljs).

### `src/readers/walk.js`

Functions: **`walk()`** and **`expand()`** (turns `~` into your home folder and resolves relative paths), plus the lists `KEYWORDS`, `WRAPPERS`, `HARMLESS`. Described in [Story 1, step 4](#step-4-following-cd-sudo-bash--c-walkjs).

### `src/readers/toml.js`

One function, **`parse(source)`**. Described in [6.3](#63-helper-files).

### `src/readers/node/command.js`

Functions: **`kind()`**, **`parseNpm()`**, **`visit()`**, **`analyse()`**. Lists of verbs: `INSTALL`, `UPDATE`, `CI`. Described in [Story 1, step 5](#step-5-understanding-the-npm-command-nodecommandjs-and-nodeindexjs).

### `src/readers/node/index.js`

Functions: **`parseSpec()`**, **`pickVersion()`**, **`currentVersion()`**, **`read()`**. Constants: 30 days (new package), 3 days (new version), 100 lookups at most. Described in step 5.

### `src/readers/node/project.js`

Functions: **`findUp()`**, **`readJson()`**, **`lockEntries()`** (understands both the newer lockfile layout with `packages` and the old one with `dependencies`), **`load()`**, **`dependencies()`** (merges `dependencies`, `devDependencies`, `optionalDependencies`; built without a prototype so a package called `constructor` is safe), **`privateRegistries()`**.

### `src/readers/node/registry.js`

**`summarise()`** and **`lookup()`**. Package names with a scope become `@scope%2Fname` in the URL.

### `src/readers/node/semver.js`

npm's version rules: **`parse()`**, **`compare()`**, **`parseRange()`**, **`satisfies()`**, with helpers **`partial()`**, **`comparators()`**. It covers `^`, `~`, `>=`, `<=`, `>`, `<`, `=`, `x`/`*` wildcards, hyphen ranges (`1.2 - 2.0`), `||` alternatives and the pre-release rule. An unrecognised range returns `null`, which becomes NOT CHECKED.

### `src/readers/python/*`

See [section 6](#6-story-3-python-pip-uv-poetry). Quick list of main functions:

| File | Functions |
|---|---|
| `command.js` | `parsePip`, `parseUv`, `parsePoetry`, `visit`, `analyse` |
| `index.js` | `read`, `findVenv`, `pickRelease`, `pickOne` |
| `requirements.js` | `normalise`, `parseRequirement`, `readFile`, `pinned` |
| `environment.js` | `hasCustomIndex`, `installed`, `pythonVersion` |
| `registry.js` | `summarise`, `lookup` |
| `versions.js` | `parse`, `compare`, `parseSpec`, `matches`, `pick`, `satisfies`, `isPrerelease` |
| `uv.js` | `readToml`, `findRoot`, `lockEntries`, `declared`, `load`, `customIndex` |
| `poetry.js` | `constraint`, `parseAdd`, `findRoot`, `lockEntries`, `declared`, `pythonFloor`, `load`, `customSource`, `plan` |

---

## 9. Safety design: what it never does

| Rule | How it is kept |
|---|---|
| **Never builds shell commands from package names** | The only programs ever started are `npm audit` and `npm outdated` (`post-tool.js`, fixed argument lists, no shell) and `python3 --version` (`environment.js`, fixed arguments, no shell). A package name or command text is never part of them. The command you or Claude typed is only ever **read as text**. |
| **Never says "safe"** | The best answer is "no known problems found ... This is not a guarantee." |
| **A failed check is never treated as clean** | Any error, timeout, bad answer, or unreadable input becomes an **ask** that says the check was not completed. |
| **A crashed checker cannot let an install through** | `onFailure: "block"` on the "before" hook. |
| **Untrusted text is cleaned** | Report summaries and deprecation messages pass through `clean()`: unusual characters removed, length limited. |
| **Network answers are validated** | Every answer has its shape checked (`transform`) before it is used or cached. OSV answers must contain the right number of results and the right report id. |
| **Private names stay private** | Packages from private registries or custom indexes are never sent to OSV, npm or PyPI. They produce NOT CHECKED. |
| **Never writes to your project** | Readers only read. The only things written are the cache and state files in the plugin's data folder (owner-only permissions). |
| **Asks about what it cannot read** | Shell variables, `xargs`, URLs, Git or file sources, unusual wrappers: NOT CHECKED. |

What is sent over the internet: package **names and versions** only, to `api.osv.dev`, `registry.npmjs.org` and `pypi.org`.

---

## 10. Limits and timeouts

| What | Value | Where |
|---|---|---|
| One internet request | 5 seconds | `http.js` |
| All requests of one "before" check | 20 seconds | `http.js` (`deadlineMs`) |
| All requests of the Python "after" report | 40 seconds | `python-audit.js` |
| "Before" hook | 30 seconds | `hooks.json` |
| "After" hooks | 60 seconds | `hooks.json` |
| `npm audit` / `npm outdated` | 25 seconds each | `post-tool.js` |
| `python3 --version` | 3 seconds | `environment.js` |
| Cache lifetime | 1 hour | `http.js` |
| Largest network answer | 100 MB | `http.js` |
| Biggest requirements file | 2 MB | `python/requirements.js` |
| Biggest TOML file | 10 MB | `python/uv.js` |
| Packages looked up one by one | 100 | `node/index.js`, `python/index.js` |
| OSV questions per request | 1000 | `osv.js` |
| OSV result pages | 10 | `osv.js` |
| OSV detail downloads at once | 24 | `osv.js` |
| Registry lookups at once | 8 | both readers |
| Lines in a message | 15 | `decide.js`, `post-tool.js`, `python-audit.js` |
| Folders audited after one call | 3 | `post-tool.js` |
| Packages checked for "outdated" (Python) | 30 | `python-audit.js` |
| Shell nesting followed (`bash -c`, `eval`) | 3 levels | `walk.js` |
| "Very new package" | under 30 days | both readers |
| "Very new version" | under 3 days | both readers |

---

## 11. The tests

Run them with `npm test`. There are **64 tests**. None needs the internet: `test/fake.js` is a pretend npm registry, PyPI and OSV, made of a few invented packages (`ms`, `lodash`, `django`, `evil`, `oldlib`, `newborn`, `pulled`, `modern`, ...). One test also runs the real `pre-tool.js` program as a separate process.

| File | Tests | Covers |
|---|---|---|
| `pre-tool.test.js` | 21 | npm before a command: safe package, vulnerable (high), moderate / unrated / low, malware (even when removed), fake package, missing version, deprecated and very new, **no internet**, timeout / bad answer / server error / malformed answers, **several packages in one command**, chained and wrapped commands, **scoped packages**, things that cannot be read, private registries, major upgrades and `audit fix --force`, bare names, bare `install` and `ci`, unrelated commands, the real hook program, pulled malware versions, a package named `constructor` |
| `post-tool.test.js` | 4 | The audit after changes: reports, works for Edit and Write, silent when nothing changed, failed audits are never reported as clean |
| `python.test.js` | 16 | pip: safe, vulnerable (merged reports), unrated reports, fake and malware, no internet, several packages, extras and odd spellings, every way of calling pip, requirements and constraint files, yanked / new / too-new-for-Python releases, installed versions and major upgrades, unreadable sources, custom indexes, unrelated commands, the after-change report (with and without internet) |
| `uv.test.js` | 12 | uv: `add`, `sync`, `pip`, `run --with`, lockfiles, requirements files, unreadable sources, custom indexes, unrelated commands, `uv.lock` and `pyproject.toml` changes, the TOML reader |
| `poetry.test.js` | 11 | Poetry: `add`, version spellings, no internet, bare names and `@latest`, Python floor, `install` and `sync`, unreadable sources, custom sources, unrelated commands, Poetry's version syntax, `poetry.lock` changes |

Your six required cases (safe package, vulnerable package, fake package, no internet, several packages, scoped packages) exist for npm in `pre-tool.test.js`, and the same ideas exist for pip, uv and Poetry in their own files.

Besides these, the version rules and the TOML reader were also compared with the real tools during development: npm's `semver` (608 of 608 checks agreed), pip's `packaging` (483 of 483), Poetry's own version syntax (560 of 560), and Python's `tomllib` (11 of 11 files identical). Those comparison scripts are not part of the project.

---

## 12. What it does NOT protect against

- **Unknown malware.** It only knows what has been reported. New attacks are often unreported for hours or days.
- **Indirect dependencies, before an install.** For `npm install <name>`, `pip install`, `uv add`, `poetry add` and requirements files, only the listed packages are checked. Lockfile installs (`npm ci`, bare `npm install`, `uv sync`, `poetry install`) check everything in the lockfile.
- **Other installers:** `npx`, `npm exec`, `npm init`, `npm link`, `yarn`, `pnpm`, `bun`, `pipx`, `uvx`, `uv tool`, `conda`.
- **Installs outside Claude Code's shell tool:** your own terminal, scripts (`make`, `npm run`, `./setup.sh`), PowerShell and MCP tools. **A command you type yourself in a terminal is never checked.**
- **Plain `uv run` and `uv lock`.** Changes to the lockfile are reported afterwards, not checked before.
- **Deliberate evasion.** It reads commands as text. It is a seatbelt, not a sandbox.
- **Git, URL, file and private-registry packages.** You are asked, but nothing is checked.
- **A version chosen differently by the real tool** (`overrides`, peer dependencies, `--resolution`, `--exclude-newer`, wheels that do not fit your computer, a different Python than the one found).
- **Background commands.** The audit can run before they finish.
- **Permission modes.** "Ask" relies on Claude Code's permission prompt. Where nobody can answer (for example `claude -p`), the command does not run. Not every permission mode has been tested.
- **A report from the last hour.** Lookups are cached for one hour.
- **It has not yet been tried in a live Claude Code session.** All tests, including real calls to the databases, run the hook programs directly.
