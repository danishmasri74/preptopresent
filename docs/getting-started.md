# Getting started

A step-by-step guide for a new team member: install the tools, get the project running, and learn the Git workflow we use. No earlier Git experience is needed.

Open this file in VS Code and press `Ctrl+Shift+V` (Mac: `Cmd+Shift+V`) to read it with formatting.

## Contents

1. [Tools we use](#1-tools-we-use)
2. [Install the tools](#2-install-the-tools)
3. [Get the code](#3-get-the-code)
4. [Run the app](#4-run-the-app)
5. [Git in plain words](#5-git-in-plain-words)
6. [Daily workflow](#6-daily-workflow)
7. [Writing commit messages](#7-writing-commit-messages)
8. [Pull requests and reviews](#8-pull-requests-and-reviews)
9. [Comments in code](#9-comments-in-code)
10. [Rules that matter](#10-rules-that-matter)
11. [Where things are](#11-where-things-are)
12. [When something goes wrong](#12-when-something-goes-wrong)
13. [Cheat sheet](#13-cheat-sheet)

## 1. Tools we use

| Tool                            | What it is for                                                      |
| ------------------------------- | ------------------------------------------------------------------- |
| **VS Code**                     | The code editor (IDE). Everything in this guide works inside it.    |
| **Git**                         | Tracks every change to the code and lets two people work together.  |
| **GitHub**                      | Where the shared copy of the code lives, plus pull requests and CI. |
| **Node.js 22+** and **pnpm 10** | Run and install the web app (Next.js).                              |
| **uv**                          | Runs the Python worker and installs Python 3.12 for you.            |
| **Supabase**                    | Our database and sign-in. Hosted online, so nothing to install.     |

## 2. Install the tools

Do this once. The commands below are for Windows; run them in **PowerShell**. Mac commands are in the second column.

| Tool    | Windows (PowerShell)                                                                  | Mac (Terminal, with [Homebrew](https://brew.sh)) |
| ------- | ------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Git     | `winget install --id Git.Git -e`                                                      | `brew install git`                               |
| VS Code | `winget install --id Microsoft.VisualStudioCode -e`                                   | `brew install --cask visual-studio-code`         |
| Node.js | `winget install --id OpenJS.NodeJS.LTS -e`                                            | `brew install node`                              |
| uv      | `powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 \| iex"` | `brew install uv`                                |
| pnpm    | `npm install -g pnpm@10` (after Node.js)                                              | `npm install -g pnpm@10`                         |

**Close and reopen PowerShell after installing**, so it finds the new commands. Then check everything:

```powershell
git --version
node --version     # must be v22 or higher
pnpm --version     # must be 10.x
uv --version
```

### Tell Git who you are

Git puts your name and email on every commit. Use the email of your GitHub account:

```powershell
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
```

### Accept the GitHub invite

Check your email (or https://github.com/notifications) and accept the invitation to `preptopresent`. Without it you can read the code but not push.

## 3. Get the code

1. Open VS Code.
2. Press `Ctrl+Shift+P`, type **Git: Clone**, press Enter.
3. Choose **Clone from GitHub**, sign in when asked, and pick `danishmasri74/preptopresent`.
4. Pick a folder to save it in (for example `Documents\DevProjects`), then select **Open** when VS Code asks.

VS Code will offer to install the **recommended extensions** for this project (bottom-right popup). Select **Install**. They are:

| Extension                 | What it does                                            |
| ------------------------- | ------------------------------------------------------- |
| ESLint                    | Underlines code problems in the web app                 |
| Prettier                  | Formats code the same way for everyone                  |
| Tailwind CSS IntelliSense | Autocompletes CSS class names                           |
| Python and Ruff           | Python support and formatting for the worker            |
| EditorConfig              | Keeps line endings and indentation consistent           |
| GitHub Pull Requests      | Create and review pull requests without leaving VS Code |

To open a terminal inside VS Code: **Terminal → New Terminal** (or `` Ctrl+` ``). All commands from here on run there, from the project folder.

## 4. Run the app

### Install the project's packages

```powershell
pnpm install
cd services/worker
uv sync
cd ../..
```

### Add the secret settings

The app needs keys (database address, API keys) that are **never** stored in Git. Copy the templates:

```powershell
copy apps\web\.env.example apps\web\.env.local
copy services\worker\.env.example services\worker\.env
```

Then **ask the project owner for the values** and paste them into the two new files. Get them privately (in person or a direct message), never in a group chat, an issue or a commit.

Tip: set `AI_MODE=mock` in `services/worker/.env` while you work on screens. AI jobs then return test answers and cost nothing.

### Start it

```powershell
pnpm dev
```

Open http://localhost:3000. Press `Ctrl+C` in the terminal to stop it.

Some features (slides, speech analysis, scripts) also need the **worker**. Run it in a second terminal (the **+** button in the terminal panel):

```powershell
cd services/worker
uv run python -m app.runner
```

## 5. Git in plain words

| Word               | Meaning                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------- |
| **Repository**     | The project folder plus its full history.                                                   |
| **Commit**         | A saved snapshot of your changes with a short message. Like a save point in a game.         |
| **Branch**         | Your own line of work. You change things on your branch without touching anyone else's.     |
| **main**           | The main branch. It should always work.                                                     |
| **Push**           | Upload your commits from your laptop to GitHub.                                             |
| **Pull**           | Download other people's commits from GitHub to your laptop.                                 |
| **Pull request**   | A request on GitHub to merge your branch into `main`. The other person reviews it first.    |
| **CI**             | Automatic checks GitHub runs on every pull request (formatting, lint, types, tests, build). |
| **Merge conflict** | Two people changed the same lines. Git asks you to choose which version to keep.            |

The cycle is always: **pull → branch → change → commit → push → pull request → review → merge**.

## 6. Daily workflow

You can do all of this with buttons in VS Code (**Source Control** panel, `Ctrl+Shift+G`) or with commands. Both are shown.

### Step 1: Start from the latest `main`

|              | In VS Code                                            | Command           |
| ------------ | ----------------------------------------------------- | ----------------- |
| Go to `main` | Click the branch name at the bottom-left, pick `main` | `git switch main` |
| Get updates  | Source Control panel → `...` menu → **Pull**          | `git pull`        |

Run `pnpm install` again if someone added packages (it is quick when nothing changed).

### Step 2: Create a branch for your task

One branch per task. Name it after what you are doing, in lowercase with dashes:

|            | In VS Code                                                          | Command                                |
| ---------- | ------------------------------------------------------------------- | -------------------------------------- |
| New branch | Click the branch name at the bottom-left → **Create new branch...** | `git switch -c feature/google-sign-in` |

Examples: `feature/practice-goals`, `fix/upload-retry`, `docs/srs-update`.

### Step 3: Make your changes

Edit files and save. Changed files appear in the Source Control panel. Click a file there to see exactly what changed (red = removed, green = added).

### Step 4: Check your work

Before committing, run the same checks CI runs:

```powershell
pnpm format                    # fixes formatting
pnpm --filter web lint
pnpm --filter web typecheck
pnpm --filter web test
```

If you changed the Python worker:

```powershell
cd services/worker
uv run ruff format .
uv run ruff check .
uv run pytest -q
cd ../..
```

### Step 5: Commit

|            | In VS Code                                                                                     | Command                                                  |
| ---------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Pick files | Hover a file in Source Control → click **+** (stage). Or **+** next to "Changes" to stage all. | `git add path/to/file` or `git add .`                    |
| Commit     | Type a message in the box at the top → click **Commit**                                        | `git commit -m "Add practice goals to project settings"` |

Commit often: each time one small piece works. Several small commits are easier to review and undo than one big one.

**Always look at the list of staged files before committing.** If you see `.env`, `.env.local` or a large video file, unstage it (click **−**).

### Step 6: Push

|      | In VS Code                                                           | Command                                                                   |
| ---- | -------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Push | Click **Publish Branch** (first time) or **Sync Changes** afterwards | `git push -u origin feature/google-sign-in` (first time), then `git push` |

### Step 7: Open a pull request

See [section 8](#8-pull-requests-and-reviews).

### Keeping your branch up to date

If `main` changed while you were working:

```powershell
git switch main
git pull
git switch feature/your-branch
git merge main
```

If Git reports a conflict, see [section 12](#12-when-something-goes-wrong).

## 7. Writing commit messages

A commit message says **what the change does**, in one line, so someone reading the history understands it without opening the code.

- Start with a verb in the present tense: **Add**, **Fix**, **Remove**, **Update**, **Rename**, **Move**.
- About 50–70 characters. No full stop at the end.
- Add the requirement ID when there is one (for example `FR-CONF-08`).
- If the reason is not obvious, add a blank line and a short explanation below.

| Good                                                   | Not helpful   |
| ------------------------------------------------------ | ------------- |
| `Add per-presentation practice goals (FR-CONF-08)`     | `update`      |
| `Fix upload retry after a dropped connection`          | `fixed stuff` |
| `Remove unused audio-only flag from the session table` | `changes`     |
| `Update SRS phase split to 128 FYP1 / 63 FYP2`         | `asdf`        |

Example with an explanation:

```text
Fix pace score for rehearsals with long pauses

Pauses over 2 seconds were counted as speaking time, which made
the pace look slower than it was.
```

## 8. Pull requests and reviews

A pull request (PR) is how a branch gets into `main`. The other team member reads the changes before they are merged.

### Opening a PR

1. Push your branch (step 6).
2. On GitHub, a yellow bar shows **Compare & pull request**. Click it. (In VS Code: the GitHub Pull Requests icon in the left bar → **Create Pull Request**.)
3. Base: `main`. Compare: your branch.
4. Title: like a commit message (`Add per-presentation practice goals`).
5. Description: answer three questions:

   ```markdown
   ## What changed

   Practice goals can now be set per presentation, pre-filled from the profile.

   ## Requirements

   FR-CONF-08

   ## How to check

   1. Create a project.
   2. Open Edit settings and change the goals.
   3. Reload the page: the goals are kept.
   ```

6. Click **Create pull request**. CI starts automatically. Wait for the green tick.

### Reviewing a PR

1. Open the PR → **Files changed** tab.
2. To comment on a line, hover it and click the blue **+**. Write the comment and click **Start a review**.
3. When done, click **Review changes** and pick:
   - **Comment**: questions only.
   - **Approve**: good to merge.
   - **Request changes**: something must be fixed first.

### Writing review comments

Be specific and kind. Say what you see and suggest what to do.

| Good                                                                                                    | Not helpful      |
| ------------------------------------------------------------------------------------------------------- | ---------------- |
| "This runs on every keystroke. Could we wait until the user stops typing, like the script editor does?" | "This is wrong." |
| "Question: what happens if the rubric is empty here?"                                                   | "??"             |
| "Nice, this is much easier to read than before."                                                        | (nothing)        |

Start small optional comments with **nit:** (for example "nit: typo in the label"), so the author knows they are not blockers.

### Merging

When CI is green and the reviewer approved, click **Merge pull request** on GitHub, then **Delete branch**. On your laptop:

```powershell
git switch main
git pull
```

## 9. Comments in code

Write a comment when the code cannot explain itself: **why** something is done, not **what** it does.

```ts
// Good: explains a reason you can't see in the code
// Pauses over 2 s are excluded so a long silence doesn't drag the pace down (FR-SPA-03).
const speakingSeconds = totalSeconds - longPauseSeconds;

// Not useful: repeats the code
// subtract long pause seconds from total seconds
const speakingSeconds = totalSeconds - longPauseSeconds;
```

- Give functions and variables clear names first; often no comment is needed after that.
- Mention the requirement ID when code implements a specific rule.
- Delete commented-out code instead of leaving it. Git keeps the old version.
- `// TODO:` is fine for something you will finish soon; say what is missing.
- Python uses `#` for comments and `"""docstrings"""` for functions.

## 10. Rules that matter

1. **Never commit secrets.** `.env` and `.env.local` stay on your laptop. If you commit a key by accident, tell the project owner straight away so the key can be changed. Deleting the file afterwards is not enough, because Git keeps the history.
2. **Don't push directly to `main`.** Use a branch and a pull request.
3. **Run the checks before you push** (step 4). CI runs them anyway, and a red CI blocks merging.
4. **Database changes only through migrations** in `supabase/migrations`. Ask before creating one; they change the shared database.
5. **Keep the docs in step.** If a change affects a requirement, update the requirements checklist and the SRS in the same piece of work, and add a Change Log row.
6. **Ask early.** If something is unclear for more than 20–30 minutes, ask. That is faster for everyone.

## 11. Where things are

| Path                    | What is there                                                   |
| ----------------------- | --------------------------------------------------------------- |
| `apps/web/app`          | Web pages and screens (Next.js App Router: one folder per page) |
| `apps/web/components`   | Shared UI pieces (buttons, cards, dialogs)                      |
| `apps/web/lib`          | Web helpers and validation                                      |
| `services/worker/app`   | Python worker: slide reading, speech analysis, scoring, AI jobs |
| `services/worker/tests` | Worker tests                                                    |
| `supabase/migrations`   | Database changes, in date order                                 |
| `packages/schemas`      | Data formats shared by the web app and the worker               |
| `docs/spec.md`          | What the product does                                           |
| `docs/architecture.md`  | How it is built                                                 |

Good first reads: `README.md`, then `docs/spec.md`, then the folder of the screen you are working on.

## 12. When something goes wrong

| Problem                                                    | What to do                                                                                                                                                                 |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `'pnpm' is not recognized` (or `git`, `uv`)                | Close and reopen VS Code or PowerShell. If it still fails, reinstall the tool.                                                                                             |
| `Port 3000 is in use`                                      | Another `pnpm dev` is still running. Find that terminal and press `Ctrl+C`, or close VS Code and reopen it.                                                                |
| Sign-in or database errors, or "tenant/user not found"     | The free Supabase project may be paused, or `.env.local` is missing values. Tell the project owner.                                                                        |
| `git push` is rejected                                     | Someone pushed to the same branch. Run `git pull`, then push again.                                                                                                        |
| Merge conflict                                             | VS Code highlights the conflicting files. Open each, choose **Accept Current**, **Accept Incoming** or **Accept Both**, save, then commit. If unsure, ask before choosing. |
| CI failed on the pull request                              | Open the PR → **Checks** → the red step shows the error. Run the same command locally, fix, commit, push.                                                                  |
| Committed to `main` by mistake (not pushed yet)            | `git switch -c feature/my-work` moves your work to a new branch. Then ask for help resetting `main`.                                                                       |
| Want to throw away changes to one file (not committed yet) | Source Control panel → right-click the file → **Discard Changes**. This cannot be undone.                                                                                  |

## 13. Cheat sheet

```powershell
# Start of a task
git switch main
git pull
git switch -c feature/short-name

# While working
git status                 # what changed?
git add .                  # stage everything (check the list first)
git commit -m "Add ..."    # save a snapshot
git push                   # upload (first time: git push -u origin feature/short-name)

# Run the app
pnpm dev                   # web app at http://localhost:3000
cd services/worker; uv run python -m app.runner   # worker

# Checks before pushing
pnpm format
pnpm --filter web lint
pnpm --filter web typecheck
pnpm --filter web test
```
