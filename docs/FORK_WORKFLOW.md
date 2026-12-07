# Fork Workflow

`main` is a clean merge of topic branches (`part/*`), each branched off `upstream/main`:

`part/acp`, `part/swarm`, `part/terminal`, `part/settings`, `part/quota`, `part/themes`, `part/local`

Never commit directly to `main` except merges of `part/*`.

## Syncing upstream

```bash
git fetch upstream
for b in acp swarm terminal settings quota themes local; do
  git checkout part/$b && git rebase upstream/main   # or: git merge upstream/main
done
git checkout main
git reset --hard upstream/main
for b in acp swarm terminal settings quota themes local; do
  git merge --no-ff part/$b -m "Merge part/$b"
done
bun install && bun run build:web
git push --force-with-lease origin main
git push --force-with-lease origin part/acp part/swarm part/terminal part/settings part/quota part/themes part/local
```

Resolve conflicts in the `part/*` branch where they originate, not in `main`.

## Updating another machine (after the one-time history rewrite)

```bash
git fetch origin && git reset --hard origin/main
bash openchamber.sh update
```

After this, `bash openchamber.sh update` works normally. Future syncs rewrite `main`,
so repeat the `reset --hard` if the update reports divergence.
