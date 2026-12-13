# Deploying Account Manager to your own domain

Oracle Cloud Always Free VM running the app in Docker, exposed through a
Cloudflare Tunnel. No open ports, no public IP, no certificate to renew.

```
browser ──https──▶ Cloudflare edge ──tunnel──▶ cloudflared ──▶ app:3000
                    (your-domain.com)           (on the VM, outbound only)
```

## Why this shape

The app is a stateful Node process, not a static site: `better-sqlite3` is a
native module writing a real file in WAL mode, and sessions live in that same
database. It needs a persistent disk and a long-running process, which rules out
Workers/Pages-style hosting without rewriting the data layer onto D1.

The tunnel is what makes the Oracle side easy. OCI has two independent firewalls
— the VCP security list *and* iptables rules baked into the stock Ubuntu image —
and the usual first-deploy failure is opening one but not the other. An
outbound-only tunnel needs neither, and never exposes the VM's IP to scanners.

## 1. Create the VM

Oracle Cloud → Compute → Instances → Create.

- **Shape**: Ampere A1 (`VM.Standard.A1.Flex`), 2 OCPU / 12 GB. Oracle reportedly
  cut the Always Free A1 allowance from 4/24 to 2/12 in June 2026, so ask for
  2/12 — the app needs a fraction of it either way.
- **Image**: Ubuntu 24.04 (ARM64 build — it must match the shape).
- **SSH keys**: upload your public key, or download the generated one *before*
  creating — it cannot be retrieved afterwards.
- **Networking**: assign a public IPv4. The tunnel does not need one — nothing
  inbound ever reaches the app — but you still need a way to SSH in and
  administer the box. Port 22 with key-only auth is the normal answer; the
  alternative (no public IP, reaching it through OCI Bastion or the serial
  console) makes routine maintenance painful for no real gain here.
- If you hit `Out of capacity` (common for A1 in busy regions), either retry on a
  schedule or fall back to the AMD `VM.Standard.E2.1.Micro`. That shape works,
  but at 1 GB RAM you should build the image elsewhere and `docker load` it —
  `vite build` will not fit.

If you already created the instance without a public IP, add one: instance →
Resources → Attached VNICs → the primary VNIC → IPv4 Addresses → **⋮** on the
private IP row → Edit → Public IP Type → Ephemeral.

## 1a. Connect

```bash
ssh -i ~/path/to/private-key ubuntu@<public-ip>
```

`ubuntu` is the default user on Oracle's Ubuntu images. The `10.0.0.x` address
shown alongside is the private IP — reachable only inside the VCN.

Add swap regardless; SQLite and the Node build are both happier with it:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile
sudo mkswap /swapfile && sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## 2. Install Docker

```bash
sudo apt-get update && sudo apt-get install -y ca-certificates curl git
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] \
  https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker $USER && newgrp docker
```

## 3. Create the tunnel

In **Cloudflare Zero Trust → Networks → Tunnels → Create a tunnel** (Cloudflared):

1. Name it `account-manager`. Copy the **token** from the install command shown —
   that single value is all the VM needs.
2. Under **Public Hostnames**, add:
   - Subdomain: *(blank)* · Domain: `your-domain.com` · Path: *(blank)*
   - Service: `HTTP` → `app:3000`

   `app` is the compose service name; cloudflared resolves it on the compose
   network. The DNS record in your zone is created for you — do not add one by
   hand.

## 4. Deploy

```bash
sudo mkdir -p /opt/account-manager && sudo chown $USER /opt/account-manager
git clone https://github.com/<your-github-user>/account-manager.git /opt/account-manager
cd /opt/account-manager/deploy
cp .env.example .env && chmod 600 .env
$EDITOR .env          # TUNNEL_TOKEN + SEED_* are required
docker compose up -d --build
docker compose logs -f
```

The first build compiles `better-sqlite3` from source for ARM64 and takes a few
minutes. On first start the app creates and seeds the database inside the
`am-data` volume with a single owner account (`SEED_OWNER_EMAIL`, `SEED_OWNER_PASSWORD`).
Everything else arrives through the integrations or is typed in.

Your domain should now serve the app over HTTPS.

### Set the passwords before you start

`SEED_OWNER_EMAIL` and `SEED_OWNER_PASSWORD` are read **only** when the
database is first created. The app now refuses to start in production if they
is unset, rather than seeding the default that is written down in the repo.
To change a password afterwards, do it in the app — editing `.env` later has no
effect.

