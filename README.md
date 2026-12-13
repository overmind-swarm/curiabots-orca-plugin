# CuriaBots plugin for Orca

**English** · [Español](#español)

Connects [Orca](https://orca.dev) to a [CuriaBots](https://curiabots.com) agent. Once linked, you can ask your agent (in plain language) to send work to Orca (an issue, or just an instruction such as «fix the login redirect»), ask what is running, answer questions of the Orca agent, or stop a job, and CuriaBots tells you when Orca needs something or a turn ends.

The plugin only makes **outgoing** connections (WSS over 443) to the CuriaBots *Orca* skill. No ports to open, no Tailscale. Your Orca and GitHub credentials never leave your computer.

## Requirements

- Orca **1.4.274 or newer** (desktop app). Plugins must be turned on (Settings → Plugins).
- A CuriaBots agent with the **Orca** skill added from the app store.
- An OS key store, so the link token is stored encrypted (see [Where the token lives](#where-the-token-lives)).
- Optional: the Orca CLI, only to reply to an agent (`send`).

## Install

```sh
orca plugin install overmind-swarm/curiabots-orca-plugin
```

Orca installs the newest `vX.Y.Z` tag and shows the permissions the plugin asks for. Approve them to enable it. The plugin key is `overmind-swarm.curiabots`. To update: `orca plugin update overmind-swarm.curiabots`; to remove it: `orca plugin uninstall overmind-swarm.curiabots` (or Settings → Plugins).

### Permissions, and why

| Permission | Why |
|---|---|
| `workspace:read` | List your projects (to choose which ones a link may use) and hear when a workspace is created or removed (to keep the list current in *Allow all projects* mode). |
| `workspace:create` | Create the git worktree for a job, only in projects you allowed (or, if you turn on *Allow all projects*, in projects Orca lists). |
| `agent:launch` | Start the agent (Claude Code, Codex...) in that worktree with the instruction. |
| `agent:read` | Hear when the agent starts working, waits for you or finishes. |
| `terminal:read` | Read a bounded excerpt of the job's terminal output to include in notices and `read_output`. |
| `terminal:send` | Close a job's terminal (`stop`). Replies use the Orca CLI instead, because the plugin API cannot type into terminals outside the active worktree. After an update Orca no longer lets the plugin close terminals it opened earlier; `stop` then closes that job's terminal (only that one) with `orca terminal close`, or answers with an error and leaves the job running. |
| `secrets:own` | Keep the link token in Orca's encrypted file for this plugin. |
| `storage:own` | Keep the installation id, links, jobs and the outbox of pending notices. |
| `settings:own` | Read the plugin settings. |

It does **not** ask for automations, and it never receives shell commands from the cloud: it only understands nine commands (`start_job`, `get_job`, `read_output`, `send`, `stop`, `remove_workspace`, `add_project`, `read_transcript`, `read_transcript_entry`; `add_project` only if you turn it on, see [Add a project](#add-a-project), and the last two only if you allow job history, see [Job history](#job-history)). `remove_workspace` deletes the worktree of one job, and only that worktree (never the repository's main checkout), with `orca worktree rm`; the CuriaBots app sends it only when you press "Delete" in the job screen and confirm (like `start_job` and `send`, the plugin trusts the linked CuriaBots service for this: it cannot check the confirmation itself). Without "force" Orca refuses to delete a worktree with uncommitted changes, and the local branch is kept unless Orca can prove it is merged.

## Link an agent

1. In CuriaBots open the **Orca** skill of your agent and choose **Link an Orca**. You get a one-time code that expires in 10 minutes.
2. In Orca open the **CuriaBots** panel (right sidebar), paste the code, optionally name this computer, and press **Link**.
3. Under **Allowed projects** tick the projects this link may work in. Nothing is allowed by default: a link with no projects cannot start jobs, and while that is so the section is open with a warning and a **Choose projects** button. The decision is made here, on your machine. Once projects are chosen the section can be folded; its title still says how many and which (or *All*).

The card shows the agent's name as its title and, if the service sends one, the name you gave the link in CuriaBots.

You can link several agents to the same Orca (each link has its own token, projects and connection and sees only its own jobs) and one agent to several Orcas. The status bar shows `CuriaBots: online`, `linked`, `offline` or `unlinked`.

### Allow all projects

Each link has a switch, **Allow all projects**, **off by default**. Turn it on and the agent can start work in **any** Git project Orca lists (local and SSH), including projects you add later, instead of only the ticked ones. The panel warns when you turn it on: the agent can launch work in any project of this Orca, including repos with access to production.

- Folders that are not Git projects, and projects you **hid** in Orca, are not included (hiding is your own "I do not work here"). A hidden project can still be allowed by ticking it in the explicit list.
- The service gets the list in `hello` and in `projects`, as with the explicit list.
- **Keeping the list current:** the plugin re-reads Orca's project list when a workspace is created or removed and every 60 seconds (a project added without any workspace raises no event), and sends a new `projects` message only if the list changed. `start_job` additionally checks the project against Orca's live list at that moment, so a stale announcement never widens what can be started, and a project that is not in `project.list` (a path, a folder, a hidden one, another host's id) is always refused. If Orca cannot list projects, `start_job` fails with `orca_unavailable` and the last announced list is kept.
- Turning it off goes back to your explicit list, which is kept untouched. Links made with 0.1.x load with it off.

### Add a project

Your agent can ask this Orca to clone a Git repository and add it as a project (`add_project`, from 0.9.0). It is **off** unless you turn on two things, both on this computer:

1. The setting **Clone folder for new projects**: an absolute path to an existing folder. Every clone goes into a new folder directly inside it.
2. The switch **Allow adding projects** of the link (off by default; it can only be turned on once the folder is valid). Turning it on or off reconnects the link so CuriaBots learns it at once.

What the plugin enforces, whatever the service asks:

- Only `https://` and SSH (`git@host:path`, `ssh://`) URLs, without credentials in them, on a public host: this computer, private networks, link-local addresses (such as a cloud metadata service) and local-only names (`localhost`, `*.local`, `*.internal`, single-label names) are refused. Hosts in every form (also `git@host:` and `ssh://`) are normalised first, so `0x7f.0.0.1` counts as `127.0.0.1`. Names are not resolved, so a public name pointing to a private address is not caught, and nor is a first https redirect to one (git follows it for renamed repositories). `file://`, local paths, `git://`, `http://`, `ext::` and the rest are refused, and git runs with only the https and ssh transports allowed (also for anything the clone is redirected to), without submodules and without ever prompting. Every filter driver you configured (git-lfs, git-crypt…) is switched off for the checkout: a repository could otherwise point git-lfs at any server. LFS files stay as pointers; run `git lfs pull` yourself if you trust it. The clone uses this computer's own git credentials; none are sent.
- The service names at most **one folder** (`directory`, by default the repository's name), never a path: no `/`, no `..`, no leading dot. A symbolic link at the destination is refused, and the result must resolve inside the clone folder.
- It clones into a temporary folder and renames it at the end: a failure or a timeout (80 s, after which git and every process it started are killed) leaves nothing behind. One clone at a time. There is no size limit beyond what 80 s can download.
- If that folder already holds the same repository (same `origin`), it is only registered again (idempotent); another repository or a plain folder there is a `conflict` and nothing is touched. The existing folder's config is read as text: no git command runs in it.
- It registers the clone with `orca repo add --path <folder> --kind git --json` (an already registered path is not an error).
- Who approves the new project for jobs depends on the link's switch **Allow added projects automatically** (from 0.11.0; shown under *Allow adding projects*, **on by default**, also for links made before):
  - **On:** confirming the card in CuriaBots is the approval. The project is approved as with the panel's **Allow** button and, if *Allow all projects* is off, ticked in **this** link's list (other links are not touched; with *Allow all projects* on, your explicit list is left as it is and the approved project is included). Jobs can start there at once. The approval is the same as **Allow**, so it counts for every link: a link with *Allow all projects* on includes the project too, even if its own switch is off. If Orca does not list the project right after adding it, it is not approved and waits in the panel (fails closed). `hello` announces `project.add.auto_allow`, so the card says so. Like `remove_workspace`, the plugin trusts the linked CuriaBots service for that confirmation: it cannot check it itself. This replaces the guarantee of earlier versions that a repository the bot asked for never runs without a decision on this computer: the repository's content (hooks, agent settings) arrives without a local review. Turn the switch off to keep that guarantee.
  - **Off:** the previous quarantine. The new project is **not allowed** for any link, **not even with Allow all projects**: the panel lists it under *Projects added by your agent* until you **Allow** it there or tick it in a link's list. Anything inside the clone folder waits for that approval too, even if you lost the plugin's storage: it fails closed and asks again. Turning the switch off does not take back projects approved before, and a project still waiting there is not approved by adding it again later.
  - Changing it reconnects the link, so CuriaBots learns it at once. *Allow all projects* is a separate switch and does not change.
- The answer says whether the project is `allowed` for this link and never carries local paths.

CuriaBots asks you to confirm every request in a card before it reaches Orca. Not supported yet: SSH hosts of Orca, and adding a folder that is not a Git repository.

## Unlink

Press **Unlink** (twice, to confirm) in the panel. The token is deleted, the skill is told, and the agents already running in Orca are left alone. Other links are not affected. If you unlink from CuriaBots instead, the link shows as *revoked* and you can remove it.

**Uninstalling the plugin does not unlink it.** Orca has no uninstall event for plugins (the worker's `deactivate` also runs on every restart, disable and update, so it cannot tell them apart), and unlinking there would break updates. After `orca plugin uninstall` the link stays active in CuriaBots and shows as *disconnected*: unlink it from the CuriaBots screen to revoke it. To leave cleanly, press **Unlink** in the panel first, then uninstall. The token is not rotated in place: unlink and link again.

## Where the token lives

- With an OS key store (`os-keyring`) the token is kept in Orca's encrypted secrets, always.
- **Without one** (typical for `orca serve` on a server with no desktop: Linux without gnome-keyring/libsecret or KWallet) the panel **refuses to link** and explains how to enable a keyring. Install and unlock one, then restart Orca.
- Notices waiting for the service's acknowledgement (an outbox of at most 500 per link, with the last lines of agent output) sit in the plugin's private storage until acknowledged.
- Advanced and at your own risk: the setting **Allow token without keyring** stores the token in the plugin's plain private storage instead. The panel and the status bar then show a permanent warning *token stored without a keyring*.

## Settings

| Setting | Default | |
|---|---|---|
| Service URL | `https://api.curiabots.com/skills/orca` | Only change it to test another server. https only (http for `localhost`). Applies to links made afterwards. |
| Orca CLI path | empty | Absolute path of the Orca CLI. Empty = detect. On Linux the `orca` in `PATH` may be the GNOME screen reader, so the plugin first tries `~/.config/orca/linux-orca-cli-shim/orca` and accepts a candidate only if `status --json` answers like Orca. |
| Clone folder for new projects | empty | Absolute path of an existing folder where `add_project` clones. Empty = adding projects is off for every link. See [Add a project](#add-a-project). |
| Allow token without keyring | off | See above. |

## How jobs work

- `start_job` creates a worktree in an allowed project (the ticked ones, or any listed project with *Allow all projects*) and starts the agent with the instruction. It is idempotent per job id and never creates a second worktree for the same id.
- Status changes are reported after they hold for 5 seconds, with the last lines of output (at most 4 KiB). Notices wait in a local outbox, survive restarts and are resent until the service acknowledges them.
- Copilot CLI background commands (0.15.0): Copilot ends its turn while a long command runs in the background and starts another turn when it completes. So that one piece of work gives one end-of-turn notice, the plugin holds a Copilot end of turn while the job's Copilot session (its `events.jsonl` on this computer) still has background shells running, looks again every 15 seconds, and reports it at the latest 30 minutes after the agent stopped. This happens only when you allowed CuriaBots to read the job's history; otherwise the notice may repeat. Only a count of running shells is read out of it: nothing of the session is sent or logged. Questions, permissions and failures are reported as before. If the session cannot be read, the end of turn is reported as before.
- `send` (answering an agent) is accepted if the agent is waiting for input, finished its turn, or is working (the verified agents: Claude Code, Codex and OpenCode; each gets the message as if you typed it and pressed Enter, and takes it in this turn or right after it, as its CLI does; others, such as Gemini CLI, whose interactive shell can take what is typed, or Copilot CLI, whose folder-trust prompt Orca does not guard against Enter, stay out until verified; while it works text always goes with Enter, an `option` is refused, and nothing is typed if Orca sees a prompt on screen), never on a permission prompt (those you resolve in Orca), and only if the Orca CLI confirms the terminal is still running that agent. The plugin announces `send.working` (and, from 0.8.0, one `send.working:<agent>` per agent it takes mid-turn) in `hello` so the service never sends in `working` to an older plugin.
- Limits (0.7.0): **you** choose how many jobs run at once in CuriaBots, per Orca link and per agent (0 = no limit); the plugin obeys the number the service announces and takes a change at once, without reconnecting. Lowering it never stops a running job: it only refuses new ones with `limit_reached`. A job counts while it is starting, working, waiting for you or idle, and not archived (CuriaBots archives idle jobs nobody touched for days: they keep running in Orca but free their slot). Before 0.7.0 the plugin capped at 5 per link and 10 in total on its own, whatever the service asked: update to use a higher limit. If the service announces nothing, the default is 5 per link.
- If Orca cannot launch the agent asked for (not installed, or disabled in Orca's settings), `start_job` answers `agent_unavailable` with the agents it can launch, instead of a generic error (0.8.1).
- Deleting a job (`remove_workspace`) without force first asks git whether its worktree has uncommitted changes; if so it answers `has_changes` and touches nothing, not even the agent (0.9.1). Before, the agent was stopped and then Orca refused.
- A job whose worktree Git no longer registers (an earlier removal that could not finish, a `git worktree prune`...) can be deleted (0.11.1). Before, Orca refused with "Worktree is no longer registered with Git but its directory remains". The plugin first proves on this computer that the leftover folder is exactly that worktree (not a symlink; its `.git` is a file pointing to `<repo>/.git/worktrees/<name>`, that entry is gone and the repository is still there; the path is the one in Orca's exact id) Git can no longer tell what in that folder was never committed, so without force the answer is `has_changes` and nothing is stopped or deleted; with force the plugin asks Orca with `--force` and without `--delete-branch`, which deletes just that folder and Orca's records, never the branch. When there is no folder left (only Orca's records), no force is needed. If anything cannot be proven, nothing is deleted. If Orca cannot finish deleting the folder (files of another user, for example created by Docker), the answer says to delete it by hand and delete the job again.
- Issue titles (0.12.0): for a job on an issue, CuriaBots sends `issue_url` with `start_job`. If it is a `https://github.com/<owner>/<repo>/issues/<n>` or `/pull/<n>` URL, the plugin reads the title with the GitHub CLI on this computer, with your own `gh` login, while Orca creates the worktree, and answers it as `issue_title` so CuriaBots names the job by it. It runs `gh api --hostname github.com --method GET repos/<owner>/<repo>/issues/<n> --jq .title` without a shell, built only from the validated owner, repository and number, with prompts off, `GH_HOST`/`GH_REPO` ignored and a 10 s timeout. gh is looked for in `PATH`, then in `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/home/linuxbrew/.linuxbrew/bin` and `/snap/bin`. The title is cut to one line of 120 characters without control or invisible characters, kept with the job (an idempotent `start_job` and `get_job` return it again) and never logged. Without gh, without a login, without access to the repository, on a timeout or for any other host the job starts the same, without `issue_title`, and CuriaBots keeps its own name (`owner/repo#N` or the bot's title). Only the title is sent, never the issue's body; note that it can be the title of an issue of a private repository you can read. `hello` announces `start_job.issue_title`. Older plugins ignore `issue_url`.
- `usage` (0.10.0): how much of its plan each agent account on this Orca has used (per provider: plan and windows such as 5 h, week or month, with percentage and reset time), read from `orca account list --json`. Only those numbers leave the machine: never e-mails, account ids or organizations. `hello` announces `usage`.
- Orca restarts (0.13.0): when Orca restarts or reconnects its terminals, the agents keep running but every terminal gets a new id. The plugin follows each job's agent under its new id: it looks in the job's own worktree for the same agent session, or else for the only agent of the job's kind there. If there are two candidates, or Orca does not answer, nothing changes. A job is only reported `stopped` when its worktree has neither its terminal nor an agent that fits, and never during the first minute after the plugin starts, while Orca may still be restoring its terminals. Jobs that an earlier version closed by mistake this way are taken back once the same agent session is seen running again, if CuriaBots accepts it (`job.resume` in `welcome`): CuriaBots gets their current state, marked `resumed`. A job you stopped from CuriaBots never comes back: from 0.13.0 the plugin records it, and for older records, where only CuriaBots knows, CuriaBots answers `resume_refused` and the plugin stops following that job for good. An agent of the same kind that reports another session (one you opened by hand) is never taken for the job's.
- Agents you open by hand in Orca are never shown to CuriaBots.

## Job history

From 0.14.0 you can review in CuriaBots everything a job's agent did: your instruction, its answers and reasoning summaries, each tool call with its input and output, questions, compactions and errors. Each link has a switch, **Allow CuriaBots to read job history**, **off by default**.

- **Where it comes from.** The agent's own CLI already keeps the conversation on this computer: Claude Code in `~/.claude/projects` (and in the folder of each Orca profile, `~/.config/orca/claude-profiles/*/home`), Codex in `~/.codex/sessions`, Copilot CLI in `~/.copilot/session-state` and OpenCode in `~/.local/share/opencode/opencode.db`. The plugin reads only the sessions of that agent whose working folder is exactly the job's worktree and that started after the job. It never takes a path from the cloud, and a file that links out of those folders is ignored. A job on another host (SSH) has its history on that computer, so it is not available.
- **When it is read.** Only when you open a job's history in CuriaBots. The plugin reads one page (up to 200 entries, ≤ 200 KiB) and sends it. **CuriaBots does not store it**, and your agent has no tool to read it. Nothing is read while the switch is off.
- **What does not leave the computer.** The CLI's internal records (system prompt, account data, hooks, token usage) are only counted. Detected secrets are replaced with `[secret hidden: <kind>]` **before** anything is sent: cloud and AI provider keys, GitHub, Slack and Stripe tokens, JWTs, private keys, `Authorization` headers, URLs with credentials, and `*_KEY`, `*_TOKEN`, `*_SECRET` or `PASSWORD` assignments with a random-looking value. Detection by pattern can miss a secret with no recognisable shape. To see a hidden value, open the session in Orca.
- **Gaps are visible.** Encrypted reasoning, images, records the plugin cannot read and record types it does not know show up where they happen, never silently dropped. A long field is cut to 16 KiB and can be read whole.
- **How long.** As long as the CLI keeps its files (Claude Code cleans up after 30 days by default) and the plugin knows the job (running jobs and the last 200 closed ones per link). CuriaBots never deletes your CLI's files.
- `hello` announces `transcript.read:<agent>` for Claude Code, Codex, Copilot CLI and OpenCode only while the switch is on. Turning it on or off reconnects the link.
- **Speed (0.14.1).** Finding the job's worktree means asking Orca for every worktree, which is slow with many of them, so the plugin remembers each job's worktree folder in memory after the first page. It uses it only while the job keeps that worktree and the folder still exists, and forgets it when Orca removes the worktree. Each page logs how long it took, never what it read: `transcript.page ... path_ms=… read_ms=… total_ms=… path_cached=true|false`.

## Diagnostics

```sh
orca plugin logs overmind-swarm.curiabots
```

Logs contain identifiers, sizes and states only: never the token, the code, the instruction, the agent output or its history. Typical lines: `online`, `closed close_code=...`, `reconnect.scheduled`, `start_job.rejected reason=project_not_allowed`, `send.refused`.

- *Offline, retrying*: the plugin reconnects with growing delays (1 s up to 5 min). Check your network.
- *Token rejected*: the link was revoked on the service side. Unlink and link again.
- *Plugin too old*: update it.

## What a notice contains

The `excerpt` of a `job.status` notice (and of `get_job`) is only the agent's last relevant output, text of at most 40 lines and 4 KiB, not the whole terminal:

- Control sequences, the agent's banner (Claude Code, Codex), box borders, spinners, timers and token counters (`✻ Cooked for 9s`), footers and hints (`⏵⏵ bypass permissions on`, `100% context left`) are removed.
- Everything up to the last prompt echo (the prompt we sent) is cut, and so is the empty or placeholder prompt box at the end.
- Of the agent's output blocks, the last text block is kept; tool calls and their results are dropped. If the screen ends in a question with options or a permission dialog, the last block is kept whole so the user sees what is asked.
- A notice is not repeated when the state and the excerpt are the same once durations, counters, clock times and spinner glyphs are ignored. A change of state is always reported.

`read_output` is unchanged: it returns the raw lines.

When the agent shows a numbered selector (Claude Code's question and permission prompts: `1. Yes / 2. No / 3. Type something`), a `waiting_user` notice (and `get_job`) also carries `options: [{n, label}]` (n from 1 to 9, label up to 120 characters). Claude Code's free-text row (`Type something.`) is not one of them, so the numbers may skip it (`1, 2, 4`): its digit does not pick anything, it moves the cursor into a text field where every later digit is typed as text. A change of options counts as news for the dedupe.

### Replying: `send`

`send` takes exactly one of `text` (with `enter`) or `option` (an integer 1 to 9). An `option` types only that digit, with no Enter, which picks that option in a selector; it is refused (`invalid_args`, with `details.options`) unless that number is one of the options shown on screen. If the cursor is in the free-text field, the plugin first moves it out with arrow up, and refuses (`forbidden`) if it does not leave. After the digit it reads the screen again: a cursor that landed in a text field is moved out and reported (`forbidden`), never taken for an answer. If the same selector is still on screen after an option was accepted, the agent did not take it: another option for that selector is refused (`forbidden`, answer it in Orca) until the agent leaves `waiting`, so the same question is never answered in a loop. Typing text into a selector is not reliable, so when the Orca CLI refuses with `agent_prompt_blocked` the plugin does not retry: it answers `needs_option` with `details.options` (the options detected on screen, possibly empty). Any other CLI failure is mapped to a code of the contract (`not_found`, `forbidden`, `invalid_args`, `timeout`, `orca_unavailable`) with a message that says what happened; the CLI's own code goes to the log as `error_code`.

Upgrading from 0.2.x or 0.3.x: the dedupe hash stored with a running job has another format, so each such job may send one repeated notice, once.

## Tested platforms

| Platform | State |
|---|---|
| Linux (Ubuntu, GNOME), Orca 1.4.267 desktop | Tested, including a real agent launched, answered and stopped |
| macOS (Keychain) | Expected to work, **to be validated** |
| Windows (DPAPI) | Expected to work, **to be validated**; replying (`send`) needs a CLI path that `execFile` can run |
| `orca serve` without desktop | **To be validated**; needs a key store or the opt-in above |

## Limitations

- The agent's model cannot be chosen from the cloud yet: the host API has no model parameter, so the agent uses its own default.
- A job runs on the Orca that holds the project; if that computer is off, nothing runs.
- Replies and excerpts are text only.

## Development

No dependencies. Orca CLI required for the full suite:

```sh
orca plugin validate .
orca plugin test .                      # everything, including panel and worker tests
orca plugin check .                     # renders the panel against a mock host
npx -p typescript tsc -p .              # types (`orca plugin types .` first)
node --test test/*.test.ts              # connector tests only; what CI runs
```

`orca plugin dev load .` loads it into your Orca (Orca asks you to approve the permissions).

### Releases

Versions are tags `vX.Y.Z` (Orca installs the newest). To release: bump `version` in `orca-plugin.json` and `src/version.ts` in a PR, merge it, then run the **Release** workflow from `main` (Actions → Release → Run workflow). It validates and creates the tag and the GitHub release.

## License

MIT, see [LICENSE](LICENSE). Copyright (c) 2026 Overmind Swarm.

---

## Español

Conecta [Orca](https://orca.dev) con un agente de [CuriaBots](https://curiabots.com). Una vez vinculado, puedes pedirle a tu agente en lenguaje natural que mande trabajo a Orca (una issue o solo una instrucción, como «corrige la redirección del login»), que te diga qué hay en marcha, que responda a una pregunta del agente de Orca o que pare un trabajo. CuriaBots te avisa cuando Orca necesita algo o termina un turno.

El plugin solo abre conexiones **salientes** (WSS por 443) hacia la skill *Orca* de CuriaBots. No hay que abrir puertos ni usar Tailscale. Las credenciales de Orca y de GitHub no salen de tu ordenador.

### Requisitos

- Orca **1.4.274 o superior** (aplicación de escritorio), con los plugins activados (Ajustes → Plugins).
- Un agente de CuriaBots con la skill **Orca** añadida desde la tienda de apps.
- Un almacén de claves del sistema, para guardar cifrado el token (ver [Dónde se guarda el token](#dónde-se-guarda-el-token)).
- Opcional: la CLI de Orca, solo para responder a un agente (`send`).

### Instalación

```sh
orca plugin install overmind-swarm/curiabots-orca-plugin
```

Orca instala el tag `vX.Y.Z` más reciente y te enseña los permisos que pide el plugin; apruébalos para activarlo. La clave del plugin es `overmind-swarm.curiabots`. Para actualizar: `orca plugin update overmind-swarm.curiabots`; para quitarlo: `orca plugin uninstall overmind-swarm.curiabots` (o Ajustes → Plugins).

#### Permisos y para qué

| Permiso | Para qué |
|---|---|
| `workspace:read` | Listar tus proyectos (para elegir cuáles puede usar una vinculación) y enterarse de que se crea o se borra un workspace (para mantener la lista al día en el modo *Permitir todos los proyectos*). |
| `workspace:create` | Crear el worktree de un job, solo en los proyectos que permitiste (o, si activas *Permitir todos los proyectos*, en los que Orca lista). |
| `agent:launch` | Arrancar el agente (Claude Code, Codex...) en ese worktree con la instrucción. |
| `agent:read` | Saber cuándo el agente trabaja, espera o termina. |
| `terminal:read` | Leer un extracto acotado de la salida de la terminal del job para los avisos y `read_output`. |
| `terminal:send` | Cerrar la terminal de un job (`stop`). Las respuestas usan la CLI de Orca porque la API del plugin no puede escribir en terminales fuera del worktree activo. Tras una actualización Orca ya no deja al plugin cerrar las terminales que abrió antes; entonces `stop` cierra la terminal de ese job (solo esa) con `orca terminal close`, o responde con un error y deja el job en marcha. |
| `secrets:own` | Guardar el token de vinculación en el fichero cifrado de Orca para este plugin. |
| `storage:own` | Guardar el identificador de instalación, las vinculaciones, los jobs y la cola de avisos pendientes. |
| `settings:own` | Leer los ajustes del plugin. |

**No** pide automatizaciones y nunca recibe comandos de shell desde la nube: solo entiende nueve comandos (`start_job`, `get_job`, `read_output`, `send`, `stop`, `remove_workspace`, `add_project`, `read_transcript`, `read_transcript_entry`; `add_project` solo si lo activas, ver [Añadir un proyecto](#añadir-un-proyecto), y los dos últimos solo si permites el historial, ver [Historial de los jobs](#historial-de-los-jobs)). `remove_workspace` borra el worktree de un job, y solo ese (nunca el checkout principal del repositorio), con `orca worktree rm`; la app de CuriaBots solo lo envía cuando pulsas «Eliminar» en la pantalla del job y confirmas (como `start_job` y `send`, el plugin confía en el servicio de CuriaBots vinculado para esto: no puede comprobar la confirmación por sí mismo). Sin «forzar», Orca se niega a borrar un worktree con cambios sin confirmar, y la rama local se conserva salvo que Orca demuestre que está integrada.

### Vincular un agente

1. En CuriaBots abre la skill **Orca** de tu agente y elige **Vincular un Orca**. Obtienes un código de un solo uso que caduca en 10 minutos.
2. En Orca abre el panel **CuriaBots** (barra lateral derecha), pega el código, pon un nombre a este ordenador si quieres y pulsa **Vincular**.
3. En **Proyectos permitidos** marca los proyectos en los que puede trabajar esa vinculación. Por defecto no hay ninguno: una vinculación sin proyectos no puede lanzar jobs. La decisión se toma aquí, en tu máquina. Mientras no haya ninguno, la sección aparece desplegada con un aviso y un botón **Elegir proyectos**. Con proyectos elegidos puede plegarse; su título sigue diciendo cuántos y cuáles (o *Todos*).

La tarjeta muestra como título el nombre del agente y, si el servicio lo envía, el nombre que diste a la vinculación en CuriaBots.

Puedes vincular varios agentes al mismo Orca (cada vinculación tiene su token, sus proyectos y su conexión, y solo ve sus propios jobs) y un agente a varios Orca. La barra de estado muestra `CuriaBots: online`, `linked`, `offline` o `unlinked`.

#### Permitir todos los proyectos

Cada vinculación tiene un interruptor, **Permitir todos los proyectos**, **desactivado por defecto**. Al activarlo, el agente puede lanzar trabajo en **cualquier** proyecto Git que liste Orca (local y SSH), incluidos los que añadas después, en vez de solo los marcados. El panel avisa al activarlo: el agente podrá lanzar trabajo en cualquier proyecto de este Orca, incluidos repos con acceso a producción.

- No entran las carpetas que no son proyectos Git ni los proyectos que **ocultaste** en Orca (ocultar es tu forma de decir «aquí no trabajo»). Un proyecto oculto se puede permitir marcándolo en la lista explícita.
- El servicio recibe la lista en `hello` y en `projects`, igual que con la lista explícita.
- **Cómo se mantiene la lista al día:** el plugin relee la lista de proyectos de Orca cuando se crea o se borra un workspace y cada 60 segundos (un proyecto añadido sin workspace no genera evento), y envía un `projects` nuevo solo si la lista cambió. Además `start_job` comprueba el proyecto contra la lista viva de Orca en ese instante, así que un anuncio desfasado nunca amplía lo que se puede lanzar, y un proyecto que no esté en `project.list` (una ruta, una carpeta, uno oculto, el id de otro host) se rechaza siempre. Si Orca no puede listar proyectos, `start_job` falla con `orca_unavailable` y se conserva la última lista anunciada.
- Al desactivarlo se vuelve a tu lista explícita, que se conserva intacta. Las vinculaciones hechas con 0.1.x cargan con él desactivado.

### Añadir un proyecto

Tu agente puede pedir a este Orca que clone un repositorio Git y lo añada como proyecto (`add_project`, desde 0.9.0). Está **desactivado** salvo que actives dos cosas, las dos en este ordenador:

1. El ajuste **Clone folder for new projects**: ruta absoluta de una carpeta que exista. Cada clon va a una carpeta nueva directamente dentro de ella.
2. El interruptor **Permitir añadir proyectos** de la vinculación (apagado por defecto; solo se puede encender con la carpeta válida). Al cambiarlo la vinculación se reconecta para que CuriaBots lo sepa al momento.

Lo que impone el plugin, pida lo que pida el servicio:

- Solo URLs `https://` y SSH (`git@host:ruta`, `ssh://`), sin credenciales dentro y con un host público: este ordenador, las redes privadas, las direcciones de enlace local (como un servicio de metadatos en la nube) y los nombres solo locales (`localhost`, `*.local`, `*.internal`, nombres de una sola etiqueta) se rechazan. El host de todas las formas (también `git@host:` y `ssh://`) se normaliza antes, así que `0x7f.0.0.1` cuenta como `127.0.0.1`. Los nombres no se resuelven: no se detecta un nombre público que apunte a una dirección privada, ni una primera redirección https hacia ella (git la sigue por los repositorios renombrados). `file://`, rutas locales, `git://`, `http://`, `ext::` y el resto se rechazan, y git se ejecuta con solo los transportes https y ssh permitidos (también para lo que redirija el clon), sin submódulos y sin preguntar nunca. Se anulan todos los filtros que tengas configurados (git-lfs, git-crypt…) durante el checkout: si no, un repositorio podría mandar a git-lfs a cualquier servidor. Los ficheros LFS quedan como punteros; ejecuta `git lfs pull` tú si confías en él. El clon usa las credenciales de git de este ordenador; no se envía ninguna.
- El servicio nombra como mucho **una carpeta** (`directory`, por defecto el nombre del repositorio), nunca una ruta: sin `/`, sin `..`, sin punto inicial. Un enlace simbólico en el destino se rechaza, y el resultado tiene que resolverse dentro de la carpeta de clonado.
- Clona en una carpeta temporal y la renombra al final: un fallo o un timeout (80 s, tras los que se matan git y todos los procesos que lanzó) no deja nada. Un clon cada vez. No hay más límite de tamaño que lo que se descargue en 80 s.
- Si esa carpeta ya tiene el mismo repositorio (mismo `origin`), solo lo vuelve a registrar (idempotente); otro repositorio o una carpeta cualquiera es `conflict` y no se toca nada. La configuración de la carpeta existente se lee como texto: no se ejecuta git en ella.
- Registra el clon con `orca repo add --path <carpeta> --kind git --json` (una ruta ya registrada no es un error).
- Quién autoriza el proyecto nuevo para trabajos depende del interruptor **Autorizar automáticamente los proyectos añadidos** de la vinculación (desde 0.11.0; aparece bajo *Permitir añadir proyectos*, **activado por defecto**, también en vinculaciones anteriores):
  - **Activado:** confirmar la tarjeta en CuriaBots es la autorización. El proyecto queda autorizado como con el botón **Autorizar** del panel y, si *Permitir todos los proyectos* está desactivado, marcado en la lista de **esta** vinculación (las demás no cambian; con *Permitir todos los proyectos* activado tu lista explícita se queda como está y el proyecto autorizado entra). Se pueden lanzar trabajos en él al momento. La autorización es la misma que la de **Autorizar**, así que vale para todas las vinculaciones: una con *Permitir todos los proyectos* activado también lo incluye, aunque su propio interruptor esté desactivado. Si Orca no lista el proyecto justo después de añadirlo, no se autoriza y espera en el panel (falla cerrado). `hello` anuncia `project.add.auto_allow`, así la tarjeta lo indica. Como con `remove_workspace`, el plugin confía en el servicio CuriaBots vinculado para esa confirmación: no puede comprobarla por sí mismo. Esto sustituye la garantía de versiones anteriores de que un repositorio que pidió el bot nunca se ejecuta sin una decisión en este equipo: el contenido del repositorio (hooks, configuración del agente) llega sin revisión local. Desactiva el interruptor para conservar esa garantía.
  - **Desactivado:** la cuarentena de antes. El proyecto nuevo **no queda permitido** en ninguna vinculación, **ni siquiera con Permitir todos los proyectos**: el panel lo muestra en *Proyectos añadidos por tu agente* hasta que lo **Autorices** ahí o lo marques en la lista de una vinculación. Todo lo que esté dentro de la carpeta de clonado espera también esa aprobación, aunque se pierda el almacenamiento del plugin: falla cerrado y la vuelve a pedir. Desactivarlo no retira los proyectos ya autorizados, y un proyecto que sigue esperando no se autoriza por volver a añadirlo después.
  - Al cambiarlo la vinculación se reconecta para que CuriaBots lo sepa al momento. *Permitir todos los proyectos* es un interruptor aparte y no cambia.
- La respuesta dice si el proyecto queda `allowed` en esta vinculación y nunca lleva rutas locales.

CuriaBots te pide confirmar cada petición en una tarjeta antes de que llegue a Orca. Aún no se admite: hosts SSH de Orca, ni añadir una carpeta que no sea un repositorio Git.

### Desvincular

Pulsa **Desvincular** (dos veces, para confirmar) en el panel. Se borra el token, se avisa a la skill y los agentes que ya corren en Orca se quedan como están. Las demás vinculaciones no se tocan. Si desvinculas desde CuriaBots, la vinculación aparece como *revocada* y puedes quitarla.

**Desinstalar el plugin no desvincula.** Orca no emite ningún evento de desinstalación para los plugins (el `deactivate` del worker también corre en cada reinicio, desactivación y actualización, así que no distingue una cosa de otra), y desvincular ahí rompería las actualizaciones. Tras `orca plugin uninstall` la vinculación sigue activa en CuriaBots y aparece como *desconectada*: desvincúlala desde la pantalla de CuriaBots para revocarla. Para irte limpio, pulsa **Desvincular** en el panel y después desinstala. El token no se rota en caliente: desvincula y vuelve a vincular.

### Dónde se guarda el token

- Con almacén de claves (`os-keyring`) el token va siempre a los secretos cifrados de Orca.
- **Sin él** (típico de `orca serve` en un servidor sin escritorio: Linux sin gnome-keyring/libsecret ni KWallet) el panel **se niega a vincular** y explica cómo habilitar un llavero. Instala y desbloquea uno y reinicia Orca.
- Los avisos pendientes de confirmación del servicio (una cola de 500 como máximo por vinculación, con las últimas líneas de salida del agente) permanecen en el almacén privado del plugin hasta que se confirman.
- Avanzado y bajo tu responsabilidad: el ajuste **Allow token without keyring** guarda el token en el almacén privado del plugin, sin cifrar. El panel y la barra de estado muestran entonces un aviso permanente *token stored without a keyring*.

### Ajustes

| Ajuste | Por defecto | |
|---|---|---|
| Service URL | `https://api.curiabots.com/skills/orca` | Solo para probar otro servidor. Solo https (http para `localhost`). Se aplica a las vinculaciones que hagas después. |
| Orca CLI path | vacío | Ruta absoluta de la CLI de Orca. Vacío = detectarla. En Linux el `orca` del `PATH` puede ser el lector de pantalla de GNOME, así que el plugin prueba antes `~/.config/orca/linux-orca-cli-shim/orca` y solo acepta un candidato si `status --json` responde como Orca. |
| Clone folder for new projects | vacío | Ruta absoluta de una carpeta existente donde clona `add_project`. Vacío = añadir proyectos está desactivado en todas las vinculaciones. Ver [Añadir un proyecto](#añadir-un-proyecto). |
| Allow token without keyring | desactivado | Ver arriba. |

### Cómo funcionan los jobs

- `start_job` crea un worktree en un proyecto permitido (los marcados, o cualquiera listado con *Permitir todos los proyectos*) y arranca el agente con la instrucción. Es idempotente por id de job y nunca crea un segundo worktree para el mismo id.
- Los cambios de estado se notifican cuando se mantienen 5 segundos, con las últimas líneas de salida (máx. 4 KiB). Los avisos esperan en una cola local, sobreviven a reinicios y se reenvían hasta que el servicio los confirma.
- Comandos en segundo plano de Copilot CLI (0.15.0): Copilot termina su turno mientras un comando largo sigue en segundo plano y empieza otro turno cuando acaba. Para que un mismo trabajo dé un solo aviso de fin de turno, el plugin retiene el fin de turno de Copilot mientras la sesión de Copilot del job (su `events.jsonl` en este ordenador) tenga comandos en segundo plano en marcha. Lo vuelve a mirar cada 15 segundos y lo notifica como muy tarde 30 minutos después de que el agente se parara. Solo ocurre si permitiste a CuriaBots leer el historial del job; si no, el aviso puede repetirse. De esa sesión solo se lee cuántos comandos siguen en marcha: nada de ella se envía ni se registra. Las preguntas, los permisos y los fallos se notifican como antes. Si la sesión no se puede leer, el fin de turno se notifica como antes.
- `send` (responder a un agente) se acepta si el agente espera una respuesta, terminó su turno o está trabajando (los agentes verificados: Claude Code, Codex y OpenCode; cada uno recibe el mensaje como si lo escribieras tú y pulsaras Enter, y lo toma en ese turno o al acabarlo, según su CLI; los demás, como Gemini CLI, cuya shell interactiva puede llevarse lo que se teclea, o Copilot CLI, cuyo diálogo de confianza de carpeta Orca no protege del Enter, quedan fuera hasta verificarlos; mientras trabaja, el texto va siempre con Enter, una `option` se rechaza y no se escribe nada si Orca ve un diálogo en pantalla), nunca ante un permiso (esos los resuelves en Orca), y solo si la CLI de Orca confirma que la terminal sigue ejecutando ese agente. El plugin anuncia `send.working` (y, desde 0.8.0, un `send.working:<agente>` por cada agente que acepta a mitad de turno) en `hello` para que el servicio nunca envíe en `working` a un plugin más antiguo.
- Límites (0.7.0): **tú** eliges cuántos jobs corren a la vez en CuriaBots, por vinculación de Orca y por agente (0 = sin límite); el plugin obedece el número que anuncia el servicio y recoge un cambio al instante, sin reconectar. Bajarlo nunca para un job en marcha: solo rechaza los nuevos con `limit_reached`. Un job cuenta mientras arranca, trabaja, espera tu respuesta o está inactivo, y no está archivado (CuriaBots archiva los inactivos que nadie toca en días: siguen en Orca pero liberan su hueco). Antes de la 0.7.0 el plugin limitaba a 5 por vinculación y 10 en total por su cuenta, pidiera lo que pidiera el servicio: actualiza para usar un límite mayor. Si el servicio no anuncia nada, el valor por defecto es 5 por vinculación.
- Si Orca no puede arrancar el agente pedido (no está instalado o está desactivado en sus ajustes), `start_job` responde `agent_unavailable` con los agentes que sí puede arrancar, en lugar de un error genérico (0.8.1).
- Eliminar un trabajo (`remove_workspace`) sin forzar pregunta antes a git si su worktree tiene cambios sin confirmar; si los tiene, responde `has_changes` y no toca nada, ni el agente (0.9.1). Antes se paraba el agente y luego Orca lo rechazaba.
- Un trabajo cuyo worktree Git ya no registra (un borrado anterior que no pudo terminar, un `git worktree prune`...) se puede eliminar (0.11.1). Antes Orca lo rechazaba con «Worktree is no longer registered with Git but its directory remains». El plugin comprueba antes, en este ordenador, que la carpeta sobrante es exactamente ese worktree (no es un enlace simbólico; su `.git` es un fichero que apunta a `<repo>/.git/worktrees/<nombre>`, esa entrada ya no existe y el repositorio sigue ahí; la ruta es la del id exacto de Orca) Git ya no puede saber qué hay en esa carpeta sin confirmar, así que sin forzar la respuesta es `has_changes` y no se para ni se borra nada; forzando, el plugin se lo pide a Orca con `--force` y sin `--delete-branch`, que borra solo esa carpeta y los registros de Orca, nunca la rama. Si ya no queda carpeta (solo los registros de Orca), no hace falta forzar. Si algo no se puede comprobar, no se borra nada. Si Orca no puede terminar de borrar la carpeta (ficheros de otro usuario, por ejemplo creados por Docker), la respuesta dice que la borres a mano y vuelvas a eliminar el trabajo.
- Títulos de issue (0.12.0): en un job sobre una issue, CuriaBots envía `issue_url` con `start_job`. Si es una URL `https://github.com/<owner>/<repo>/issues/<n>` o `/pull/<n>`, el plugin lee el título con la CLI de GitHub en este ordenador, con tu propio login de `gh`, mientras Orca crea el worktree, y lo devuelve como `issue_title` para que CuriaBots nombre el job con él. Ejecuta `gh api --hostname github.com --method GET repos/<owner>/<repo>/issues/<n> --jq .title` sin shell, construido solo con el owner, repositorio y número validados, sin preguntas, ignorando `GH_HOST`/`GH_REPO` y con 10 s de límite. gh se busca en el `PATH` y luego en `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/home/linuxbrew/.linuxbrew/bin` y `/snap/bin`. El título se recorta a una línea de 120 caracteres sin caracteres de control ni invisibles, se guarda con el job (un `start_job` idempotente y `get_job` lo devuelven otra vez) y nunca va a los logs. Sin gh, sin login, sin acceso al repositorio, si vence el límite o con otro host el job arranca igual, sin `issue_title`, y CuriaBots mantiene su propio nombre (`owner/repo#N` o el título del bot). Solo se envía el título, nunca el cuerpo de la issue; ten en cuenta que puede ser el título de una issue de un repositorio privado que puedes leer. `hello` anuncia `start_job.issue_title`. Los plugins anteriores ignoran `issue_url`.
- `usage` (0.10.0): cuánto ha consumido de su plan cada cuenta de agente de este Orca (por proveedor: plan y ventanas como 5 h, semana o mes, con porcentaje y hora de reinicio), leído de `orca account list --json`. Solo esos números salen de la máquina: nunca emails, ids de cuenta ni organizaciones. `hello` anuncia `usage`.
- Reinicios de Orca (0.13.0): cuando Orca se reinicia o reconecta sus terminales, los agentes siguen funcionando, pero cada terminal recibe un id nuevo. El plugin sigue al agente de cada trabajo con su id nuevo: busca en el worktree del propio trabajo la misma sesión del agente o, si no la encuentra, el único agente del mismo tipo. Si hay dos candidatos, u Orca no responde, no cambia nada. Un trabajo solo se da por `stopped` cuando en su worktree no queda ni su terminal ni un agente que encaje, y nunca durante el primer minuto tras arrancar el plugin, mientras Orca puede estar restaurando sus terminales. Los trabajos que una versión anterior cerró así por error se recuperan en cuanto vuelve a verse en marcha la misma sesión del agente, si CuriaBots lo acepta (`job.resume` en `welcome`): CuriaBots recibe su estado actual, marcado como `resumed`. Un trabajo que paraste desde CuriaBots no vuelve nunca: desde 0.13.0 el plugin lo anota, y en los registros anteriores, donde solo CuriaBots lo sabe, CuriaBots responde `resume_refused` y el plugin deja de seguir ese trabajo para siempre. Un agente del mismo tipo con otra sesión (uno que abriste a mano) nunca se toma por el del trabajo.
- Los agentes que abres a mano en Orca no se muestran nunca a CuriaBots.

### Historial de los jobs

Desde 0.14.0 puedes revisar en CuriaBots todo lo que hizo el agente de un job: tu instrucción, sus respuestas y resúmenes de razonamiento, cada llamada a herramienta con su entrada y su salida, preguntas, compactaciones y errores. Cada vinculación tiene un interruptor, **Permitir que CuriaBots lea el historial de los jobs**, **apagado por defecto**.

- **De dónde sale.** El propio CLI del agente ya guarda la conversación en este ordenador: Claude Code en `~/.claude/projects` (y en la carpeta de cada perfil de Orca, `~/.config/orca/claude-profiles/*/home`), Codex en `~/.codex/sessions`, Copilot CLI en `~/.copilot/session-state` y OpenCode en `~/.local/share/opencode/opencode.db`. El plugin solo lee las sesiones de ese agente cuya carpeta de trabajo es exactamente el worktree del job y que empezaron después del job. Nunca toma una ruta de la nube, e ignora un fichero que enlace fuera de esas carpetas. El historial de un job en otro host (SSH) está en ese ordenador, así que no está disponible.
- **Cuándo se lee.** Solo cuando abres el historial de un job en CuriaBots. El plugin lee una página (hasta 200 entradas, ≤ 200 KiB) y la envía. **CuriaBots no lo guarda** y tu agente no tiene ninguna herramienta para leerlo. Con el interruptor apagado no se lee nada.
- **Qué no sale del ordenador.** Los registros internos del CLI (prompt de sistema, datos de la cuenta, hooks, uso de tokens) solo se cuentan. Los secretos detectados se sustituyen por `[secret hidden: <tipo>]` **antes** de enviar nada: claves de proveedores de nube y de IA, tokens de GitHub, Slack y Stripe, JWT, claves privadas, cabeceras `Authorization`, URLs con credenciales y asignaciones `*_KEY`, `*_TOKEN`, `*_SECRET` o `PASSWORD` con un valor de aspecto aleatorio. La detección por patrones puede dejar pasar un secreto sin forma reconocible. Para ver un valor oculto, abre la sesión en Orca.
- **Los huecos se ven.** El razonamiento cifrado, las imágenes, los registros que el plugin no puede leer y los tipos de registro que no conoce aparecen donde ocurren; nunca se descartan en silencio. Un campo largo se recorta a 16 KiB y se puede leer entero.
- **Cuánto tiempo.** Mientras el CLI conserve sus ficheros (Claude Code los limpia a los 30 días por defecto) y el plugin conozca el job (los vivos y los últimos 200 cerrados por vinculación). CuriaBots nunca borra los ficheros de tu CLI.
- `hello` anuncia `transcript.read:<agente>` para Claude Code, Codex, Copilot CLI y OpenCode solo con el interruptor encendido. Encenderlo o apagarlo reconecta la vinculación.
- **Velocidad (0.14.1).** Encontrar el worktree del job obliga a pedirle a Orca todos los worktrees, lo que es lento cuando hay muchos, así que el plugin recuerda en memoria la carpeta del worktree de cada job tras la primera página. Solo la usa mientras el job conserva ese worktree y la carpeta sigue existiendo, y la olvida cuando Orca elimina el worktree. Cada página deja en el log cuánto tardó, nunca lo que leyó: `transcript.page ... path_ms=… read_ms=… total_ms=… path_cached=true|false`.

### Diagnóstico

```sh
orca plugin logs overmind-swarm.curiabots
```

Los logs contienen solo identificadores, tamaños y estados: nunca el token, el código, la instrucción, la salida del agente ni su historial. Líneas típicas: `online`, `closed close_code=...`, `reconnect.scheduled`, `start_job.rejected reason=project_not_allowed`, `send.refused`.

- *Desconectado, reintentando*: el plugin reconecta con esperas crecientes (de 1 s a 5 min). Revisa la red.
- *Token rechazado*: la vinculación se revocó en el servicio. Desvincula y vuelve a vincular.
- *Plugin demasiado antiguo*: actualízalo.

### Qué contiene un aviso

El `excerpt` de un aviso `job.status` (y de `get_job`) es solo la última salida relevante del agente, de hasta 40 líneas y 4 KiB: sin banner, sin el eco del prompt, sin spinners, contadores ni pies de pantalla. Un aviso no se repite si el estado y el excerpt son iguales una vez ignorados duraciones, contadores, horas y spinners.

Si el agente muestra un selector numerado (preguntas y permisos de Claude Code), un aviso `waiting_user` (y `get_job`) incluye `options: [{n, label}]` (n de 1 a 9, label de hasta 120 caracteres). La fila de texto libre de Claude Code (`Type something.`) no es una de ellas, así que los números pueden saltarla (`1, 2, 4`): su dígito no elige nada, sino que mete el cursor en un campo de texto donde cada dígito posterior se escribe como texto. Un cambio de opciones cuenta como novedad.

### Responder: `send`

`send` admite exactamente uno de `text` (con `enter`) u `option` (entero de 1 a 9). Una `option` escribe solo ese dígito, sin Enter, y elige esa opción en un selector; se rechaza (`invalid_args`, con `details.options`) si ese número no es una de las opciones en pantalla. Si el cursor está en el campo de texto libre, el plugin primero lo saca con la flecha arriba, y rechaza (`forbidden`) si no sale. Después del dígito vuelve a leer la pantalla: un cursor que acabó en un campo de texto se saca y se informa (`forbidden`), nunca se toma por respuesta. Si tras aceptar una opción sigue en pantalla el mismo selector, el agente no la tomó: otra opción para ese selector se rechaza (`forbidden`, hay que responderlo en Orca) hasta que el agente sale de `waiting`, de modo que la misma pregunta nunca se responde en bucle. Escribir texto en un selector no es fiable: si la CLI de Orca responde `agent_prompt_blocked`, el plugin no reintenta y devuelve `needs_option` con `details.options` (las opciones detectadas, posiblemente vacías). Cualquier otro fallo de la CLI se traduce a un código del contrato con un mensaje útil; el código de la CLI va al log como `error_code`.

## Plataformas probadas

| Plataforma | Estado |
|---|---|
| Linux (Ubuntu, GNOME), Orca 1.4.267 de escritorio | Probado, incluido un agente real lanzado, respondido y parado |
| macOS (Keychain) | Se espera que funcione, **por validar** |
| Windows (DPAPI) | Se espera que funcione, **por validar**; responder (`send`) necesita una ruta de CLI que `execFile` pueda ejecutar |
| `orca serve` sin escritorio | **Por validar**; necesita almacén de claves o el ajuste opcional |

### Limitaciones

- Todavía no se puede elegir el modelo del agente desde la nube: la API del host no tiene parámetro de modelo, así que el agente usa el suyo por defecto.
- El job corre en el Orca que tiene el proyecto; si ese ordenador está apagado, no corre nada.
- Las respuestas y los extractos son solo texto.

### Desarrollo y releases

Ver la sección *Development* y *Releases* arriba. Licencia MIT, ver [LICENSE](LICENSE).
