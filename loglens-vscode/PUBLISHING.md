# Publishing Apex LogLens to the VS Code Marketplace

## One-time setup

1. **Create a Marketplace publisher**
   - Go to https://marketplace.visualstudio.com/manage and sign in with a
     Microsoft account.
   - Click "Create publisher", choose a **publisher ID** (lowercase, unique,
     e.g. `vasu-tools`) and a display name.

2. **Get a Personal Access Token (PAT)** (used by `vsce` to publish)
   - Go to https://dev.azure.com → sign in with the SAME Microsoft account.
   - User settings (top-right) → **Personal access tokens** → **New Token**.
   - Organization: **All accessible organizations**.
   - Scopes: **Custom defined** → expand **Marketplace** → check **Manage**.
   - Create, then COPY the token (you can't see it again).

3. **Put your publisher ID in package.json**
   - Replace `REPLACE_WITH_YOUR_PUBLISHER_ID` with the publisher ID from step 1.
   - Replace the two `REPLACE_WITH_YOUR_GH` repository URLs (or remove those
     fields if you have no public repo).

## Publish

```bash
npm install -g @vscode/vsce        # the publishing CLI

cd loglens-vscode
vsce login <your-publisher-id>     # paste the PAT when prompted
vsce publish                       # builds + uploads; appears live in ~1-5 min
```

`vsce publish patch|minor|major` bumps the version automatically and publishes.

## Or publish manually (upload the .vsix)

```bash
vsce package                       # -> apex-loglens-0.1.0.vsix
```
Then at https://marketplace.visualstudio.com/manage → your publisher →
"New extension" → "Visual Studio Code" → upload the `.vsix`.

## After it's live
- Find it at `https://marketplace.visualstudio.com/items?itemName=<publisher>.apex-loglens`
- Anyone installs it from VS Code: Extensions view → search "Apex LogLens" →
  Install. Or `code --install-extension <publisher>.apex-loglens`.
- Update later: change code, bump version, run `vsce publish` again.

## Checklist before first publish
- [ ] `publisher` set to your real publisher ID
- [ ] `version` is correct (semver)
- [ ] `media/icon.png` exists (128x128) — included
- [ ] `README.md` is the Marketplace description (it is) — add screenshots/GIF if you can
- [ ] `LICENSE` present (MIT included)
- [ ] `repository` URL valid or removed
- [ ] Test once with F5 (Extension Development Host) before publishing

## Open VSX (optional, for Cursor / VSCodium / Gitpod users)
```bash
npm install -g ovsx
ovsx create-namespace <publisher> -p <openvsx-token>
ovsx publish apex-loglens-0.1.0.vsix -p <openvsx-token>
```
Token from https://open-vsx.org (sign in with GitHub → Access Tokens).