## 4a. The AI agent (optional)

**הלהקה → יועץ קמפיינים** asks an AI agent whether the band's ad spend was worth it. It
reaches that agent **over SSH**, not over an HTTP API: the agent is a command-line tool on a
machine where it is already logged in, and the app opens a session, writes the prompt to its
stdin and reads the answer back.

The point is the credential. An API key would have to live in `deploy/.env` and be sent on every
call; instead the app holds an SSH key that opens **one fixed command** on an account that can do
nothing else, and the AI login stays on the agent host where a person put it. Skip this whole
section and the tab reports itself as unconfigured — nothing else changes.

The agent can be any machine reachable from the VM. Running it on the VM itself is the simplest
and the only one that is always up, so that is what follows.

```bash
# On your own machine — a key of its own, so it can be revoked without touching anything else.
ssh-keygen -t ed25519 -f ~/.ssh/am-agent -C 'account-manager-agent' -N ''
ssh-keygen -lf ~/.ssh/am-agent.pub          # note the fingerprint
scp ~/.ssh/am-agent.pub ubuntu@<public-ip>:  # the .pub half only — never the other one
```

The VM side is one script, `deploy/setup-claude-agent.sh`:

```bash
# On the VM, from the checkout in step 4.
cd /opt/account-manager
sudo deploy/setup-claude-agent.sh --pubkey ~ubuntu/am-agent.pub
```

It creates the `aiagent` account, installs Claude Code under it, installs the forced command
(below) as `/home/aiagent/bin/am-agent` owned by root, creates the mode-600 env file the login
token goes in, appends the public key restricted to that one command, and prints the host key to
pin. Re-running it is how you update the wrapper or Claude Code later; nothing it does a second
time disturbs the agent's login. `--skip-install` leaves the CLI alone, `--user` puts the agent
somewhere other than `aiagent`.

Doing it by hand is the same three steps: `adduser --disabled-password --gecos '' aiagent`,
`sudo -u aiagent -H bash -c 'curl -fsSL https://claude.ai/install.sh | bash'` — the native
installer, which publishes a linux-arm64 build for the Ampere shapes and updates itself in the
background — and the `command="…"` line from the script in `/home/aiagent/.ssh/authorized_keys`.

### Log the agent in

This is the one step that cannot be scripted, and the credential the whole SSH shape exists to
keep off the app's side. Claude Code needs a Pro, Max, Team or Enterprise plan.

**A token, for a box nobody watches.** On your own machine, where a browser exists:

```bash
claude setup-token          # prints a one-year OAuth token; it is not saved anywhere
```

Then on the VM, uncomment the line in `/home/aiagent/.config/am-agent/env` and paste it in:

```
CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat…
```

It expires a year out with nothing to warn you, so put the date in the calendar the app already
syncs. Nothing else on the VM reads that file — the app's container cannot, and neither can the
`ubuntu` account.

**Or interactively, on the VM**, which leaves the credential in `/home/aiagent/.claude` instead:

```bash
sudo -u aiagent -i
claude                      # press c for the URL, open it on your own machine,
                            # paste the code back at "Paste code here if prompted"
```

The browser cannot reach the VM's callback server over SSH, which is exactly the case that
paste-the-code flow is for. A login made this way expires too, and warns about it at the start of
an interactive session — which on this account nobody ever starts. That is the argument for the
token.

`ANTHROPIC_API_KEY` also works and bills the API rather than the plan; set it in the same env
file if that is what you want. Do not set it by accident, since it outranks the login.

### What the app's key actually runs

`deploy/claude-agent.sh`, installed as `/home/aiagent/bin/am-agent`. sshd runs it in place of
whatever the caller asked for and puts the request in `SSH_ORIGINAL_COMMAND`, which the wrapper
**matches but never executes** — so the two branches below are the entire surface a holder of
that key has:

- a request ending in `--version` runs `claude --version`. This is the probe behind
  **בדיקת חיבור**, and the reason for the wrapper: pinned directly to `claude -p …`, a version
  check instead spends a full analysis on an empty prompt and answers with a parse error a
  minute later.
- anything else pipes stdin — the prompt, as `agentClient.ts` sends it — into
  `claude -p --output-format json --tools "" --strict-mcp-config --no-session-persistence`.

