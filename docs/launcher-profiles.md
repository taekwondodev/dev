# Launcher profiles

Part of the [launcher guide](launcher.md).

## Profiles and resources

Profiles are personal configuration in the Git-ignored `profiles/` directory (`profiles/manifest.json` beside the SOUL files and skill directories it names). While `profiles/manifest.json` is absent, dev falls back to `config/default-profiles.json` (`config/default-SOUL.md`). Never edit the defaults in `config/` (it dirties the checkout and blocks `npm run update`). Personal model settings (`profiles/crew-dispatch.json`) work the same way ([dispatch](../config/README.md)).

```json
{
  "default": "general",
  "profiles": {
    "general": { "soul": "general/SOUL.md" },
    "specialist": {
      "soul": "specialist/SOUL.md",
      "skills": ["specialist/skills"]
    }
  }
}
```

- **Selection:** `--profile` > saved repo preference > `default`. `--resume` and `--continue` reuse the conversation's recorded profile (`--profile` is required if missing or unreadable). In-session replacements keep the launch's profile.
- **Skill precedence (lead and children, duplicates dropped by real path):** project `.pi/skills` and `.agents/skills` (launch dir to Git root) -> profile `skills` in manifest order -> `~/.pi/agent/skills` and `~/.agents/skills` -> installed Pi packages. Native project-instruction discovery (`AGENTS.md`) is unchanged.
- **Paths and errors:** Paths are relative to the manifest directory without `..`; symlinks under `profiles/` are followed as trusted personal config ([SECURITY](../SECURITY.md#what-dev-trusts)). Invalid manifests, unknown profiles, missing SOUL files, or dangling personal manifest symlinks stop startup. Missing profile skill directories warn without stopping startup. `DEV_PROFILES` overrides the profiles directory (used by test fixtures). Profiles select guidance only; they do not isolate state or sessions.
