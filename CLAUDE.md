# AutoCategories Plugin

Obsidian-Plugin: legt für Einträge in der Property `categories` eine Kategorieseite (`Categories/Name.md`) und eine Base (`Templates/Bases/Name.base`) an. Verhalten aus Nutzersicht: `README.md`. Ideen: `ideas.md`.

Der ganze Code liegt in `src/main.ts`, `main.js` ist das Build-Artefakt (nicht eingecheckt).

## Befehle

Immer bun, nie npm.

```bash
bun install
bun run dev         # einmaliger Build mit Sourcemap (kein Watch)
bun run build       # Typecheck + Production-Build
bun run test        # Tests gegen src/main.ts (ca. 35 s, echte Timer)
bun run test:build  # Production-Build + Tests gegen main.js
OBSIDIAN_VAULT_PATH=/pfad/zum/vault bun run deploy
```

Die Tests laufen gegen einen Mock (`tests/mock/obsidian.js`), nicht gegen Obsidian. Nach gewollten Änderungen `bun test --update-snapshots` und den Diff prüfen.

## Regeln zum Schutz der Notizen

- Gelöscht wird nur im Kategorienordner und die Base am Standardpfad, immer über `trashFile` (Papierkorb). Check-Ordner und Vault-Wurzel sind nie Ziel.
- Frontmatter nur über `processFrontMatter` schreiben. Die Normalisierung muss idempotent sein, sonst entsteht eine Schleife mit dem `changed`-Event (`tests/loop.test.js`).
- Die aktive Notiz wird erst beim Verlassen umgeschrieben. Vorher werden nur Seite und Base angelegt, und erst, wenn der Fokus nicht mehr in den Properties ist.
- Alles, was Kategorien anlegt, geht über `processNote`, jeder Rename über `queueRename`. Die beiden warten aufeinander.

## Stolperfallen in Obsidian

- Der Metadata-Cache hinkt hinterher. Namen zum Anlegen deshalb immer aus Editor oder Datei lesen (`readCategories`).
- Nach einem Rename schreibt Obsidian Links an vorher gemerkten Textpositionen um, ohne sie zu prüfen. Wer die Notizen dazwischen ändert, beschädigt sie. `followPageRename` wartet das ab.
- `getActiveFile()` liefert auch nach dem Schließen noch die letzte Notiz, `getActiveViewOfType()` liefert bei Fokus in einer Seitenleiste nichts.
- Verlässt man die Properties per Tastatur, steht der Cursor an Position 0, also vor dem Frontmatter.
- `minAppVersion` ist 1.9.0 (Bases), die installierten Typen sind neuer: bei neuen API-Aufrufen `@since` prüfen.

## Bekannte Grenzen

- Beim Umschreiben serialisiert Obsidian das ganze Frontmatter neu, YAML-Kommentare gehen verloren.
- Namen mit führendem Punkt (`.NET`) ergeben versteckte Dateien, die Obsidian nicht indexiert.
- „Delete all orphans“ fragt nicht nach.