`--tools ""` is the part worth keeping. The advisor's prompts carry campaign names and ad copy
this app collected from Meta, and an agent summarising that text has no business also holding
Bash and Edit on the VM the app runs on; `--strict-mcp-config` with no config keeps a stray MCP
server out of an unattended run for the same reason. The wrapper also caps the prompt at 1 MB
and stops the run at 110 s (290 s with the Meta tools below), under the app's own 300 s ceiling,
so an overrun comes back as a message rather than as a dropped connection.

It is a **copy**, owned by root: a `git pull` on the VM does not change what the key can run, and
the agent account cannot rewrite its own restriction. `sudo deploy/setup-claude-agent.sh` again
is what installs a new version.

### Optional: Meta's Ads Manager connector, read tools only

The advisor's prompt carries campaign-level figures from the app's own Meta sync. Meta's official
MCP server goes a level below — ad sets, ads, audiences, conversions, the pixel — and the advisor
can use it to check what the extract cannot show. It is **off** until the wrapper is told which of
its tools are reads, because the same server can also create, edit and switch on campaigns.

1. **Add and sign in to the server as the agent account**, once (§4a's login has to exist first):

   ```bash
   sudo -u aiagent -i
   set -a; . ~/.config/am-agent/env; set +a        # only if the login is a setup-token
   claude mcp add --transport http --scope user meta-ads https://mcp.facebook.com/ads
   claude                                          # /mcp → meta-ads → Authenticate
   ```

   The sign-in URL opens in a browser on your own machine; the page it ends on
   (`http://localhost:<port>/callback?…`) cannot load there, so copy its address and, from a
   second SSH session on the VM, `curl "<that address>"`. Keep the name `meta-ads` — the wrapper
   only knows that one — and do not answer "always allow" to any tool prompt in that session: a
   saved allow rule would let an unattended run call that tool too.

2. **List the read tools** — `/mcp` → meta-ads → View tools — and put the reporting ones in
   `/home/aiagent/.config/am-agent/env`, each by its full name, separated by spaces:

   ```
   AM_AGENT_META_TOOLS="mcp__meta-ads__<tool> mcp__meta-ads__<tool> …"
   AM_AGENT_META_URL=https://mcp.facebook.com/ads     # exactly what `claude mcp get meta-ads` shows
   ```

   Only tools that read: insights, lists, getters, diagnostics. Anything that creates, updates,
   duplicates, pauses, activates or deletes stays off the list. The wrapper refuses a wildcard or
   the bare server name — the list has to name tools one by one.

   A list that covers what the advisor's prompts ask for — ad set and ad settings and metrics,
   Meta's own recommendations and alerts, delivery errors, change history and audiences:

   ```
   AM_AGENT_META_TOOLS="mcp__meta-ads__ads_get_ad_accounts mcp__meta-ads__ads_get_ad_entities
     mcp__meta-ads__ads_get_field_context mcp__meta-ads__ads_get_opportunity_score
     mcp__meta-ads__ads_insights_performance_trend mcp__meta-ads__ads_insights_anomaly_signal
     mcp__meta-ads__ads_get_errors mcp__meta-ads__ads_account_get_activity_logs
     mcp__meta-ads__ads_get_ad_account_custom_audiences mcp__meta-ads__ads_get_creatives"
   ```

   Check each name against what `/mcp` lists — the server's tool names can change.

3. **Install the wrapper** that knows about it: `sudo deploy/setup-claude-agent.sh --skip-install`
   from the checkout (it leaves the login and the env file alone).

4. **Raise the app's ceiling** if `deploy/.env` still says `AGENT_TIMEOUT_MS=120000` — it has to
   be above the wrapper's 290 s, so `300000` — or set it in Settings → סוכן AI. Then
   **בדיקת חיבור** answers with a second line, `meta-ads: N read tools allowed`.

What the run gets is the one server, through a config the wrapper writes for that run
(`--strict-mcp-config` still keeps every other server out), and `--permission-mode dontAsk`, which
refuses any call not on the list. The prompt tells the agent the same — read, never change — and
to treat the app's extract as the authority on shows, tickets and money. A run that reads Meta
can outlast Cloudflare's 100 s; the tab then keeps waiting for the answer instead of showing the
524. To switch it off, comment `AM_AGENT_META_TOOLS` out again — no reinstall needed.

### The ticket check (web)

The advisor's «בדיקת כרטיסים» reads the show's page on the club's site. That run, and only that
run, gets `WebSearch` and `WebFetch` — no Meta server, no other tool — and its prompt holds only the
band's name and the show, so a web page with instructions in it has nothing in the run to reach.
It is on by default after `setup-claude-agent.sh --skip-install` installs the new wrapper;
`AM_AGENT_WEB=0` in the env file turns it off, and `AM_AGENT_WEB_TIMEOUT` (170 s) bounds it.
**בדיקת חיבור** says `web: ticket checks allowed` when it is on.

### Point the app at it

`setup-claude-agent.sh` prints the host key at the end; `ssh-keyscan -t ed25519 <the-agent-host>`
is the same thing by hand. The rest is filled in **in the app**, at **Settings → סוכן AI** — no
restart, and no private key in a file on the VM:

| Field | Value |
|-------|-------|
| שרת | `host.docker.internal` when the agent runs on the VM itself — the compose file maps that name to the host gateway |
| פורט | `22` |
| משתמש | `aiagent` |
| מפתח פרטי | the contents of `~/.ssh/am-agent` (the half **without** `.pub`), pasted whole |
| מפתח המארח | the `ssh-keyscan` output above, pasted as-is |
| הפקודה | `claude -p --output-format json` |

Leave הפקודה at its default. With a forced command in place it no longer decides what runs — the
wrapper does — and only its first word still matters, as what the probe asks for a version of.

The key is stored encrypted with `secret.key` (or `APP_SECRET_KEY`) rather than in the database
in the clear, and is never sent back to the browser — after saving, the page identifies it by its
fingerprint. **`secret.key` lives in the `am-data` volume beside the database and is covered by
the backup in §5**; restoring the database without it means pasting the key in again.

Setting `AGENT_SSH_*` in `deploy/.env` still works and is the fallback for any field left empty
in that form — useful for provisioning a VM from a script. `AGENT_SSH_KEY` there takes the whole
private key with its newlines written as `\n`:

```bash
awk 'BEGIN{ORS="\\n"} {print}' ~/.ssh/am-agent      # paste the output as AGENT_SSH_KEY=…
```

Then press **בדיקת חיבור** — on the סוכן AI page itself, or in Settings → חיבורים. It opens the
session and asks the agent its version, which tells you which half is broken far faster than a
failed analysis does. A green result and the tab is live.

Two things worth checking once, because they are the difference between this being safe and being
a shell on your VM handed to a web app:

```bash
ssh -i ~/.ssh/am-agent -o IdentitiesOnly=yes aiagent@<host> 'claude --version'
# → a version string: the probe works

ssh -i ~/.ssh/am-agent -o IdentitiesOnly=yes aiagent@<host> 'whoami' </dev/null
# → "am-agent: empty prompt on stdin". A username here means the forced command is missing
#   and that key is a shell on your VM.
```

and that the host key is actually pinned — with it empty the app refuses to connect in
production rather than trusting whoever answers the address. The סוכן AI page says so in as
many words when it is not.

## 4b. Claude Code for yourself on the VM

Separate from the agent account, and worth having: a `claude` you drive by hand on the box is the
fastest way to read logs, unpick a failed deploy or query the database in place. Install it under
your own account, not `aiagent` — that account's login belongs to the app.

```bash
# As ubuntu, on the VM.
curl -fsSL https://claude.ai/install.sh | bash
exec $SHELL -l          # picks up ~/.local/bin
claude                  # press c for the URL, open it on your machine, paste the code back
```

The A1 shape has RAM to spare for this. The 1 GB `E2.1.Micro` fallback from step 1 does not —
there, work from your laptop instead.

Two things to know before you let it loose in `/opt/account-manager`:

- **The deploy workflow does `git reset --hard`** on that checkout (see *Automatic deploys*).
  Tracked edits made there are dropped on the next deploy without asking. Change code on your
  own machine and push; keep the VM checkout for reading and for `docker compose`.
- **This box holds the live invoicing data.** `--dangerously-skip-permissions` is one keystroke
  away from an unreviewed `docker compose down -v`, which is the database. Not here.

### Give it the app's own data, read-only

The app's MCP server (`/mcp`, `app/README.md`) exposes the whole dataset as read-only tools, so
`claude` on the VM can answer questions against the real numbers instead of you pasting them in.
Create a key in **Settings → מפתחות API**, then:

```bash
claude mcp add --transport http account-manager https://your-domain.com/mcp \
  --header "X-API-Key: am_…" --scope user
claude              # /mcp shows the server as connected, or names the HTTP status if not
```

The URL is the public one even from the VM: the container publishes no port, so your domain
through the tunnel is the only way in. The key lands in `~/.claude.json` in the clear — revoke it
in the same settings page if the account is ever compromised, and give the VM its own key so
revoking it costs nothing elsewhere.

### Or connect claude.ai with just the address (OAuth)

claude.ai's **Add custom connector** window (and so the Claude apps) takes a name and a URL and
nothing else. For that, `/mcp` also speaks OAuth (`app/server/mcpOAuth.ts`):

1. Claude → **Customize → Connectors → Add custom connector**: any name, URL `https://your-domain.com/mcp`.
2. Claude opens the app's own approval page. Sign in with the **owner** account and pick
   «קריאה בלבד» (read only) or «קריאה ועריכה» (read and edit).
3. Claude gets a one-hour token it renews by itself for 30 days of use.

With «קריאה ועריכה» the connection also gets four narrow edit tools (scope `mcp:write`), each
changing one record per call; nothing else can be changed and nothing is deleted:

- `board_mark_not_show` — marks a board entry (a studio job, a rehearsal) as not a show, which
  takes it off the public board and the crew board. The entry stays in the books; `not_show: false`
  puts it back. `board_items` lists what is on the boards.
- `band_update_show_report` — a show's fee without/with VAT and its payment status (up to
  «התקבל»; the move to the band fund is still done in the app).
