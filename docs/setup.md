# Setting up Lumen

The [README](../README.md) has the quick way, with the **Deploy to Cloudflare** button. This page has the other ways to install Lumen, and how to update it, give it your own domain and control who gets in.

## Deploy your own

Each copy of Lumen is one Worker in your own Cloudflare account, with its own database (D1) and file store (KV), on the free plan. Nothing in this repository is tied to an account: the first deploy creates the storage (named after the Worker: `lumen-db` and `lumen-files-kv`), and what belongs to your copy (which Access application to trust, who may sign in) is recorded by your Lumen when you set it up, or kept in your Worker's settings on Cloudflare, never in the code. Until it's set up, every address shows the setup page and serves nothing else, not even the app itself: a fresh deploy is never publicly readable.

There are three ways in. All three end on the setup page, which says how to put [Cloudflare Access](#protect-it-with-cloudflare-access) in front of it.

### 1. The Deploy to Cloudflare button (quickest)

1. Click **Deploy to Cloudflare** at the top of the [README](../README.md), and sign in to Cloudflare (or create a free account).
2. Connect your GitHub (or GitLab) account and check the names it offers: the repository it makes for your copy, the Worker (its address becomes `https://<name>.<your-subdomain>.workers.dev`), and the database and file store. The defaults are fine.
3. Deploy. Cloudflare copies this repository into your account, creates the storage, builds Lumen and deploys it, in a couple of minutes.
4. When the build has finished, open the Worker's address and follow the setup page. The address is in the Worker's **Domains** tab, under **Production**; if it's shown as off there, reload the page, since it's switched on as the build ends. **Preview** stays off, on purpose.

Your copy is connected to Workers Builds, so every push to its `main` branch deploys it again. Build logs are under **Workers & Pages → (your Worker) → Deployments**.

### 2. Fork, then connect (easiest to keep up to date)

1. **Fork** this repository on GitHub.
2. In the Cloudflare dashboard, open **Workers & Pages → Create application → GitHub**, pick your fork, and use the settings below. The first build creates the storage and deploys.
3. Open the Worker's address and follow its setup page.

Later versions are then one click away: **Sync fork** on GitHub, and Workers Builds deploys the update.

| Workers Builds setting | Value |
| --- | --- |
| Build command | `npm run build` (or `npm test && npm run build`, so a failing test stops the deploy) |
| Deploy command | `npx wrangler deploy` (add `--domain notes.example.com` for [your own domain](#your-own-domain)) |
| Root directory | `/` |

If you name the Worker something other than `lumen`, Workers Builds deploys it under your name anyway, and may open a pull request that changes `name` in `wrangler.jsonc` to match (merging it is fine). The Node version comes from `.node-version` (24, the current long-term release; locally anything from 22.12 works). Builds of other branches upload a version without making it live, and preview URLs are off, so a branch never serves anything.

### 3. From your computer

Needs Node.js 22.12 or newer and Git.

```bash
git clone https://github.com/muzahmood/lumen.git
cd lumen
npm install
npx wrangler login
npm run deploy
```

The first deploy creates the storage. Then open the Worker's address and follow the setup page. After that, `npm run deploy` deploys whatever is in the folder.

If your Cloudflare login has more than one account, Wrangler asks which to use; to skip the question, put `CLOUDFLARE_ACCOUNT_ID=<id>` in a `.env` file in the folder (Git ignores it).

## Updating

New versions arrive in this repository; [Releases](https://github.com/muzahmood/lumen/releases) says what changed. The database schema updates itself on the first request after a deploy, so there's never a migration to run, and your notes, files and Access settings stay as they are.

- **Fork:** **Sync fork** on GitHub. Workers Builds deploys it.
- **From your computer:** `git pull`, `npm install`, `npm run deploy`.
- **A copy made with the button** is a repository of its own, not a fork. Bring this one's changes into it, then push (Workers Builds deploys it):

  ```bash
  git remote add upstream https://github.com/muzahmood/lumen.git   # once
  git fetch upstream
  git merge upstream/main --allow-unrelated-histories
  git push
  ```

  `--allow-unrelated-histories` is needed only if the deploy screen started your copy with a history of its own; it changes nothing otherwise. If Git reports conflicts, take this repository's version of each file (`git checkout --theirs <file>`), except in `wrangler.jsonc`, where you keep your own Worker `name` and any resource names or IDs the deploy screen wrote there. Then `git add -A` and `git commit`.

## Your own domain

1. In the Worker's **Domains** tab, add a custom domain such as `notes.example.com` (the domain must be on Cloudflare). Or, to keep the domain with the deploy, deploy with `npx wrangler deploy --domain notes.example.com` (as the Workers Builds deploy command, or `npm run build && npx wrangler deploy --domain notes.example.com` from your computer). That also turns the `workers.dev` address off, so there's no second address to protect.
2. If you protected the whole Worker (**All traffic**, in its **Security** or **Access** tab), the domain is already covered, and nothing else changes. Otherwise, in **Zero Trust → Access controls → Applications**, add a **Self-hosted** application for that hostname with an **Allow** policy for your email.
3. Open the new address and sign in with the account that owns this Lumen. If the address has an Access application of its own, Lumen takes it on then. (If you set the `ACCESS_` variables yourself, add its Audience tag to `ACCESS_AUD`: see [Setting it up by hand](#setting-it-up-by-hand).)

A domain added only in the dashboard leaves the `workers.dev` address on (each deploy turns it back on). That's safe, because the Worker refuses any request Access didn't sign in, but it's a second address to keep protected; `--domain` avoids it.

## Protect it with Cloudflare Access

Cloudflare Access is Cloudflare's sign-in gate, part of Zero Trust (free for up to 50 people). Lumen relies on two layers. Cloudflare Access signs you in at the edge. Then, on every request, the Worker checks the signed Access token itself: the signature, your team, this app's ID, and the expiry date. A request that reaches the Worker any other way gets nothing, whether through a hostname you forgot to protect or with a forged token.

The steps:

1. **Open the form.** Your Lumen's own page links to it. Or open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) **→ (your Worker) → Security** and choose **Enable access**. (In some accounts this is an **Access** tab, with the button **Protect this Worker behind Access**.) If you've never used Access, set up [Zero Trust](https://one.dash.cloudflare.com/) first: a team name and the **Free** plan. It may ask for a payment card; the Free plan isn't charged.
2. **Fill it in.** **Change the scope to All traffic:** Cloudflare picks **Previews only** for you, which doesn't protect your Lumen's address. Add a policy that lets in only you: **Cloudflare account** does, if you're its only member. Choose **Apply Access**. That covers every address the Worker has, including a custom domain added later.
3. **Sign in.** Wait a minute, reload your Lumen's address and sign in. The first account to sign in owns this Lumen, and no other can open it. Your notes open.

**No such form?** In [Zero Trust](https://one.dash.cloudflare.com/) **→ Access controls → Applications**, choose **Create new application → Self-hosted and private → Add public hostname**, and enter your Lumen's address. Under **Access policies**, add one with the action **Allow** and your own email, then choose **Create**. That covers this one address, so a domain added later needs protecting too (see [Your own domain](#your-own-domain)).

**How Lumen knows it's you.** A new Lumen is reachable before Access is in front of it, and anyone can get a validly signed Access sign-in from a Zero Trust team of their own, so a sign-in alone proves nothing. Lumen therefore asks Cloudflare whose Access guards its address (Cloudflare says so at `/.well-known/cloudflare-access-protected-resource/`), and trusts only sign-ins from that team, which can only be yours. Until Access guards the address there's no such answer, and nobody can claim it. From then on only people your policy lets in reach Lumen at all, and the first of them to sign in owns it. So keep the policy to yourself, at least until you've signed in.

### Setting it up by hand

Variables do the same job, and win over what Lumen recorded when you first signed in: `ACCESS_TEAM_DOMAIN` (`https://<team>.cloudflareaccess.com`), `ACCESS_AUD` (the Access application's Audience tag; several separated by commas) and `ACCESS_ALLOWED_EMAILS` (who may sign in; see **Who gets in** below). You can find the first two in the dashboard: the team domain under **Zero Trust → Settings**, and the AUD tag under the Access application's **Additional settings**. Add them in **Settings → Variables and Secrets** (type **Text** or **Secret**) and deploy, or from the command line with `npx wrangler secret put ACCESS_AUD` (and so on). `"keep_vars": true` in `wrangler.jsonc` stops a deploy from removing variables set in the dashboard. A `vars` section in `wrangler.jsonc` works too, and wins over the dashboard on every deploy.

**Who gets in.** Only the account that signed in first. **Once `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` are set, that no longer counts:** set `ACCESS_ALLOWED_EMAILS` too, or anyone your Access policy lets in can open this Lumen and delete notes (they still can't read them without your passphrase). To let in someone else, set `ACCESS_ALLOWED_EMAILS` to a comma-separated list (for example `me@example.com,partner@example.com`, yourself included), and let them through the Access policy too. The Worker refuses any account that isn't on the list, even one the Access policy lets in by mistake.

**Turning Access off and on,** or making a new application, needs nothing more: when the owner signs in through it, Lumen takes it on. (With the variables set, change `ACCESS_AUD` yourself.)

**Starting setup over,** say because the wrong account signed in first: in the dashboard, **Storage & Databases → D1 → (your database) → Console**, run `DELETE FROM kb_meta WHERE key = 'access_config';` (or `npx wrangler d1 execute <database> --remote --command "DELETE FROM kb_meta WHERE key = 'access_config'"`). Within a minute, the next account to sign in owns this Lumen. Your notes stay as they are.

Then check [one setting in Access](security.md#one-setting-to-check-in-access), which keeps the sign-in cookie away from scripts.
