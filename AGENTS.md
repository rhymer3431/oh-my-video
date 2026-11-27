# Oh My Video development instructions

Canonical remote: https://github.com/rhymer3431/oh-my-video.git

- Keep changes in this repository, not in the upstream rea-video or FilmCraft Bridge checkouts.
- Before development, fetch the canonical remote and reconcile its history without discarding local changes.
- Run the relevant tests and TypeScript typecheck. Report unverified behavior and limitations.
- Commit validated source, tests and documentation in coherent changes. Push to the canonical remote using a normal fast-forward update, or a branch and pull request if required. Never force-push or overwrite unrelated changes.
- Do not commit source videos, downloaded references, generated projects/renders, caches, credentials, private machine paths or dependency directories. Keep all such artifacts local in ignored directories.
- Use only authorized source assets; default analysis is local. Remote model requests and source asset extraction require explicit opt-in.
- Keep measured facts, reconstruction hypotheses and editable vs baked output clearly distinguished.