- `band_update_show_cost` — one cost line on a show's expense row.
- `band_set_crew` — who fills one role on a show (or not needed / empty).

A read-only connection does not see these tools at all, and API keys are always read-only. To
change a connection from one to the other, remove it in Claude and add it again.

Nothing to configure for the default setup. Optional `.env` settings:

- `MCP_PUBLIC_URL` — the address Claude was given, if the request's own host is not it.
- `MCP_OAUTH_REDIRECT_HOSTS` — extra hosts a code may be sent back to (comma-separated). claude.ai,
  claude.com and localhost are always allowed; nothing else is unless listed.
- `MCP_OAUTH=off` — switches the OAuth flow off; `/mcp` then takes API keys only.

To see or cut off a connection: `GET /api/mcp-oauth/clients` and `DELETE /api/mcp-oauth/clients/:id`
(owner only). Changing the owner's role away from owner also stops every token at once.

If Cloudflare Access is in front (§7), `/mcp` needs the bypass policy described there. Without it
Access answers with a 302 to its login page and the server shows as `failed` with an HTML parse
error rather than a clean 401.

## 4c. Google Calendar and price quotes

The app only ever reads the calendar, so the refresh token needs just `calendar.readonly`.
A price quote holds its date with an «אופציה» event, but the app does not write it: «שריון
ביומן כאופציה» opens Google Calendar's own new-event page filled in (title, date, time, place,
guests, and a line `am-quote:…` in the description). Save it there, on the calendar the band
rule reads, and let Google send the invitations. Then «בדיקה ביומן» in the quote — or the next
calendar sync — finds the event by that line, ties it to the quote and makes the show from it.

