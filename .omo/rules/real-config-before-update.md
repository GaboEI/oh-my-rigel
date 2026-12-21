---
alwaysApply: true
description: Oh My Rigel only - before validating on a real installation or running rigel-update, ask the maintainer for permission to edit omo.jsonc or opencode.json directly; rigel-update preserves the pre-update state byte for byte, so a needed edit must be made before the update.
---

# Real configuration edits must precede `rigel-update`

This rule applies to every agent working on Oh My Rigel when a change must take effect on a real installation (currently `ssh kris`). It governs `~/.omo/omo.jsonc` and `~/.config/opencode/opencode.json` on that machine.

## Rule
Before validating on a real machine, and **before** running `rigel-update`, ask the maintainer for explicit permission if the change requires editing `omo.jsonc` or `opencode.json` there. With permission, edit those files **before** the update. Without permission, do not enter or modify them.

## Why
`rigel-update` backs up the configuration at the start of the run and verifies that `omo.jsonc` stays byte-identical to that backup. It never rewrites the user's presets. Values present **before** the update are the ones that take effect afterwards. An improvement that only exists in the repository, or is applied after the update, has no effect on those files.

## Sequence
1. Identify the exact file, key and value to change.
2. Ask the maintainer for permission, naming file, key and value.
3. Only with explicit approval: edit before `rigel-update`, verify JSON/JSONC validity, and report the resulting lines.
4. Maintainer reviews and runs `rigel-update`.
5. Only after confirmation, run validation on the real machine; leave no evidence files, backups or temporary artifacts there.

## Do not
- Edit `opencode.json` plugin entries by hand (`rigel-update` rewrites only the Rigel plugin entry).
- Rename the `gabo` profile without separate authorization and an alias migration.
- Treat read-only inspection as permission to modify.

Canonical note: [[mantenimiento/Regla_Configuracion_Real_Antes_De_Actualizar]] in the vault.
