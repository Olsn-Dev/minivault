# Bidra till MiniVault

Kul att du vill hjälpa till! MiniVault ska vara **enkel att använda** och **aldrig tappa någons arbete**. De två målen går före allt annat.

## Kom igång

```bash
npm install
npm run typecheck
npm test
npm start
```

Kräver Node.js 24 eller senare. Git behöver inte vara installerat, eftersom appen och testerna använder den inbyggda Git från `dugite`.

## Grundregler

1. **Ingen dataförlust.** Kod som kan skriva över, radera eller släppa lås ska ha ett test i `test/vault.test.ts`, gärna med två användare och ett simulerat nätverksfel (se `test/lfs-server.ts`).
2. **Logiken ligger i `src/core/`**, utan Electron-beroenden, så att den går att testa.
3. **Svenska i gränssnittet.** Enkla ord: *Checka ut*, *Checka in*, *Hämta senaste*. Inga Git-termer som "commit", "push" eller "branch" för användaren.
4. **Bara gratis verktyg och beroenden** med öppen licens.

## Ändringar

- Skapa en gren, gör ändringen och öppna en pull request mot `main`.
- Testerna körs automatiskt på Windows och macOS.
- Beskriv vad du har testat för hand, och vad du *inte* kunnat testa (t.ex. med SolidWorks).

## Rapportera fel

Använd [ärendemallarna](https://github.com/Olsn-Dev/minivault/issues/new/choose). Säkerhetsproblem rapporteras privat, se [SECURITY.md](SECURITY.md).
