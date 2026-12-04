# MiniVault

Ett enkelt alternativ till Autodesk Vault för SolidWorks. Filerna lagras i ett privat GitHub-repo
med Git LFS, och samma fil kan bara vara utcheckad av en person åt gången. Ingen egen server behövs.

> **Status:** under utveckling. Kärnan (utcheckning, incheckning, lås, historik, revisioner,
> selektiv hämtning) är klar och testad automatiskt. Gränssnittet byggs i nästa steg.

## Ladda ner

Hämta senaste zip-filen under [Releases](../../releases):

- **Windows:** `MiniVault-x.y.z-win-x64.zip`
- **Mac (Apple Silicon):** `MiniVault-x.y.z-mac-arm64.zip`
- **Mac (Intel):** `MiniVault-x.y.z-mac-x64.zip`

Appen innehåller Git och Git LFS. Inget annat behöver installeras.

## Utveckling

```bash
npm install
npm test          # integrationstester med två användare mot en lokal LFS-testserver
npm start         # starta appen
```

Ny version: `git tag v0.1.0 && git push origin v0.1.0`. GitHub Actions bygger då zip-filerna och lägger ut dem under Releases.