Don't delete the `am-quote:` line from the event's description: it is how the quote finds it.

## 5. Backups

The whole application state is one file in the `am-data` volume. Losing the VM
without a backup loses your invoicing history.

```bash
sudo apt-get install -y sqlite3 rclone
sudo rclone config     # name: r2, type: s3, provider: Cloudflare,
                       # endpoint: https://<account-id>.r2.cloudflarestorage.com
```

Create an R2 bucket (`account-manager-backups`) and an R2 API token, then:

```bash
chmod +x /opt/account-manager/deploy/backup.sh
sudo crontab -e
# 0 3 * * * /opt/account-manager/deploy/backup.sh >> /var/log/am-backup.log 2>&1
```

Root's crontab, because the docker volume is root-owned.

`backup.sh` uses sqlite3's online `.backup` rather than copying the file —
under WAL a plain `cp` can produce a backup missing recent commits — and runs
`PRAGMA integrity_check` on the result before uploading, so a corrupt copy
fails the job instead of quietly replacing a good backup. R2's free tier is
10 GB with no egress charge; this database is a few MB.

Restore:

```bash
rclone copyto r2:account-manager-backups/account-manager-<stamp>.db.gz /tmp/am.db.gz
gunzip /tmp/am.db.gz
docker compose stop app
docker run --rm -v deploy_am-data:/data -v /tmp:/in alpine \
  sh -c 'rm -f /data/account-manager.db*; cp /in/am.db /data/account-manager.db'
docker compose start app
```

