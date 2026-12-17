# dep-guard

A Claude Code plugin that checks npm, pip, uv and Poetry packages before Claude installs them.

![dep-guard blocking lodash@4.17.4](docs/blocked.png)

## Install

Inside Claude Code:

    /plugin install dep-guard --marketplace SharanSapkota/dep-guard

Needs Node 18 or later and Claude Code 2.1.295 or later. No npm packages to install.

To turn it off, run `/plugin` inside Claude Code and disable dep-guard.

## What it does

For a step-by-step tour of how it works and what every file does, see [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

Before `npm install`, `i`, `add`, `update` or `ci`, before `pip install` or `python -m pip install` (including `-r` files), and before `uv add`, `uv sync`, `uv pip install`, `uv pip sync` or `uv run --with`, and before `poetry add`, `install`, `sync`, `update` or `self add`, it looks the packages up in [OSV](https://osv.dev) and the npm registry or PyPI.

| Finding | Result |
|---|---|
| Malware report, or high or critical vulnerability | Blocked |
| Moderate or unrated vulnerability | Asks you |
| Low vulnerability only | Runs, with a note |
| Package or version does not exist, is deprecated, withdrawn or very new | Asks you |
| Major upgrade, or `npm audit fix --force` | Asks you |
| The check failed or could not read the command | Asks you, marked NOT CHECKED |

"Very new" means a package under 30 days old or a version under 3 days old.

After `package.json` or `package-lock.json` changes, it runs `npm audit` and `npm outdated`. After a `requirements*.txt` file, `uv.lock`, `poetry.lock` or `pyproject.toml` changes, it checks the locked or exactly pinned versions against OSV and PyPI. Claude gets the results.

## What it does NOT protect against

- **Unknown malware.** It only knows what has been reported. New attacks are often unreported for hours or days.
- **Indirect dependencies, before install.** For `npm install <name>`, `pip install`, `uv add`, `poetry add` and requirements files, only the listed packages are checked. For Python, nothing checks indirect ones afterwards either, unless they are in `uv.lock` or `poetry.lock`, or pinned in a requirements file.
- **Other installers:** `npx`, `npm exec`, `npm init`, `npm link`, `yarn`, `pnpm`, `bun`, `pipx`, `uvx`, `uv tool` and `conda`.
- **Plain `uv run` and `uv lock`.** `uv run` can install from the lockfile without a check beforehand. Changes to the lockfile are reported afterwards.
- **Installs outside Claude Code's shell tool:** your own terminal, scripts (`make`, `npm run`, `./setup.sh`), PowerShell and MCP tools.
- **Deliberate evasion.** It reads commands as text. An unusual or disguised command can get past it. It is a seatbelt, not a sandbox.
- **Git, URL, file and private-registry packages.** You are asked, but nothing is checked.
- **A version chosen differently by npm, pip, uv or Poetry,** for example with `--resolution`, `--exclude-newer`, `overrides`, peer dependencies, wheels that do not fit your computer, or a different Python than the one found.
- **Already installed Python packages** are only seen in an activated or named virtual environment. Without one, major upgrades are noticed only if `requirements.txt` pins the current version.
- **Large requirements files.** Over 100 entries, exact pins are checked for vulnerabilities and malware only, not for age or withdrawal.
- **Background commands.** The audit can run before they finish.
- **Permission modes.** "Asks you" relies on Claude Code's permission prompt. Where nobody can answer, such as `claude -p`, the command does not run. Not every permission mode has been tested.

## Good to know

- Package names and versions are sent to `api.osv.dev`, `registry.npmjs.org` and `pypi.org`. Packages from private registries and custom indexes are left out.
- For Python, the plugin may run `python3 --version`. It runs no other Python.
- Successful lookups are cached for 1 hour, so a report filed in the last hour can be missed. Failures are not cached.
- If the check before a command crashes, or `node` cannot be found, Claude's Bash, Edit and Write calls are blocked until you fix it or disable the plugin.

## Develop and test

    claude --plugin-dir /path/to/dep-guard
    npm test

There are 64 tests. None of them needs the internet.

## License

MIT