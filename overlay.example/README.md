# External Overlay Example

DSH Sora supports injecting custom branding, default gateway configuration, and plugin selections from an **out-of-repo overlay directory** at build time without modifying any tracked source files.

## Structure

Create your own private directory outside this repository (or in the git-ignored `overlay.local/` directory):

```text
my-overlay/
├── overlay.json          # Brand, default provider preset, and plugin overrides
└── extra.cordis.yml      # (Optional) Additional Cordis patch rows appended during build
```

## Usage

Preview or materialize a merged build workspace into a temporary directory:

```bash
python3 scripts/apply_overlay.py \
  --repo . \
  --overlay ./overlay.example \
  --out .build/overlay-merged
```

The script copies only the mutable build inputs into `--out` and never modifies tracked files in the repository.

## Security Notes

- Never store real API keys (`sk-...`) in `overlay.json`. Specify only the environment variable reference name (`apiKeyEnv`), and let end users store their key in `$DSH_HOME/.credentials.yaml` via the first-run setup page.
- Keep private overlays outside Git or under the git-ignored `overlay.local/` directory.