Removing the `-wal` and `-shm` files matters — a stale WAL alongside a restored
database is how a restore quietly half-works.

## 6. Keep the instance from being reclaimed

Oracle reclaims Always Free instances it judges idle. `keepalive.sh` pings the
health endpoint through the tunnel and burns a little CPU every 15 minutes:

```bash
chmod +x /opt/account-manager/deploy/keepalive.sh
crontab -e
# */15 * * * * /opt/account-manager/deploy/keepalive.sh >/dev/null 2>&1
```

## 7. Optional: put Cloudflare Access in front

This app holds your invoicing data behind one password. Zero Trust → Access →
Applications, self-hosted, your domain, policy `emails:` your own address plus
the band members' addresses. Free up to 50 users.

One catch: **exclude `/api/v1` and `/mcp`**, or the `X-API-Key` calls behind them —
the Morning integration and the MCP server that Claude Desktop connects to — will
be intercepted by Access and fail. Add a Bypass policy for those paths, or a
service-token policy if you want them authenticated at the edge too.

For claude.ai's OAuth sign-in the bypass also needs `/.well-known/oauth-protected-resource*`,
`/.well-known/oauth-authorization-server*` and `/oauth/*`. The approval page at
`/oauth/authorize` asks for the owner's password itself, so leaving it outside Access is safe.

**Clients' quote links need the same.** A client opening a quote from WhatsApp or an email has
no Access login, so add a Bypass policy for `/q/*`, `/api/public/*` and `/assets/*` (the page's
script and styles). The alternative is a second public hostname on the same tunnel, such as
`quotes.your-domain.com`, left outside Access, with `PUBLIC_BASE_URL=https://quotes.your-domain.com` in
`.env` so the links the app writes point there.

The symptom is specific and worth recognising: Access answers an unauthenticated
request with a **302 to its login page**, so the caller sees HTML where it expected
JSON rather than a clean 401. In Claude Desktop that surfaces as the connector
failing to start with a parse error, not as an auth error.

## Updating

```bash
cd /opt/account-manager && git pull
cd deploy && docker compose up -d --build
```

The database is in a named volume, untouched by rebuilds.

### From the app: Settings → שרת

A **הפעלה מחדש** (restart) and an **עדכון ופריסה מחדש** (redeploy `master`) button, so neither
needs an SSH session. One-time setup on the VM:

```bash
cd /opt/account-manager && git pull
sudo deploy/setup-ops.sh
cd deploy && docker compose up -d --build
```

The container cannot restart itself without the Docker socket, which would be root on the VM. So
the app does what it does for the AI agent (§4a): it SSHes to the host with a key that opens one
command. `setup-ops.sh` creates an `amops` account whose only key is forced to
`sudo -n /usr/local/sbin/am-ops` — a root-owned copy of `deploy/ops.sh` that matches the request
against `status`, `logs`, `restart` and `redeploy` and never executes it. The key pair is
generated on the VM, written with the pinned host key to `deploy/ops-key/` (git-ignored), and
mounted read-only into the container, so there is nothing to paste into the app.

Restart and redeploy run detached on the host (they stop the container that asked for them), one
at a time; the page follows the job and shows its output. Redeploy does the same steps as the
workflow below — fetch `master`, `reset --hard`, `up -d --build` — and a failed fetch or build
leaves the running container in place. Re-run `sudo deploy/setup-ops.sh` to install a changed
`ops.sh`; `--new-key` rotates the key.

## Automatic deploys

`.github/workflows/deploy.yml` runs exactly that update over SSH when `master`
changes something the image is built from — `app/`, `deploy/` or the workflows
themselves. A commit touching only the Python scripts or the docs does not redeploy. **Run workflow** on the Actions tab
redeploys the current `master` on demand.

It typechecks and builds the commit first (the same job every pull request runs),
then on the VM resets to that exact commit — not to whatever `master` has become —
rebuilds, and waits for the container's own healthcheck. A container that never
reports healthy fails the run with the last 80 log lines, so a bad deploy is loud
rather than silent. `reset --hard` drops *tracked* local edits on the VM and
leaves untracked files alone, so `deploy/.env` survives.

### The four secrets

A deploy key first — its own key, not your personal one, so it can be revoked
without locking you out.

**Run these on your own machine, not on the VM** — all three are client-side, and
a private key has no business living on the server it unlocks. `<public-ip>` is
the VM's from step 1.

```bash
ssh-keygen -t ed25519 -f ~/.ssh/am-deploy -C 'github-actions@account-manager' -N ''

# Logs in with your existing access and appends the new public key over there.
# Add -o IdentityFile=~/path/to/oracle-key if that access is not a default key.
ssh-copy-id -i ~/.ssh/am-deploy.pub ubuntu@<public-ip>

# Asks the VM for its host keys and prints them — copy the output into the
# DEPLOY_KNOWN_HOSTS secret. Do not redirect it into your own known_hosts.
ssh-keyscan -t ed25519,rsa <public-ip>
```

No `ssh-copy-id` on your platform? The same thing by hand — **as one command, from
your machine**. The `< ~/.ssh/am-deploy.pub` on the last line is what feeds the
`cat`; run the quoted part on the VM instead and it hangs waiting for you to type
the key in.

```bash
ssh -i ~/path/to/oracle-key ubuntu@<public-ip> \
  'mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys' \
  < ~/.ssh/am-deploy.pub
```

Or, if you already have a session open on the VM, paste the key over there.
`cat ~/.ssh/am-deploy.pub` on your machine prints one line; on the VM:

```bash
mkdir -p ~/.ssh && chmod 700 ~/.ssh
echo 'ssh-ed25519 AAAA… github-actions@account-manager' >> ~/.ssh/authorized_keys
chmod 600 ~/.ssh/authorized_keys
tail -2 ~/.ssh/authorized_keys        # the new line, and your existing one still there
```

Keep the quotes and keep it on one line — a line break in the middle of the key
makes it invalid. The **public** key only: `~/.ssh/am-deploy` without the `.pub`
is the private half, and it belongs in the `DEPLOY_SSH_KEY` secret and nowhere
else, least of all on the machine it unlocks.

Then check the new key opens the door the way the workflow will use it:

```bash
ssh -i ~/.ssh/am-deploy -o IdentitiesOnly=yes ubuntu@<public-ip> 'whoami; id -nG; docker compose version'
```

`ubuntu`, a group list containing `docker`, a compose version, and no prompt. A
passphrase prompt means the key needs regenerating with `-N ''` — nothing can
type one in Actions.

`ssh-keyscan` pins whatever answers it, so on a box you already trust a session
to, it is worth confirming what you pinned: run
`ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the VM and check the
fingerprint against `ssh-keygen -lf -` fed the keyscan output.

Then in **Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
|--------|-------|
| `DEPLOY_HOST` | the VM's public IP (or a DNS name pointing at it) |
| `DEPLOY_SSH_KEY` | the whole of `~/.ssh/am-deploy` — the **private** key, `BEGIN`/`END` lines included. It must have no passphrase; nothing can type one |
| `DEPLOY_KNOWN_HOSTS` | the `ssh-keyscan` output, verbatim |
| `DEPLOY_USER` | *optional* — defaults to `ubuntu` |

`DEPLOY_KNOWN_HOSTS` is what makes this safe to run unattended: the host keys are
pinned, so a hijacked DNS record or a changed IP gets a refused connection instead
of the deploy key. `StrictHostKeyChecking=no` would hand the key to whoever
answered. If you rebuild the VM, re-run `ssh-keyscan` and update the secret.

The user needs to be in the `docker` group (step 2 does that) and
`/opt/account-manager` must already be the clone from step 4 — the workflow
updates a checkout, it does not create one.

To require a human click before each deploy, add a required reviewer to the
`production` environment under **Settings → Environments**; the workflow already
deploys into it.

## Notes

- **Secrets live only in `deploy/.env`** on the VM (git-ignored, `chmod 600`).
  The Google refresh token and Morning API secret are both there. The one
  exception is the agent's AI login, which lives in
  `/home/aiagent/.config/am-agent/env` (mode 600, and unreadable by the app's
  container) — §4a says why it is kept over there.
- **The Python `scripts/`** (`collect_bills.py` etc.) are not part of this
  deployment and shouldn't be. They drive Playwright through interactive utility
  logins with 2FA — they belong on your laptop.
- **Egress**: Always Free includes 10 TB/month. Not a consideration here.
- **`docker compose logs -f app`** is the first place to look; the seed and both
  integrations log their configuration status on startup.
